import http from 'node:http';
import path from 'node:path';
import type { AuditRequestPayload, CheckSlug, EndpointSpec } from '../types';
import { APP_TITLE, APP_VERSION, estimateTokenBudget, isSimLabActive } from '../core/settings';
import {
  isAllowedOrigin,
  isLocalHostHeader,
  scrubSecrets,
  TokenBucket,
  validateEndpointUrl,
} from '../core/net-guard';
import { AuditHub } from '../core/job-hub';
import { ImageVault } from '../core/image-vault';
import { ALL_CHECKS } from '../checks';
import { loadBundledFingerprintGallery } from '../fingerprint/gallery';
import { createDriver } from '../drivers/registry';
import { runProbeOnlyPipeline, runSingleAuditPipeline } from '../pipelines/single-audit';
import { runArenaComparePipeline } from '../pipelines/arena-compare';
import { IMAGE_LIMITS } from '../image/binary-inspector';
import { inspectLocalImageBytes, runImageAuditPipeline, runImageBlindPipeline } from '../image/image-pipeline';
import { resolveWebAsset } from './assets';

export interface GatewayHandle {
  server: http.Server;
  port: number;
  host: string;
  sessionToken: string;
  hub: AuditHub;
  vault: ImageVault;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MiB strict global JSON cap

function readRawBinaryBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`LIMIT_EXCEEDED: 上传体积超出安全上限 (${Math.round(maxBytes / (1024 * 1024))} MiB)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve((text ? JSON.parse(text) : {}) as T);
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export function createGatewayServer(options: {
  host: string;
  port: number;
  sessionToken: string;
  webRoot?: string;
  onShutdownRequest?: () => void;
}): Promise<GatewayHandle> {
  const hub = new AuditHub();
  const vault = new ImageVault();
  const limiter = new TokenBucket(40, 12);
  const webRoot = options.webRoot ?? path.resolve(process.cwd(), 'web');
  let boundPort = options.port;

  const verifyLocalAuth = (req: http.IncomingMessage, res: http.ServerResponse, consumeQuota = true): boolean => {
    if (!isLocalHostHeader(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: '禁止非法 Host 访问本地审计服务' });
      return false;
    }
    if (!isAllowedOrigin(req.headers.origin, boundPort)) {
      sendJson(res, 403, { error: '禁止跨站 Origin 调用本地审计服务' });
      return false;
    }
    const token = String(req.headers['x-prism-token'] ?? '');
    if (token !== options.sessionToken) {
      sendJson(res, 401, { error: '缺少或无效的本地会话令牌 X-Prism-Token' });
      return false;
    }
    if (consumeQuota && !limiter.consume(1)) {
      sendJson(res, 429, { error: '请求频率过高，请稍后再试' });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const pathname = urlObj.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // Always protect Host header against DNS rebinding
      if (!isLocalHostHeader(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: '非法 Host 头部' });
        return;
      }

      // 1. Health / Ping
      if (method === 'GET' && pathname === '/v1/sys/ping') {
        sendJson(res, 200, {
          ok: true,
          app: 'prism-audit',
          title: APP_TITLE,
          version: APP_VERSION,
          port: boundPort,
          simLab: isSimLabActive(),
        });
        return;
      }

      // 2. Metadata & Check Catalog
      if (method === 'GET' && pathname === '/v1/sys/meta') {
        const fpGallery = loadBundledFingerprintGallery();
        sendJson(res, 200, {
          app: 'prism-audit',
          title: APP_TITLE,
          version: APP_VERSION,
          simLab: isSimLabActive(),
          activeJobs: hub.activeCount(),
          checks: ALL_CHECKS.map((c) => ({ slug: c.slug, title: c.title, category: c.category })),
          fingerprintGallery: fpGallery,
        });
        return;
      }

      // 3. Graceful Shutdown (mutating: requires X-Prism-Token)
      if (method === 'POST' && pathname === '/v1/sys/shutdown') {
        if (!verifyLocalAuth(req, res)) return;
        sendJson(res, 200, { ok: true, message: '棱镜验真本地服务正在退出' });
        setTimeout(() => {
          options.onShutdownRequest?.();
        }, 120);
        return;
      }

      // 4. Upstream Model Discovery (mutating: requires X-Prism-Token)
      if (method === 'POST' && pathname === '/v1/catalog/discover') {
        if (!verifyLocalAuth(req, res)) return;
        const body = await readJsonBody<EndpointSpec>(req);
        try {
          const validated = validateEndpointUrl(body.baseUrl);
          const { driver, dialect } = createDriver({
            ...body,
            baseUrl: validated.normalized,
            model: body.model || 'gpt-5',
          });
          const models = await driver.listModels();
          sendJson(res, 200, {
            ok: true,
            host: validated.host,
            dialect,
            isPrivateNetwork: validated.isPrivateNetwork,
            models,
          });
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: scrubSecrets(err instanceof Error ? err.message : String(err), body.apiKey ? [body.apiKey] : []),
          });
        }
        return;
      }

      // 4b. Offline Raw Binary Image Forensic Inspection (dedicated 25 MiB cap; 0 outbound requests!)
      if (method === 'POST' && pathname === '/v1/image/inspect-local') {
        if (!verifyLocalAuth(req, res)) return;
        try {
          const rawBuf = await readRawBinaryBody(req, IMAGE_LIMITS.maxFileBytes);
          if (rawBuf.length === 0) {
            sendJson(res, 400, { error: '请上传非空的 PNG / JPEG / WebP 原始图像文件' });
            return;
          }
          const rawName = String(req.headers['x-prism-filename'] ?? 'local-image.png');
          let safeName = 'local-image.png';
          try {
            safeName = decodeURIComponent(rawName).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5 ]/g, '_').slice(0, 80) || 'local-image.png';
          } catch {
            safeName = 'local-image.png';
          }
          const result = inspectLocalImageBytes(rawBuf, safeName, vault);
          sendJson(res, 200, { ok: true, result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes('LIMIT_EXCEEDED') ? 413 : 400;
          sendJson(res, status, { ok: false, error: msg });
        }
        return;
      }

      // 4c. Authenticated Original Raw Binary Preview / Download (preserves untouched bytes & C2PA!)
      const imgMatch = pathname.match(/^\/v1\/images\/([a-f0-9]+)$/);
      if (method === 'GET' && imgMatch) {
        if (!verifyLocalAuth(req, res, false)) return;
        const entry = vault.get(imgMatch[1]);
        if (!entry) {
          sendJson(res, 404, { error: '原图预览已过期或已随任务清理' });
          return;
        }
        const download = urlObj.searchParams.get('download') === '1';
        res.writeHead(200, {
          'Content-Type': entry.mimeType,
          'Content-Length': String(entry.buffer.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${entry.filename.replace(/"/g, '')}"`,
        });
        res.end(entry.buffer);
        return;
      }

      // 5. Launch Unified Audit Job (single | arena | probe | image | image-blind)
      if (method === 'POST' && pathname === '/v1/audits') {
        if (!verifyLocalAuth(req, res)) return;
        const payload = await readJsonBody<AuditRequestPayload>(req);
        const mode = payload.mode;
        if (mode !== 'single' && mode !== 'arena' && mode !== 'probe' && mode !== 'image' && mode !== 'image-blind') {
          sendJson(res, 400, { error: 'mode 必须为 single / arena / probe / image / image-blind 之一' });
          return;
        }
        const seed = typeof payload.seed === 'number' && Number.isFinite(payload.seed)
          ? Math.floor(payload.seed)
          : Math.floor(Date.now() % 1_000_000);

        // Pre-validate URLs synchronously before allocating job
        const secrets: string[] = [];
        try {
          if (mode === 'arena') {
            if (!Array.isArray(payload.candidates) || payload.candidates.length < 2) {
              throw new Error('多站横评至少需要 2 个渠道');
            }
            for (const c of payload.candidates) {
              validateEndpointUrl(c.baseUrl);
              if (!c.apiKey || !c.model) throw new Error('每个渠道均须填写接口地址、API Key 与模型名');
              secrets.push(c.apiKey);
            }
          } else if (mode === 'image-blind') {
            if (!Array.isArray(payload.blindCandidates) || payload.blindCandidates.length < 2 || payload.blindCandidates.length > 3) {
              throw new Error('匿名盲测需要提供 2 至 3 个对比渠道');
            }
            if (!payload.blindPrompt || !payload.blindPrompt.trim()) {
              throw new Error('请输入匿名盲测的真实干活提示词');
            }
            for (const c of payload.blindCandidates) {
              validateEndpointUrl(c.baseUrl);
              if (!c.apiKey || !c.model) throw new Error('每个盲测渠道均须填写接口地址、API Key 与模型名');
              secrets.push(c.apiKey);
            }
          } else {
            if (!payload.target) throw new Error('缺少 target 配置');
            validateEndpointUrl(payload.target.baseUrl);
            if (!payload.target.apiKey || !payload.target.model) {
              throw new Error('请填写接口地址、API Key 与目标模型名');
            }
            secrets.push(payload.target.apiKey);
          }
        } catch (err) {
          sendJson(res, 400, { error: scrubSecrets(err instanceof Error ? err.message : String(err), secrets) });
          return;
        }

        let job;
        try {
          job = hub.create(mode);
        } catch (err) {
          sendJson(res, 429, { error: err instanceof Error ? err.message : String(err) });
          return;
        }

        const depth = payload.depth === 'deep' ? 'deep' : 'quick';
        const budget = estimateTokenBudget(
          mode,
          depth,
          payload.contextLengths,
          payload.candidates?.length ?? payload.blindCandidates?.length ?? 2,
        );

        sendJson(res, 202, {
          jobId: job.id,
          mode,
          seed,
          budget,
          eventsUrl: `/v1/audits/${job.id}/events`,
        });

        // Execute asynchronously; apiKey lives strictly in this closure and is never persisted to ManagedJob
        void (async () => {
          try {
            if (mode === 'single' && payload.target) {
              const result = await runSingleAuditPipeline(
                hub,
                {
                  jobId: job.id,
                  spec: payload.target,
                  depth,
                  seed,
                  contextLengths: payload.contextLengths,
                  cacheRounds: payload.cacheRounds,
                  dnaRounds: payload.dnaRounds,
                  timeoutMs: payload.timeoutMs,
                },
                job.controller.signal,
              );
              hub.complete(job.id, result, secrets);
            } else if (mode === 'probe' && payload.target && payload.probeSlug) {
              const result = await runProbeOnlyPipeline(
                hub,
                {
                  jobId: job.id,
                  spec: payload.target,
                  probeSlug: payload.probeSlug as CheckSlug,
                  seed,
                  contextLengths: payload.contextLengths,
                  cacheRounds: payload.cacheRounds,
                  dnaRounds: payload.dnaRounds,
                  fpPreset: payload.fpPreset,
                  timeoutMs: payload.timeoutMs,
                },
                job.controller.signal,
              );
              hub.complete(job.id, result, secrets);
            } else if (mode === 'arena' && payload.candidates) {
              const result = await runArenaComparePipeline(
                hub,
                {
                  jobId: job.id,
                  candidates: payload.candidates,
                  seed,
                  dnaRounds: payload.dnaRounds,
                  timeoutMs: payload.timeoutMs,
                },
                job.controller.signal,
              );
              hub.complete(job.id, result, secrets);
            } else if (mode === 'image' && payload.target) {
              const result = await runImageAuditPipeline(
                hub,
                vault,
                {
                  jobId: job.id,
                  spec: payload.target,
                  options: payload.imageOptions ?? {},
                  seed,
                  timeoutMs: payload.timeoutMs,
                },
                job.controller.signal,
              );
              hub.complete(job.id, result, secrets);
            } else if (mode === 'image-blind' && payload.blindCandidates && payload.blindPrompt) {
              const result = await runImageBlindPipeline(
                hub,
                vault,
                {
                  jobId: job.id,
                  candidates: payload.blindCandidates,
                  prompt: payload.blindPrompt.trim(),
                  size: payload.blindSize || '1024x1024',
                  seed,
                  timeoutMs: payload.timeoutMs,
                },
                job.controller.signal,
              );
              hub.complete(job.id, result, secrets);
            }
          } catch (err) {
            const msg = scrubSecrets(err instanceof Error ? err.message : String(err), secrets);
            hub.fail(job.id, msg, secrets);
          }
        })();
        return;
      }

      // 6. Audit SSE Stream (authenticated via X-Prism-Token + deterministic Last-Event-ID replay!)
      const eventsMatch = pathname.match(/^\/v1\/audits\/([a-f0-9]+)\/events$/);
      if (method === 'GET' && eventsMatch) {
        if (!verifyLocalAuth(req, res, false)) return;
        const jobId = eventsMatch[1];
        const job = hub.get(jobId);
        if (!job) {
          sendJson(res, 404, { error: '任务不存在或已过期' });
          return;
        }
        const lastIdHeader = req.headers['last-event-id'];
        const sinceParam = urlObj.searchParams.get('since');
        const lastSeq = Number(lastIdHeader ?? sinceParam ?? 0) || 0;

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        if (hub.isCursorExpired(jobId, lastSeq)) {
          res.write(`event: cursor_expired\ndata: ${JSON.stringify({ jobId, state: job.state, snapshotUrl: `/v1/audits/${jobId}` })}\n\n`);
        }

        const keepAlive = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {
            // ignore
          }
        }, 15_000);

        let closed = false;
        let unsubscribe: (() => void) | null = null;
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepAlive);
          unsubscribe?.();
          try {
            res.end();
          } catch {
            // ignore
          }
        };

        unsubscribe = hub.subscribe(jobId, lastSeq, (ev) => {
          if (closed) return;
          res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          if (ev.type === 'completed' || ev.type === 'aborted' || ev.type === 'error') {
            finish();
          }
        });

        req.on('close', finish);
        return;
      }

      // 7. Job Status Snapshot / Abort (consistent X-Prism-Token enforcement)
      const jobMatch = pathname.match(/^\/v1\/audits\/([a-f0-9]+)$/);
      if (jobMatch) {
        const jobId = jobMatch[1];
        if (method === 'GET') {
          if (!verifyLocalAuth(req, res, false)) return;
          const job = hub.get(jobId);
          if (!job) {
            sendJson(res, 404, { error: '任务不存在或已过期' });
            return;
          }
          sendJson(res, 200, {
            jobId: job.id,
            mode: job.mode,
            state: job.state,
            result: job.result ?? null,
            error: job.error ?? null,
          });
          return;
        }
        if (method === 'DELETE') {
          if (!verifyLocalAuth(req, res)) return;
          const ok = hub.abort(jobId);
          sendJson(res, ok ? 200 : 404, { ok, jobId });
          return;
        }
      }

      // 8. Static Assets (Dev disk / Node 24 native SEA getAsset & getRawAsset)
      if (method === 'GET') {
        const assetName = pathname === '/' ? 'index.html' : pathname.slice(1);
        const asset = resolveWebAsset(assetName, options.sessionToken, webRoot);
        if (asset) {
          res.writeHead(200, {
            'Content-Type': asset.contentType,
            'Content-Length': String(asset.body.length),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(asset.body);
          return;
        }
      }

      sendJson(res, 404, { error: `未找到路由: ${method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : '本地服务内部错误' });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      resolve({
        server,
        port: boundPort,
        host: options.host,
        sessionToken: options.sessionToken,
        hub,
        vault,
        close: () =>
          new Promise<void>((resClose) => {
            hub.dispose();
            vault.dispose();
            server.close(() => resClose());
          }),
      });
    });
  });
}
