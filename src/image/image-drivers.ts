import zlib from 'node:zlib';
import type { EndpointSpec, ImageDialect } from '../types';
import {
  extractForensicHeaders,
  fetchWithDeadline,
  readResponseBufferWithGuard,
  releaseResponseGuard,
  safeJsonParse,
} from '../drivers/base';
import { IMAGE_LIMITS, EIGHT_COLOR_PALETTE, computeCrc32, type ColorSwatch } from './binary-inspector';
import { isSimLabActive } from '../core/settings';
import { scrubSecrets } from '../core/net-guard';

export interface ImageGenRequest {
  prompt: string;
  size?: string;
  quality?: 'low' | 'medium' | 'high';
  background?: 'transparent' | 'opaque';
  outputFormat?: 'png' | 'jpeg' | 'webp';
  timeoutMs?: number;
  signal?: AbortSignal;
  simHint?: {
    quadrants?: Record<'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight', ColorSwatch['id']>;
    mode?: 'tiles' | 'edit';
    centerColor?: ColorSwatch['id'];
  };
}

export interface ImageEditRequest {
  imagePng: Buffer;
  maskPng: Buffer;
  prompt: string;
  size?: string;
  outputFormat?: 'png';
  timeoutMs?: number;
  signal?: AbortSignal;
  simHint?: {
    centerColor: ColorSwatch['id'];
    maskBox: { x0: number; y0: number; x1: number; y1: number };
  };
}

export interface ImageCallResponse {
  ok: boolean;
  httpStatus: number;
  dialect: ImageDialect;
  imageBuffer: Buffer | null;
  mimeType: string;
  deliveryMode: 'b64_json' | 'url' | 'inlineData' | 'sim' | 'none';
  deliveryHost?: string;
  latencyMs: number;
  usage: Record<string, unknown> | null;
  headers: Record<string, string>;
  outputFormatField?: string;
  billingUncertain: boolean;
  errorMessage?: string;
}

export interface ImageDriver {
  readonly dialect: ImageDialect;
  readonly spec: EndpointSpec;
  generate(req: ImageGenRequest): Promise<ImageCallResponse>;
  edit?(req: ImageEditRequest): Promise<ImageCallResponse>;
}

export function resolveImageDialect(spec: EndpointSpec, requested?: ImageDialect | 'auto'): ImageDialect {
  if (requested && requested !== 'auto') return requested;
  const u = spec.baseUrl.toLowerCase();
  const m = spec.model.toLowerCase();
  if (u.includes('googleapis.com') || u.includes('/v1beta') || m.includes('gemini') || m.includes('imagen')) {
    return 'gemini-image';
  }
  return 'openai-images';
}

function buildImagesGenUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/images/generations')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/images/generations`;
  return `${clean}/v1/images/generations`;
}

function buildImagesEditUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/images/edits')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/images/edits`;
  return `${clean}/v1/images/edits`;
}

async function downloadImageUrl(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ buffer: Buffer; mimeType: string; host: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`非法图片下载协议: ${parsed.protocol}`);
  }
  // Never forward upstream API keys to signed CDN download URLs
  const res = await fetchWithDeadline(url, { method: 'GET' }, timeoutMs, signal);
  if (!res.ok) {
    releaseResponseGuard(res);
    throw new Error(`原图下载失败 (HTTP ${res.status})`);
  }
  const mimeType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
  const buffer = await readResponseBufferWithGuard(res, {
    maxBytes: IMAGE_LIMITS.maxFileBytes,
    idleTimeoutMs: Math.min(timeoutMs, 30_000),
    signal,
  });
  return { buffer, mimeType, host: parsed.host };
}

class OpenAIImageDriver implements ImageDriver {
  readonly dialect = 'openai-images' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async generate(req: ImageGenRequest): Promise<ImageCallResponse> {
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 90_000;
    const url = buildImagesGenUrl(this.spec.baseUrl);
    const body: Record<string, unknown> = {
      model: this.spec.model,
      prompt: req.prompt,
      size: req.size ?? '1024x1024',
      n: 1,
    };
    if (req.quality) body.quality = req.quality;
    if (req.background) body.background = req.background;
    if (req.outputFormat) body.output_format = req.outputFormat;

    let submitted = false;
    let res: Response | null = null;
    try {
      submitted = true;
      res = await fetchWithDeadline(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.spec.apiKey}`,
          },
          body: JSON.stringify(body),
        },
        timeoutMs,
        req.signal,
      );
      const headers = extractForensicHeaders(res.headers);
      const rawBuf = await readResponseBufferWithGuard(res, {
        maxBytes: IMAGE_LIMITS.maxFileBytes + 4 * 1024 * 1024, // room for base64 JSON envelope
        idleTimeoutMs: Math.min(timeoutMs, 45_000),
        signal: req.signal,
      });
      const rawText = rawBuf.toString('utf8');
      const latencyMs = Math.round(performance.now() - started);

      if (!res.ok) {
        const errJson = safeJsonParse<{ error?: { message?: string } }>(rawText);
        return {
          ok: false,
          httpStatus: res.status,
          dialect: this.dialect,
          imageBuffer: null,
          mimeType: 'application/octet-stream',
          deliveryMode: 'none',
          latencyMs,
          usage: null,
          headers,
          billingUncertain: false,
          errorMessage: scrubSecrets(errJson?.error?.message || rawText.slice(0, 260) || `HTTP ${res.status}`, [this.spec.apiKey]),
        };
      }

      const json = safeJsonParse<Record<string, unknown>>(rawText);
      const dataArr = Array.isArray(json?.data) ? (json.data as Array<Record<string, unknown>>) : [];
      const item = dataArr[0] ?? {};
      let imageBuffer: Buffer | null = null;
      let mimeType = `image/${req.outputFormat ?? 'png'}`;
      let deliveryMode: ImageCallResponse['deliveryMode'] = 'none';
      let deliveryHost: string | undefined;

      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        imageBuffer = Buffer.from(item.b64_json, 'base64');
        deliveryMode = 'b64_json';
      } else if (typeof item.url === 'string' && item.url.length > 0) {
        const dl = await downloadImageUrl(item.url, Math.max(20_000, timeoutMs), req.signal);
        imageBuffer = dl.buffer;
        mimeType = dl.mimeType;
        deliveryMode = 'url';
        deliveryHost = dl.host; // NEVER persist signed query URLs!
      }

      return {
        ok: imageBuffer !== null,
        httpStatus: res.status,
        dialect: this.dialect,
        imageBuffer,
        mimeType,
        deliveryMode,
        deliveryHost,
        latencyMs: Math.round(performance.now() - started),
        usage: (json?.usage as Record<string, unknown>) ?? null,
        headers,
        outputFormatField: typeof json?.output_format === 'string' ? json.output_format : undefined,
        billingUncertain: false,
        errorMessage: imageBuffer ? undefined : '响应成功但未包含 b64_json 或 url 图片载体',
      };
    } catch (err) {
      releaseResponseGuard(res);
      return {
        ok: false,
        httpStatus: 0,
        dialect: this.dialect,
        imageBuffer: null,
        mimeType: 'application/octet-stream',
        deliveryMode: 'none',
        latencyMs: Math.round(performance.now() - started),
        usage: null,
        headers: {},
        billingUncertain: submitted, // Paid request may have been accepted upstream
        errorMessage: `${scrubSecrets(err instanceof Error ? err.message : String(err), [this.spec.apiKey])}${submitted ? '（本地已停止，上游计费未知，不自动重试）' : ''}`,
      };
    }
  }

  async edit(req: ImageEditRequest): Promise<ImageCallResponse> {
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 90_000;
    const url = buildImagesEditUrl(this.spec.baseUrl);
    const form = new FormData();
    form.append('model', this.spec.model);
    form.append('prompt', req.prompt);
    if (req.size) form.append('size', req.size);
    if (req.outputFormat) form.append('output_format', req.outputFormat);
    form.append('image', new Blob([new Uint8Array(req.imagePng)], { type: 'image/png' }), 'canvas.png');
    form.append('mask', new Blob([new Uint8Array(req.maskPng)], { type: 'image/png' }), 'mask.png');

    let submitted = false;
    let res: Response | null = null;
    try {
      submitted = true;
      res = await fetchWithDeadline(
        url,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.spec.apiKey}` },
          body: form,
        },
        timeoutMs,
        req.signal,
      );
      const headers = extractForensicHeaders(res.headers);
      const rawBuf = await readResponseBufferWithGuard(res, {
        maxBytes: IMAGE_LIMITS.maxFileBytes + 4 * 1024 * 1024,
        idleTimeoutMs: Math.min(timeoutMs, 45_000),
        signal: req.signal,
      });
      const rawText = rawBuf.toString('utf8');

      if (!res.ok) {
        const errJson = safeJsonParse<{ error?: { message?: string } }>(rawText);
        return {
          ok: false,
          httpStatus: res.status,
          dialect: this.dialect,
          imageBuffer: null,
          mimeType: 'application/octet-stream',
          deliveryMode: 'none',
          latencyMs: Math.round(performance.now() - started),
          usage: null,
          headers,
          billingUncertain: false,
          errorMessage: scrubSecrets(errJson?.error?.message || rawText.slice(0, 260) || `HTTP ${res.status}`, [this.spec.apiKey]),
        };
      }

      const json = safeJsonParse<Record<string, unknown>>(rawText);
      const dataArr = Array.isArray(json?.data) ? (json.data as Array<Record<string, unknown>>) : [];
      const item = dataArr[0] ?? {};
      let imageBuffer: Buffer | null = null;
      let mimeType = 'image/png';
      let deliveryMode: ImageCallResponse['deliveryMode'] = 'none';
      let deliveryHost: string | undefined;

      if (typeof item.b64_json === 'string') {
        imageBuffer = Buffer.from(item.b64_json, 'base64');
        deliveryMode = 'b64_json';
      } else if (typeof item.url === 'string') {
        const dl = await downloadImageUrl(item.url, Math.max(20_000, timeoutMs), req.signal);
        imageBuffer = dl.buffer;
        mimeType = dl.mimeType;
        deliveryMode = 'url';
        deliveryHost = dl.host;
      }

      return {
        ok: imageBuffer !== null,
        httpStatus: res.status,
        dialect: this.dialect,
        imageBuffer,
        mimeType,
        deliveryMode,
        deliveryHost,
        latencyMs: Math.round(performance.now() - started),
        usage: (json?.usage as Record<string, unknown>) ?? null,
        headers,
        billingUncertain: false,
        errorMessage: imageBuffer ? undefined : '编辑响应未返回图片载荷',
      };
    } catch (err) {
      releaseResponseGuard(res);
      return {
        ok: false,
        httpStatus: 0,
        dialect: this.dialect,
        imageBuffer: null,
        mimeType: 'application/octet-stream',
        deliveryMode: 'none',
        latencyMs: Math.round(performance.now() - started),
        usage: null,
        headers: {},
        billingUncertain: submitted,
        errorMessage: `${scrubSecrets(err instanceof Error ? err.message : String(err), [this.spec.apiKey])}${submitted ? '（本地已停止，上游计费未知，不自动重试）' : ''}`,
      };
    }
  }
}

class GeminiImageDriver implements ImageDriver {
  readonly dialect = 'gemini-image' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async generate(req: ImageGenRequest): Promise<ImageCallResponse> {
    const started = performance.now();
    const timeoutMs = req.timeoutMs ?? 90_000;
    const cleanBase = this.spec.baseUrl.replace(/\/+$/, '');
    const cleanModel = this.spec.model.replace(/^models\//, '');
    const url = cleanBase.includes('/v1beta')
      ? `${cleanBase}/models/${encodeURIComponent(cleanModel)}:generateContent`
      : `${cleanBase}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;

    const headersReq: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-goog-api-key': this.spec.apiKey,
    };
    const isGoogle = /googleapis\.com/i.test(this.spec.baseUrl) || this.spec.apiKey.startsWith('AIza');
    if (!isGoogle) headersReq.Authorization = `Bearer ${this.spec.apiKey}`;

    let submitted = false;
    let res: Response | null = null;
    try {
      submitted = true;
      res = await fetchWithDeadline(
        url,
        {
          method: 'POST',
          headers: headersReq,
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: req.prompt }] }],
            generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
          }),
        },
        timeoutMs,
        req.signal,
      );
      const headers = extractForensicHeaders(res.headers);
      const rawBuf = await readResponseBufferWithGuard(res, {
        maxBytes: IMAGE_LIMITS.maxFileBytes + 4 * 1024 * 1024,
        idleTimeoutMs: Math.min(timeoutMs, 45_000),
        signal: req.signal,
      });
      const rawText = rawBuf.toString('utf8');
      if (!res.ok) {
        return {
          ok: false,
          httpStatus: res.status,
          dialect: this.dialect,
          imageBuffer: null,
          mimeType: 'application/octet-stream',
          deliveryMode: 'none',
          latencyMs: Math.round(performance.now() - started),
          usage: null,
          headers,
          billingUncertain: false,
          errorMessage: scrubSecrets(rawText.slice(0, 260) || `HTTP ${res.status}`, [this.spec.apiKey]),
        };
      }
      const json = safeJsonParse<Record<string, unknown>>(rawText);
      const candidates = Array.isArray(json?.candidates) ? (json.candidates as Array<Record<string, unknown>>) : [];
      const parts = Array.isArray((candidates[0]?.content as Record<string, unknown>)?.parts)
        ? ((candidates[0].content as Record<string, unknown>).parts as Array<Record<string, unknown>>)
        : [];
      let imageBuffer: Buffer | null = null;
      let mimeType = 'image/png';
      for (const p of parts) {
        const inline = p.inlineData as { mimeType?: string; data?: string } | undefined;
        if (inline?.data) {
          imageBuffer = Buffer.from(inline.data, 'base64');
          mimeType = inline.mimeType || 'image/png';
          break;
        }
      }
      return {
        ok: imageBuffer !== null,
        httpStatus: res.status,
        dialect: this.dialect,
        imageBuffer,
        mimeType,
        deliveryMode: imageBuffer ? 'inlineData' : 'none',
        latencyMs: Math.round(performance.now() - started),
        usage: (json?.usageMetadata as Record<string, unknown>) ?? null,
        headers,
        billingUncertain: false,
        errorMessage: imageBuffer ? undefined : 'Gemini 响应中未找到 inlineData 图片载荷',
      };
    } catch (err) {
      releaseResponseGuard(res);
      return {
        ok: false,
        httpStatus: 0,
        dialect: this.dialect,
        imageBuffer: null,
        mimeType: 'application/octet-stream',
        deliveryMode: 'none',
        latencyMs: Math.round(performance.now() - started),
        usage: null,
        headers: {},
        billingUncertain: submitted,
        errorMessage: `${scrubSecrets(err instanceof Error ? err.message : String(err), [this.spec.apiKey])}${submitted ? '（本地已停止，上游计费未知，不自动重试）' : ''}`,
      };
    }
  }
}

// ---------------- Synthetic PNG Encoder for Edit Canvases & Simulation Profiles ----------------

function pngChunk(type: string, data: Buffer): Buffer {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(computeCrc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

export function encodeRgbaPngBuffer(width: number, height: number, rgba: Uint8Array, extraChunks: Array<{ type: string; data: Buffer }> = []): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    ...extraChunks.map((c) => pngChunk(c.type, c.data)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function encodeRgbPngBuffer(width: number, height: number, rgb: Uint8Array, extraChunks: Array<{ type: string; data: Buffer }> = []): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    ...extraChunks.map((c) => pngChunk(c.type, c.data)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function rgbForSwatch(id: ColorSwatch['id']): [number, number, number] {
  return (EIGHT_COLOR_PALETTE.find((s) => s.id === id) ?? EIGHT_COLOR_PALETTE[0]).rgb;
}

class SimImageDriver implements ImageDriver {
  readonly dialect: ImageDialect;
  readonly spec: EndpointSpec;
  private readonly mode: string;

  constructor(spec: EndpointSpec, dialect: ImageDialect) {
    this.spec = spec;
    this.dialect = dialect;
    this.mode = spec.baseUrl.replace(/^sim:\/\//, '').split('/')[0].toLowerCase();
  }

  async generate(req: ImageGenRequest): Promise<ImageCallResponse> {
    const w = 256;
    const h = 256;
    const quads = req.simHint?.quadrants ?? {
      topLeft: 'red',
      topRight: 'blue',
      bottomLeft: 'green',
      bottomRight: 'yellow',
    };

    if (this.mode.includes('fake-checker') || this.mode.includes('spoof')) {
      // Simulates a relay swapping in a ComfyUI RGB model that paints a fake checkerboard instead of transparent RGBA
      const rgb = new Uint8Array(w * h * 3);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const chk = ((x >> 4) + (y >> 4)) & 1 ? 250 : 204;
          const i = (y * w + x) * 3;
          rgb[i] = chk;
          rgb[i + 1] = chk;
          rgb[i + 2] = chk;
        }
      }
      const wfChunk = Buffer.from('workflow\0{"nodes":[{"type":"KSampler"}]}', 'utf8');
      const buf = encodeRgbPngBuffer(w, h, rgb, [{ type: 'tEXt', data: wfChunk }]);
      return {
        ok: true,
        httpStatus: 200,
        dialect: this.dialect,
        imageBuffer: buf,
        mimeType: 'image/png',
        deliveryMode: 'sim',
        latencyMs: 280,
        usage: null,
        headers: { via: '1.1 fake-relay' },
        billingUncertain: false,
      };
    }

    // Valid RGBA with separated 2x2 opaque tiles matching requested quadrants
    const rgba = new Uint8Array(w * h * 4);
    const paintTile = (x0: number, y0: number, tw: number, th: number, rgb: [number, number, number]) => {
      for (let y = y0; y < y0 + th; y++) {
        for (let x = x0; x < x0 + tw; x++) {
          const i = (y * w + x) * 4;
          rgba[i] = rgb[0];
          rgba[i + 1] = rgb[1];
          rgba[i + 2] = rgb[2];
          rgba[i + 3] = 255;
        }
      }
    };
    const pad = req.quality === 'high' ? 24 : 28;
    const sz = req.quality === 'high' ? 90 : 84;
    paintTile(pad, pad, sz, sz, rgbForSwatch(quads.topLeft));
    paintTile(144, pad, sz, sz, rgbForSwatch(quads.topRight));
    paintTile(pad, 144, sz, sz, rgbForSwatch(quads.bottomLeft));
    paintTile(144, 144, sz, sz, rgbForSwatch(quads.bottomRight));

    const buf = encodeRgbaPngBuffer(w, h, rgba);
    const outTok = req.quality === 'high' ? 1056 : 425;
    return {
      ok: true,
      httpStatus: 200,
      dialect: this.dialect,
      imageBuffer: buf,
      mimeType: 'image/png',
      deliveryMode: 'sim',
      latencyMs: req.quality === 'high' ? 680 : 260,
      usage: {
        input_tokens: 52,
        input_tokens_details: { text_tokens: 52, image_tokens: 0 },
        output_tokens: outTok,
        output_tokens_details: { image_tokens: outTok },
        total_tokens: 52 + outTok,
      },
      headers: { 'x-request-id': 'req_sim_img_001' },
      outputFormatField: 'png',
      billingUncertain: false,
    };
  }

  async edit(req: ImageEditRequest): Promise<ImageCallResponse> {
    if (this.mode.includes('passthrough') || this.mode.includes('spoof')) {
      // Unmodified pass-through: returns input byte-for-byte!
      return {
        ok: true,
        httpStatus: 200,
        dialect: this.dialect,
        imageBuffer: Buffer.from(req.imagePng),
        mimeType: 'image/png',
        deliveryMode: 'sim',
        latencyMs: 140,
        usage: null,
        headers: {},
        billingUncertain: false,
      };
    }
    // Paint exact target color inside mask box while preserving input dimensions & outer pixels
    const { inspectImageBinary } = await import('./binary-inspector');
    const parsed = inspectImageBinary(req.imagePng, true);
    const w = parsed.width || 1024;
    const h = parsed.height || 1024;
    const box = req.simHint?.maskBox ?? { x0: Math.floor(w * 0.33), y0: Math.floor(h * 0.33), x1: Math.floor(w * 0.67), y1: Math.floor(h * 0.67) };
    const rgb = rgbForSwatch(req.simHint?.centerColor ?? 'red');
    const outRgba = parsed.decoded ? new Uint8Array(parsed.decoded.rgba) : new Uint8Array(w * h * 4);
    for (let y = box.y0; y < box.y1; y++) {
      for (let x = box.x0; x < box.x1; x++) {
        const i = (y * w + x) * 4;
        outRgba[i] = rgb[0];
        outRgba[i + 1] = rgb[1];
        outRgba[i + 2] = rgb[2];
        outRgba[i + 3] = 255;
      }
    }
    return {
      ok: true,
      httpStatus: 200,
      dialect: this.dialect,
      imageBuffer: encodeRgbaPngBuffer(w, h, outRgba),
      mimeType: 'image/png',
      deliveryMode: 'sim',
      latencyMs: 310,
      usage: { input_tokens: 180, output_tokens: 425, total_tokens: 605 },
      headers: {},
      billingUncertain: false,
    };
  }
}

export function createImageDriver(spec: EndpointSpec, requested?: ImageDialect | 'auto'): { driver: ImageDriver; dialect: ImageDialect } {
  const dialect = resolveImageDialect(spec, requested);
  if (spec.baseUrl.startsWith('sim://')) {
    if (!isSimLabActive()) {
      throw new Error('模拟出图端点 sim:// 仅在 PRISM_SIM_LAB=1 模式下启用');
    }
    return { driver: new SimImageDriver(spec, dialect), dialect };
  }
  if (dialect === 'gemini-image') {
    return { driver: new GeminiImageDriver(spec), dialect };
  }
  return { driver: new OpenAIImageDriver(spec), dialect };
}
