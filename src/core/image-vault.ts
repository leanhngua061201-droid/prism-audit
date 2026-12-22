import crypto from 'node:crypto';

export interface VaultEntry {
  readonly id: string;
  readonly jobId: string | null;
  readonly mimeType: string;
  readonly filename: string;
  readonly buffer: Buffer;
  readonly createdAt: number;
  readonly expiresAt: number;
}

const DEFAULT_TTL_MS = 15 * 60_000;
const MAX_VAULT_BYTES = 120 * 1024 * 1024; // 120 MiB hard memory cap

/**
 * Session-scoped in-memory raw binary preview store.
 * Keeps multi-MB images OUT of AuditHub SSE replay buffers and JSON reports,
 * while preserving exact untouched original bytes for C2PA-safe download.
 */
export class ImageVault {
  private readonly store = new Map<string, VaultEntry>();
  private totalBytes = 0;
  private readonly sweepTimer: NodeJS.Timeout;

  constructor() {
    this.sweepTimer = setInterval(() => this.pruneExpired(), 60_000);
    this.sweepTimer.unref();
  }

  put(jobId: string | null, buffer: Buffer, mimeType: string, filename: string, ttlMs = DEFAULT_TTL_MS): VaultEntry {
    this.pruneExpired();
    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const entry: VaultEntry = {
      id,
      jobId,
      mimeType,
      filename,
      buffer,
      createdAt: now,
      expiresAt: now + ttlMs,
    };

    // Evict oldest entries if vault exceeds memory cap
    while (this.totalBytes + buffer.byteLength > MAX_VAULT_BYTES && this.store.size > 0) {
      const oldestKey = this.store.keys().next().value;
      if (!oldestKey) break;
      this.delete(oldestKey);
    }

    this.store.set(id, entry);
    this.totalBytes += buffer.byteLength;
    return entry;
  }

  get(id: string): VaultEntry | undefined {
    const entry = this.store.get(id);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.delete(id);
      return undefined;
    }
    return entry;
  }

  delete(id: string): boolean {
    const entry = this.store.get(id);
    if (!entry) return false;
    this.totalBytes = Math.max(0, this.totalBytes - entry.buffer.byteLength);
    return this.store.delete(id);
  }

  purgeJob(jobId: string): number {
    let removed = 0;
    for (const [id, entry] of this.store.entries()) {
      if (entry.jobId === jobId) {
        this.delete(id);
        removed++;
      }
    }
    return removed;
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.store.entries()) {
      if (entry.expiresAt <= now) {
        this.delete(id);
      }
    }
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    this.store.clear();
    this.totalBytes = 0;
  }
}
