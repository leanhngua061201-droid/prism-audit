import type { CheckCategory, CheckReport, CheckSlug, UpstreamDriver } from '../types';

export interface ForensicContext {
  driver: UpstreamDriver;
  seed: number;
  signal?: AbortSignal;
  timeoutMs: number;
  contextLengths?: number[];
  cacheRounds?: number;
  dnaRounds?: number;
  fpPreset?: 'quick' | 'standard';
  onProgress?: (detail: string) => void;
}

export interface ForensicCheck {
  readonly slug: CheckSlug;
  readonly title: string;
  readonly category: CheckCategory;
  run(ctx: ForensicContext): Promise<CheckReport>;
}
