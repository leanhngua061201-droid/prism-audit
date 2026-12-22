import net from 'node:net';

export interface ValidatedUrl {
  normalized: string;
  host: string;
  isPrivateNetwork: boolean;
}

const CLOUD_META_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
  'fd00:ec2::254',
]);

export function classifyHostPrivacy(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.lan')) {
    return true;
  }
  const ipVer = net.isIP(lower);
  if (ipVer === 4) {
    const parts = lower.split('.').map(Number);
    if (parts[0] === 127 || parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 0) return true;
  }
  if (ipVer === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

export function validateEndpointUrl(rawUrl: string): ValidatedUrl {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('接口地址不能为空');
  }
  if (trimmed.startsWith('sim://')) {
    const host = trimmed.slice('sim://'.length).split('/')[0] || 'official';
    return { normalized: trimmed.replace(/\/+$/, ''), host: `sim://${host}`, isPrivateNetwork: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('接口地址格式非法，请以 https:// 或 http:// 开头');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不允许的协议类型: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('接口地址不允许内嵌账号密码');
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (CLOUD_META_HOSTS.has(bareHost)) {
    throw new Error(`已拦截云元数据敏感目标: ${bareHost}`);
  }
  const clean = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  return {
    normalized: clean,
    host: parsed.host,
    isPrivateNetwork: classifyHostPrivacy(bareHost),
  };
}

export function scrubSecrets(input: string, knownSecrets: string[] = []): string {
  let out = input;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED_KEY]');
    }
  }
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g, '[REDACTED_KEY]');
  return out;
}

export function sanitizeObject<T>(value: T, knownSecrets: string[] = []): T {
  const stack = new WeakSet<object>();
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return scrubSecrets(node, knownSecrets);
    if (!node || typeof node !== 'object') return node;
    if (stack.has(node)) return '[Circular]';
    stack.add(node);
    try {
      if (Array.isArray(node)) return node.map(walk);
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (/^(api[_-]?key|authorization|x-api-key|x-goog-api-key|secret|token)$/i.test(k)) {
          continue;
        }
        result[k] = walk(v);
      }
      return result;
    } finally {
      stack.delete(node);
    }
  };
  return walk(value) as T;
}

export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly capacity: number;
  private readonly refillPerSec: number;

  constructor(capacity: number, refillPerSec: number) {
    this.capacity = capacity;
    this.tokens = capacity;
    this.refillPerSec = refillPerSec;
    this.lastRefill = Date.now();
  }

  consume(cost = 1): boolean {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefill = now;
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

export function isLocalHostHeader(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  return (
    h === `127.0.0.1:${expectedPort}` ||
    h === `localhost:${expectedPort}` ||
    h === `[::1]:${expectedPort}`
  );
}

export function isAllowedOrigin(originHeader: string | undefined, expectedPort: number): boolean {
  if (!originHeader) return true;
  const o = originHeader.trim().toLowerCase();
  return (
    o === `http://127.0.0.1:${expectedPort}` ||
    o === `http://localhost:${expectedPort}` ||
    o === `http://[::1]:${expectedPort}`
  );
}
