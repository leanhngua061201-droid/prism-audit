import crypto from 'node:crypto';
import type { AuditMode, FinalAuditResult, JobEventEnvelope } from '../types';
import { JOB_RETENTION_MS, MAX_CONCURRENT_JOBS, MAX_EVENT_BUFFER } from './settings';
import { sanitizeObject } from './net-guard';

export type JobState = 'running' | 'completed' | 'aborted' | 'failed';

export type EventSubscriber = (event: JobEventEnvelope) => void;

export interface ManagedJob {
  readonly id: string;
  readonly mode: AuditMode;
  readonly createdAt: number;
  finishedAt: number | null;
  state: JobState;
  nextSeq: number;
  readonly controller: AbortController;
  readonly events: JobEventEnvelope[];
  readonly subscribers: Set<EventSubscriber>;
  readonly cleanupHooks: Set<() => void>;
  result?: FinalAuditResult;
  error?: string;
}

export class AuditHub {
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.cleanupTimer = setInterval(() => this.pruneExpired(), 60_000);
    this.cleanupTimer.unref();
  }

  activeCount(): number {
    let count = 0;
    for (const j of this.jobs.values()) {
      if (j.state === 'running') count++;
    }
    return count;
  }

  create(mode: AuditMode): ManagedJob {
    this.pruneExpired();
    if (this.activeCount() >= MAX_CONCURRENT_JOBS) {
      throw new Error(`当前并发取证任务已达上限 (${MAX_CONCURRENT_JOBS})，请等待或中止旧任务`);
    }
    const id = crypto.randomBytes(8).toString('hex');
    const job: ManagedJob = {
      id,
      mode,
      createdAt: Date.now(),
      finishedAt: null,
      state: 'running',
      nextSeq: 0,
      controller: new AbortController(),
      events: [],
      subscribers: new Set(),
      cleanupHooks: new Set(),
    };
    this.jobs.set(id, job);
    return job;
  }

  onAbort(id: string, hook: () => void): void {
    const job = this.jobs.get(id);
    if (!job) return;
    if (job.state === 'aborted') {
      try {
        hook();
      } catch {
        // ignore cleanup failure
      }
      return;
    }
    job.cleanupHooks.add(hook);
  }

  get(id: string): ManagedJob | undefined {
    return this.jobs.get(id);
  }

  emit(id: string, type: JobEventEnvelope['type'], data: Record<string, unknown>, secrets: string[] = []): void {
    const job = this.jobs.get(id);
    if (!job) return;
    // Ignore late non-terminal events once job has transitioned out of running
    if (job.state !== 'running' && type !== 'completed' && type !== 'aborted' && type !== 'error') {
      return;
    }
    this.pushAndNotify(job, type, data, secrets);
  }

  private pushAndNotify(
    job: ManagedJob,
    type: JobEventEnvelope['type'],
    data: Record<string, unknown>,
    secrets: string[] = [],
  ): void {
    job.nextSeq += 1;
    const envelope: JobEventEnvelope = {
      seq: job.nextSeq,
      type,
      timestamp: new Date().toISOString(),
      data: sanitizeObject(data, secrets),
    };
    job.events.push(envelope);
    if (job.events.length > MAX_EVENT_BUFFER) {
      job.events.shift();
    }
    for (const fn of job.subscribers) {
      try {
        fn(envelope);
      } catch {
        // Ignore broken subscriber stream
      }
    }
  }

  /**
   * Single synchronous terminal transition gate: ONLY 'running' can enter a terminal state.
   * State is mutated before notifying subscribers; late callbacks after abort/complete/fail are ignored.
   */
  private transitionTerminal(
    id: string,
    nextState: Exclude<JobState, 'running'>,
    eventType: 'completed' | 'aborted' | 'error',
    payload: Record<string, unknown>,
    secrets: string[] = [],
    onCommitted?: (job: ManagedJob) => void,
  ): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running') {
      return false;
    }
    job.state = nextState;
    job.finishedAt = Date.now();
    onCommitted?.(job);
    this.pushAndNotify(job, eventType, payload, secrets);
    return true;
  }

  complete(id: string, result: FinalAuditResult, secrets: string[] = []): void {
    const cleanResult = sanitizeObject(result, secrets);
    this.transitionTerminal(
      id,
      'completed',
      'completed',
      { result: cleanResult },
      secrets,
      (job) => {
        job.result = cleanResult;
      },
    );
  }

  fail(id: string, errorMessage: string, secrets: string[] = []): void {
    const job = this.jobs.get(id);
    if (!job || job.state !== 'running') return;
    if (job.controller.signal.aborted) {
      this.transitionTerminal(id, 'aborted', 'aborted', { reason: '任务已被用户中止' }, secrets);
      return;
    }
    this.transitionTerminal(
      id,
      'failed',
      'error',
      { message: errorMessage },
      secrets,
      (j) => {
        j.error = errorMessage;
      },
    );
  }

  abort(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.state !== 'running') return true;
    const committed = this.transitionTerminal(
      id,
      'aborted',
      'aborted',
      { reason: '用户主动中止任务' },
      [],
      (j) => {
        j.controller.abort();
        for (const hook of j.cleanupHooks) {
          try {
            hook();
          } catch {
            // ignore cleanup errors
          }
        }
        j.cleanupHooks.clear();
      },
    );
    return committed;
  }

  /**
   * Returns true if the caller's lastSeq has already been evicted from the ring buffer.
   */
  isCursorExpired(id: string, lastSeq: number): boolean {
    if (lastSeq <= 0) return false;
    const job = this.jobs.get(id);
    if (!job || job.events.length === 0) return false;
    const oldest = job.events[0].seq;
    return lastSeq < oldest - 1;
  }

  /**
   * Subscribe with deterministic replay of all events strictly after lastSeq.
   * Eliminates early-event loss between POST /v1/audits and stream attach.
   */
  subscribe(id: string, lastSeq: number, listener: EventSubscriber): (() => void) | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    for (const ev of job.events) {
      if (ev.seq > lastSeq) {
        listener(ev);
      }
    }
    job.subscribers.add(listener);
    return () => {
      job.subscribers.delete(listener);
    };
  }

  pruneExpired(): void {
    const cutoff = Date.now() - JOB_RETENTION_MS;
    for (const [id, job] of this.jobs.entries()) {
      if (job.finishedAt !== null && job.finishedAt < cutoff && job.subscribers.size === 0) {
        this.jobs.delete(id);
      }
    }
  }

  dispose(): void {
    clearInterval(this.cleanupTimer);
    for (const job of this.jobs.values()) {
      if (job.state === 'running') job.controller.abort();
      job.subscribers.clear();
    }
    this.jobs.clear();
  }
}
