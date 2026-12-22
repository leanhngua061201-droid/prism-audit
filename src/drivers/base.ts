import type { DriverCallResult, TokenAccounting, WireDialect } from '../types';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';
import { scrubSecrets } from '../core/net-guard';

export const CAPTURED_HEADER_KEYS = [
  'cf-ray',
  'server',
  'via',
  'x-request-id',
  'request-id',
  'openai-organization',
  'openai-processing-ms',
  'openai-version',
  'anthropic-organization-id',
  'x-ratelimit-limit-requests',
  'x-ratelimit-limit-tokens',
  'x-envoy-upstream-service-time',
  'x-powered-by',
  'x-proxy-by',
  'x-oneapi-request-id',
];

export function zeroUsage(): TokenAccounting {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  };
}

export function extractForensicHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CAPTURED_HEADER_KEYS) {
    const val = headers.get(key);
    if (val) out[key] = val;
  }
  return out;
}

export function isOpenAIReasoningModel(model: string): boolean {
  const m = model.toLowerCase();
  return /(^|\/|-)(o1|o3|o4|gpt-5|gpt-6|codex)/.test(m);
}

export function inferDeclaredFamily(model: string): 'anthropic' | 'openai' | 'gemini' | 'deepseek' | 'qwen' | 'glm' | 'kimi' | 'other' {
  const m = model.toLowerCase();
  if (m.includes('claude')) return 'anthropic';
  if (/(gpt-|chatgpt|o1|o3|o4|codex)/.test(m)) return 'openai';
  if (m.includes('gemini') || m.includes('gemma')) return 'gemini';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen')) return 'qwen';
  if (m.includes('glm') || m.includes('chatglm')) return 'glm';
  if (m.includes('kimi') || m.includes('moonshot')) return 'kimi';
  return 'other';
}

export function isDeclaredTextOnlyModel(model: string): boolean {
  const m = model.toLowerCase();
  if (/(vision|vl|4o|4\.1|4\.5|gpt-5|gpt-6|o1|o3|o4|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gemini)/.test(m)) {
    return false;
  }
  if (/(deepseek-chat|deepseek-reasoner|deepseek-r1|deepseek-v3|deepseek-coder|qwen-coder|qwen2\.5-coder|llama-3\.1|llama-3\.3|mistral-large)/.test(m)) {
    return true;
  }
  return false;
}

export function isDeclaredMultimodalFlagship(model: string): boolean {
  const m = model.toLowerCase();
  return /(claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|o1|o3|o4|gemini-1\.5|gemini-2|gemini-3)/.test(m);
}

const RESPONSE_GUARDS = new WeakMap<Response, () => void>();

export function releaseResponseGuard(res: Response | null | undefined): void {
  if (!res) return;
  const cleanup = RESPONSE_GUARDS.get(res);
  if (cleanup) {
    RESPONSE_GUARDS.delete(res);
    cleanup();
  }
}

/**
 * Keeps both the deadline timer and external AbortSignal bound to the underlying fetch transport
 * across the ENTIRE response body lifecycle (headers + body download), cleaning up automatically
 * when aborted, errored, or explicitly released after body completion.
 */
export async function fetchWithDeadline(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (externalSignal?.aborted) {
    throw new Error('任务已中止');
  }
  const ctrl = new AbortController();
  let cleaned = false;
  let timer: NodeJS.Timeout | undefined;

  const onExternalAbort = (): void => {
    ctrl.abort(externalSignal?.reason ?? new Error('任务已中止'));
    cleanup();
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  timer = setTimeout(() => {
    ctrl.abort(new Error(`请求超时 (${timeoutMs}ms)`));
    cleanup();
  }, timeoutMs);
  timer.unref?.();

  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    RESPONSE_GUARDS.set(res, cleanup);
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

export async function readResponseBufferWithGuard(
  res: Response,
  opts: { maxBytes: number; idleTimeoutMs?: number; signal?: AbortSignal },
): Promise<Buffer> {
  const idleMs = opts.idleTimeoutMs ?? 30_000;
  try {
    const contentLen = Number(res.headers.get('content-length') || '0');
    if (contentLen > opts.maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`响应体超出上限 (${Math.round(opts.maxBytes / (1024 * 1024))} MiB)`);
    }
    const body = res.body;
    if (!body) {
      const ab = await res.arrayBuffer();
      if (ab.byteLength > opts.maxBytes) {
        throw new Error(`响应体超出上限 (${Math.round(opts.maxBytes / (1024 * 1024))} MiB)`);
      }
      return Buffer.from(ab);
    }
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        if (opts.signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new Error('任务已中止（本地已停止，上游计费未知）');
        }
        let idleTimer: NodeJS.Timeout | undefined;
        const step = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            idleTimer = setTimeout(() => {
              void reader.cancel().catch(() => {});
              reject(new Error(`响应体读取空闲超时 (${idleMs}ms)`));
            }, idleMs);
            idleTimer.unref?.();
          }),
        ]).finally(() => {
          if (idleTimer) clearTimeout(idleTimer);
        });
        if (step.done) break;
        total += step.value.byteLength;
        if (total > opts.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`响应体超出上限 (${Math.round(opts.maxBytes / (1024 * 1024))} MiB)`);
        }
        chunks.push(Buffer.from(step.value));
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock();
    }
  } finally {
    releaseResponseGuard(res);
  }
}

export function makeErrorResult(
  dialect: WireDialect,
  httpStatus: number,
  latencyMs: number,
  errorMessage: string,
  headers: Record<string, string> = {},
  apiKey = '',
  errorCode?: string,
  rawExcerpt?: string,
): DriverCallResult {
  return {
    ok: false,
    httpStatus,
    dialect,
    text: '',
    thinkingText: '',
    toolCalls: [],
    usage: zeroUsage(),
    latencyMs,
    ttftMs: null,
    tps: null,
    headers,
    errorCode,
    errorMessage: scrubSecrets(errorMessage, apiKey ? [apiKey] : []),
    rawExcerpt: rawExcerpt ? scrubSecrets(rawExcerpt.slice(0, 600), apiKey ? [apiKey] : []) : undefined,
  };
}

export async function readSsePayloads(
  response: Response,
  onEvent: (eventType: string, payload: string) => void,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  externalSignal?: AbortSignal,
): Promise<void> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = 'message';
  const deadline = Date.now() + timeoutMs;

  const flushLine = (line: string): void => {
    const clean = line.replace(/\r$/, '');
    if (!clean) {
      currentEvent = 'message';
      return;
    }
    if (clean.startsWith('event:')) {
      currentEvent = clean.slice(6).trim();
      return;
    }
    if (clean.startsWith('data:')) {
      const data = clean.slice(5).trim();
      if (data) onEvent(currentEvent, data);
    }
  };

  try {
    while (true) {
      if (externalSignal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error('任务已中止');
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        throw new Error(`流式读取超时 (${timeoutMs}ms)`);
      }
      let timer: NodeJS.Timeout | undefined;
      const readRes = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            void reader.cancel().catch(() => {});
            reject(new Error(`流式读取超时 (${timeoutMs}ms)`));
          }, remaining);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (readRes.done) break;
      buffer += decoder.decode(readRes.value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        flushLine(line);
        idx = buffer.indexOf('\n');
      }
    }
    if (buffer.trim()) {
      flushLine(buffer);
    }
  } finally {
    reader.releaseLock();
    releaseResponseGuard(response);
  }
}

export function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function computeTps(outputTokens: number, latencyMs: number, ttftMs: number | null, fallbackChars: number): number | null {
  const effectiveTokens = outputTokens > 0 ? outputTokens : Math.max(1, Math.round(fallbackChars / 3.6));
  const genMs = ttftMs !== null && latencyMs > ttftMs + 20 ? latencyMs - ttftMs : latencyMs;
  if (genMs <= 5) return null;
  return Number((effectiveTokens / (genMs / 1000)).toFixed(2));
}
