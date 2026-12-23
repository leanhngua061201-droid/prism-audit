export const APP_TITLE = '棱镜验真 · PrismAudit';
export const APP_VERSION = '1.2.2';
export const DEFAULT_PORT = 18520;
export const MAX_PORT_SCAN = 25;
export const DEFAULT_TIMEOUT_MS = 45_000;
export const DEEP_TIMEOUT_MS = 90_000;
export const JOB_RETENTION_MS = 15 * 60_000;
export const MAX_EVENT_BUFFER = 400;
export const MAX_CONCURRENT_JOBS = 4;

export interface RuntimeConfig {
  host: string;
  port: number;
  openBrowser: boolean;
  simLabEnabled: boolean;
  sessionToken: string;
}

export function isSimLabActive(): boolean {
  return process.env.PRISM_SIM_LAB === '1' || process.env.PRISM_SIM_LAB === 'true';
}

export function estimateTokenBudget(mode: 'single' | 'arena' | 'probe' | 'image' | 'image-blind', depth: 'quick' | 'deep', contextLengths?: number[], candidateCount = 2): { minTokens: number; maxTokens: number } {
  if (mode === 'image' || mode === 'image-blind') {
    return { minTokens: 500, maxTokens: 2500 * Math.max(1, candidateCount) };
  }
  if (mode === 'probe') {
    const ctxSum = (contextLengths ?? [32000]).reduce((acc, n) => acc + n, 0);
    return { minTokens: 1500, maxTokens: Math.max(8000, ctxSum + 4000) };
  }
  if (mode === 'arena') {
    const per = 7500;
    return { minTokens: per * candidateCount, maxTokens: Math.round(per * 1.6 * candidateCount) };
  }
  if (depth === 'quick') {
    return { minTokens: 7000, maxTokens: 12000 };
  }
  const ctxTotal = (contextLengths && contextLengths.length > 0 ? contextLengths : [32000]).reduce((acc, n) => acc + n, 0);
  return {
    minTokens: 24000 + ctxTotal,
    maxTokens: 36000 + Math.round(ctxTotal * 1.15),
  };
}
