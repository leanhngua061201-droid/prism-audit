import type {
  ArenaCandidateSummary,
  ArenaCompareResult,
  CheckReport,
  CheckSlug,
  EndpointSpec,
  PairwiseSimilarity,
} from '../types';
import { CHECK_MAP } from '../checks';
import { collectDnaVector, compareDnaVectors, type DnaVector } from '../checks/cohort-telemetry';
import { createDriver } from '../drivers/registry';
import { validateEndpointUrl } from '../core/net-guard';
import { synthesizeVerdict } from '../core/verdict';
import { AuditHub } from '../core/job-hub';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';

const ARENA_CHECK_SLUGS: readonly CheckSlug[] = [
  'crypto-handshake',
  'codec-ratio',
  'logic-forge',
  'cohort-telemetry',
];

export interface ArenaPipelineInput {
  jobId: string;
  candidates: EndpointSpec[];
  seed: number;
  dnaRounds?: number;
  timeoutMs?: number;
}

export async function runArenaComparePipeline(
  hub: AuditHub,
  input: ArenaPipelineInput,
  signal: AbortSignal,
): Promise<ArenaCompareResult> {
  if (input.candidates.length < 2 || input.candidates.length > 5) {
    throw new Error('多站横评需要提供 2 至 5 个对比渠道');
  }
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const secrets = input.candidates.map((c) => c.apiKey).filter(Boolean);

  const prepared = input.candidates.map((spec, index) => {
    const validated = validateEndpointUrl(spec.baseUrl);
    const cleanSpec: EndpointSpec = { ...spec, baseUrl: validated.normalized };
    const { driver, dialect } = createDriver(cleanSpec);
    return {
      index,
      label: spec.label?.trim() || `渠道 #${index + 1} (${validated.host})`,
      host: validated.host,
      spec: cleanSpec,
      driver,
      dialect,
    };
  });

  hub.emit(
    input.jobId,
    'started',
    {
      mode: 'arena',
      totalChecks: prepared.length * (ARENA_CHECK_SLUGS.length + 1),
      candidates: prepared.map((p) => ({ index: p.index, label: p.label, host: p.host, model: p.spec.model, dialect: p.dialect })),
    },
    secrets,
  );

  let totalTokens = 0;
  const dnaVectors: DnaVector[] = new Array(prepared.length);
  const summaries: ArenaCandidateSummary[] = new Array(prepared.length);

  await Promise.all(
    prepared.map(async (item) => {
      const checks: CheckReport[] = [];
      for (const slug of ARENA_CHECK_SLUGS) {
        if (signal.aborted) throw new Error('横评任务已中止');
        const check = CHECK_MAP[slug];
        hub.emit(
          input.jobId,
          'progress',
          { candidateIndex: item.index, label: item.label, slug, detail: `${item.label} 正在执行 ${check.title}` },
          secrets,
        );
        const report = await check.run({
          driver: item.driver,
          seed: input.seed,
          signal,
          timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        });
        checks.push(report);
        totalTokens += report.tokensUsed;
      }

      if (signal.aborted) throw new Error('横评任务已中止');
      hub.emit(
        input.jobId,
        'progress',
        { candidateIndex: item.index, label: item.label, slug: 'dna-vector', detail: `${item.label} 采集 Hellinger/JSD DNA 分布向量` },
        secrets,
      );
      const dna = await collectDnaVector(item.driver, input.dnaRounds ?? 6, signal, input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      dnaVectors[item.index] = dna;
      totalTokens += dna.tokensUsed;

      const verdict = synthesizeVerdict(checks, item.spec.model);
      const codecMetrics = checks.find((c) => c.slug === 'codec-ratio')?.metrics ?? {};
      const teleMetrics = checks.find((c) => c.slug === 'cohort-telemetry')?.metrics ?? {};

      summaries[item.index] = {
        index: item.index,
        label: item.label,
        host: item.host,
        model: item.spec.model,
        dialect: item.dialect,
        trustGrade: verdict.trustGrade,
        trustScore: verdict.trustScore,
        usabilityScore: verdict.usabilityScore,
        ttftMs: typeof teleMetrics.ttftMs === 'number' ? teleMetrics.ttftMs : null,
        tps: typeof teleMetrics.tps === 'number' ? teleMetrics.tps : null,
        zhBpc: typeof codecMetrics.zhBpc === 'number' ? codecMetrics.zhBpc : null,
        codeBpc: typeof codecMetrics.codeBpc === 'number' ? codecMetrics.codeBpc : null,
        vetoCount: verdict.hardVetoes.length,
        checks,
      };
    }),
  );

  const similarityMatrix: PairwiseSimilarity[] = [];
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      similarityMatrix.push(
        compareDnaVectors(i, prepared[i].label, dnaVectors[i], j, prepared[j].label, dnaVectors[j]),
      );
    }
  }

  return {
    mode: 'arena',
    jobId: input.jobId,
    startedAt,
    finishedAt: new Date().toISOString(),
    seed: input.seed,
    candidates: summaries,
    similarityMatrix,
    totalTokens,
    durationMs: Math.round(performance.now() - startedMs),
  };
}
