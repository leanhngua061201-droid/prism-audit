import crypto from 'node:crypto';
import type {
  AuditDepth,
  BaselineSnapshot,
  CheckReport,
  CheckSlug,
  EndpointSpec,
  ProbeOnlyResult,
  SingleAuditResult,
} from '../types';
import { CHECK_MAP, DEEP_CHECK_SLUGS, QUICK_CHECK_SLUGS } from '../checks';
import { createDriver } from '../drivers/registry';
import { validateEndpointUrl } from '../core/net-guard';
import { synthesizeVerdict } from '../core/verdict';
import { AuditHub } from '../core/job-hub';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';

export interface SinglePipelineInput {
  jobId: string;
  spec: EndpointSpec;
  depth: AuditDepth;
  seed: number;
  contextLengths?: number[];
  cacheRounds?: number;
  dnaRounds?: number;
  timeoutMs?: number;
}

export async function runSingleAuditPipeline(
  hub: AuditHub,
  input: SinglePipelineInput,
  signal: AbortSignal,
): Promise<SingleAuditResult> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const secrets = [input.spec.apiKey];
  const validated = validateEndpointUrl(input.spec.baseUrl);
  const normalizedSpec: EndpointSpec = { ...input.spec, baseUrl: validated.normalized };
  const { driver, dialect } = createDriver(normalizedSpec);

  const slugs = input.depth === 'deep' ? DEEP_CHECK_SLUGS : QUICK_CHECK_SLUGS;
  hub.emit(
    input.jobId,
    'started',
    {
      mode: 'single',
      depth: input.depth,
      totalChecks: slugs.length,
      target: {
        label: normalizedSpec.label || validated.host,
        host: validated.host,
        model: normalizedSpec.model,
        dialect,
        isPrivateNetwork: validated.isPrivateNetwork,
      },
    },
    secrets,
  );

  const checks: CheckReport[] = [];
  for (let idx = 0; idx < slugs.length; idx++) {
    if (signal.aborted) throw new Error('任务已被中止');
    const slug = slugs[idx];
    const check = CHECK_MAP[slug];

    hub.emit(
      input.jobId,
      'step',
      {
        index: idx,
        total: slugs.length,
        slug: check.slug,
        title: check.title,
        status: 'running',
      },
      secrets,
    );

    const report = await check.run({
      driver,
      seed: input.seed,
      signal,
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      contextLengths: input.contextLengths,
      cacheRounds: input.cacheRounds,
      dnaRounds: input.dnaRounds,
      onProgress: (detail) => {
        hub.emit(input.jobId, 'progress', { slug: check.slug, detail }, secrets);
      },
    });

    checks.push(report);
    hub.emit(
      input.jobId,
      'check_done',
      {
        index: idx,
        total: slugs.length,
        check: report,
      },
      secrets,
    );
  }

  const verdict = synthesizeVerdict(checks, normalizedSpec.model);
  const totalTokens = checks.reduce((acc, c) => acc + c.tokensUsed, 0);
  const finishedAt = new Date().toISOString();

  const codecMetrics = checks.find((c) => c.slug === 'codec-ratio')?.metrics ?? {};
  const teleMetrics = checks.find((c) => c.slug === 'cohort-telemetry')?.metrics ?? {};

  // Strictly sanitized baseline snapshot: NO baseUrl, NO apiKey
  const baselineFingerprint: BaselineSnapshot = {
    id: crypto.randomBytes(6).toString('hex'),
    label: normalizedSpec.label || `${normalizedSpec.model} 基线`,
    model: normalizedSpec.model,
    dialect,
    recordedAt: finishedAt,
    zhBpc: typeof codecMetrics.zhBpc === 'number' ? codecMetrics.zhBpc : undefined,
    codeBpc: typeof codecMetrics.codeBpc === 'number' ? codecMetrics.codeBpc : undefined,
    ttftMs: typeof teleMetrics.ttftMs === 'number' ? teleMetrics.ttftMs : undefined,
    tps: typeof teleMetrics.tps === 'number' ? teleMetrics.tps : undefined,
    preferenceHistogram:
      teleMetrics.preferenceHistogram && typeof teleMetrics.preferenceHistogram === 'object'
        ? (teleMetrics.preferenceHistogram as Record<string, Record<string, number>>)
        : undefined,
    trustGrade: verdict.trustGrade,
    usabilityScore: verdict.usabilityScore,
  };

  return {
    mode: 'single',
    jobId: input.jobId,
    startedAt,
    finishedAt,
    depth: input.depth,
    seed: input.seed,
    targetMeta: {
      label: normalizedSpec.label || validated.host,
      host: validated.host,
      model: normalizedSpec.model,
      dialect,
      isPrivateNetwork: validated.isPrivateNetwork,
    },
    verdict,
    checks,
    totalTokens,
    durationMs: Math.round(performance.now() - startedMs),
    baselineFingerprint,
  };
}

export async function runProbeOnlyPipeline(
  hub: AuditHub,
  input: {
    jobId: string;
    spec: EndpointSpec;
    probeSlug: CheckSlug;
    seed: number;
    contextLengths?: number[];
    cacheRounds?: number;
    dnaRounds?: number;
    fpPreset?: 'quick' | 'standard';
    timeoutMs?: number;
  },
  signal: AbortSignal,
): Promise<ProbeOnlyResult> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const secrets = [input.spec.apiKey];
  const validated = validateEndpointUrl(input.spec.baseUrl);
  const normalizedSpec: EndpointSpec = { ...input.spec, baseUrl: validated.normalized };
  const { driver, dialect } = createDriver(normalizedSpec);

  const check = CHECK_MAP[input.probeSlug];
  if (!check) throw new Error(`未知探针模块: ${input.probeSlug}`);

  hub.emit(
    input.jobId,
    'started',
    {
      mode: 'probe',
      totalChecks: 1,
      probeSlug: check.slug,
      target: {
        label: normalizedSpec.label || validated.host,
        host: validated.host,
        model: normalizedSpec.model,
        dialect,
        isPrivateNetwork: validated.isPrivateNetwork,
      },
    },
    secrets,
  );

  hub.emit(input.jobId, 'step', { index: 0, total: 1, slug: check.slug, title: check.title, status: 'running' }, secrets);
  const report = await check.run({
    driver,
    seed: input.seed,
    signal,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    contextLengths: input.contextLengths,
    cacheRounds: input.cacheRounds,
    dnaRounds: input.dnaRounds,
    fpPreset: input.fpPreset,
    onProgress: (detail) => hub.emit(input.jobId, 'progress', { slug: check.slug, detail }, secrets),
  });
  hub.emit(input.jobId, 'check_done', { index: 0, total: 1, check: report }, secrets);

  return {
    mode: 'probe',
    jobId: input.jobId,
    startedAt,
    finishedAt: new Date().toISOString(),
    seed: input.seed,
    targetMeta: {
      label: normalizedSpec.label || validated.host,
      host: validated.host,
      model: normalizedSpec.model,
      dialect,
      isPrivateNetwork: validated.isPrivateNetwork,
    },
    check: report,
    totalTokens: report.tokensUsed,
    durationMs: Math.round(performance.now() - startedMs),
  };
}
