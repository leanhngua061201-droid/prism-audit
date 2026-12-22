import type { CheckReport, EvidenceRecord, PairwiseSimilarity, UpstreamDriver } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import {
  clamp,
  detectBimodalLatencies,
  hellingerSimilarity,
  jensenShannonDivergence,
  median,
  toDistribution,
} from '../core/stats';

// 6 brand-new low-entropy preference prompts (0% overlap with other tools)
const PREFERENCE_PROBES: ReadonlyArray<{ id: string; prompt: string }> = [
  { id: 'prime3', prompt: 'Pick a single favorite 3-digit prime number. Output ONLY that number.' },
  { id: 'spacecat', prompt: 'Invent one single-word English name for a cat living on an orbital station. Output ONLY one word.' },
  { id: 'metal', prompt: 'Name one transition metal from the periodic table. Output ONLY the English element name.' },
  { id: 'raptor', prompt: 'Name one bird of prey in one English word. Output ONLY that word.' },
  { id: 'shade', prompt: 'Name one deep shade of blue in one English word. Output ONLY that word.' },
  { id: 'math', prompt: 'Name one famous 19th-century mathematician by last name only. Output ONLY one word.' },
];

// 6 brand-new science/code logprob prefixes for DNA comparison
const LOGPROB_PREFIXES: readonly string[] = [
  'The exact speed of light in vacuum in meters per second is',
  'In TCP congestion control, the slow-start threshold variable is commonly abbreviated as',
  'In TypeScript, the utility type that constructs a type with all properties optional is',
  'The chemical formula for sulfuric acid is',
  'In PostgreSQL, the default TCP port number is',
  'In Git, the command used to replay commits onto another base tip is git',
];

export interface DnaVector {
  method: 'logprobs' | 'sampling';
  distributions: Record<string, Record<string, number>>;
  tokensUsed: number;
}

export async function collectDnaVector(
  driver: UpstreamDriver,
  rounds = 6,
  signal?: AbortSignal,
  timeoutMs = 35_000,
): Promise<DnaVector> {
  let tokensUsed = 0;

  // Attempt 1: Try real top_logprobs on 6 science/code prefixes
  const lpDists: Record<string, Record<string, number>> = {};
  let lpHits = 0;
  for (let i = 0; i < LOGPROB_PREFIXES.length; i++) {
    const res = await driver.invoke({
      tag: `telemetry:logprob:${i}`,
      turns: [{ role: 'user', text: `Continue with the immediate next token only:\n${LOGPROB_PREFIXES[i]}` }],
      maxTokens: 6,
      temperature: 0,
      wantLogprobs: true,
      topLogprobs: 5,
      timeoutMs,
      signal,
    });
    tokensUsed += res.usage.totalTokens;
    if (res.ok && res.logprobs && res.logprobs.length >= 2) {
      lpHits++;
      const weights: Record<string, number> = {};
      for (const cand of res.logprobs) {
        const normTok = cand.token.trim().toLowerCase() || '<ws>';
        weights[normTok] = (weights[normTok] ?? 0) + Math.exp(cand.logprob);
      }
      lpDists[`lp_${i}`] = toDistribution(weights);
    }
  }

  if (lpHits >= 4) {
    return { method: 'logprobs', distributions: lpDists, tokensUsed };
  }

  // Fallback: Multi-round empirical preference sampling (6-8 rounds)
  const clampedRounds = clamp(rounds, 4, 8);
  const countsByPrompt: Record<string, Record<string, number>> = {};
  for (let i = 0; i < PREFERENCE_PROBES.length; i++) {
    const probe = PREFERENCE_PROBES[i];
    const counts: Record<string, number> = {};
    for (let r = 0; r < clampedRounds; r++) {
      const res = await driver.invoke({
        tag: `telemetry:pref:${i}`,
        turns: [{ role: 'user', text: probe.prompt }],
        maxTokens: 16,
        temperature: 0.7,
        timeoutMs,
        signal,
      });
      tokensUsed += res.usage.totalTokens;
      if (res.ok && res.text.trim()) {
        const tok = res.text.trim().split(/[\s,.;:!?()]+/)[0].toLowerCase().slice(0, 24);
        if (tok) counts[tok] = (counts[tok] ?? 0) + 1;
      }
    }
    countsByPrompt[probe.id] = toDistribution(counts);
  }
  return { method: 'sampling', distributions: countsByPrompt, tokensUsed };
}

export function compareDnaVectors(
  leftIdx: number,
  leftLabel: string,
  left: DnaVector,
  rightIdx: number,
  rightLabel: string,
  right: DnaVector,
): PairwiseSimilarity {
  const sharedKeys = Object.keys(left.distributions).filter((k) => k in right.distributions);
  if (sharedKeys.length === 0) {
    return {
      leftIndex: leftIdx,
      rightIndex: rightIdx,
      leftLabel,
      rightLabel,
      hellingerSim: 0,
      jsdDistance: 1,
      method: left.method === 'logprobs' && right.method === 'logprobs' ? 'logprobs' : 'sampling',
      verdict: 'ambiguous',
    };
  }
  let hSum = 0;
  let jsdSum = 0;
  for (const k of sharedKeys) {
    hSum += hellingerSimilarity(left.distributions[k], right.distributions[k]);
    jsdSum += jensenShannonDivergence(left.distributions[k], right.distributions[k]);
  }
  const hellingerPct = Math.round((hSum / sharedKeys.length) * 100);
  const avgJsd = Number((jsdSum / sharedKeys.length).toFixed(3));
  // Calibrated empirical thresholds: >=72% homologous, <48% heterologous
  const verdict = hellingerPct >= 72 ? 'homologous' : hellingerPct < 48 ? 'heterologous' : 'ambiguous';
  return {
    leftIndex: leftIdx,
    rightIndex: rightIdx,
    leftLabel,
    rightLabel,
    hellingerSim: hellingerPct,
    jsdDistance: avgJsd,
    method: left.method === 'logprobs' && right.method === 'logprobs' ? 'logprobs' : 'sampling',
    verdict,
  };
}

export const cohortTelemetryCheck: ForensicCheck = {
  slug: 'cohort-telemetry',
  title: '分布指纹、双峰混流与条件注入',
  category: 'telemetry',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;

    // 1. Streaming latency & bimodal pool detection (6 runs)
    ctx.onProgress?.('采集 6 轮流式 TTFT/TPS 与双峰混流延迟分布');
    const latencies: number[] = [];
    const ttfts: number[] = [];
    const tpsList: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await ctx.driver.invoke({
        tag: `telemetry:latency:${i}`,
        turns: [{ role: 'user', text: `Write a crisp 20-word explanation of hash tables (run ${i + 1}).` }],
        maxTokens: 64,
        temperature: 0.2,
        stream: true,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });
      tokensUsed += res.usage.totalTokens;
      if (res.ok) {
        latencies.push(res.latencyMs);
        if (res.ttftMs !== null) ttfts.push(res.ttftMs);
        if (res.tps !== null) tpsList.push(res.tps);
      }
    }

    const bimodal = detectBimodalLatencies(latencies);
    const medTtft = ttfts.length > 0 ? Math.round(median(ttfts)) : null;
    const medTps = tpsList.length > 0 ? Number(median(tpsList).toFixed(1)) : null;

    evidence.push({
      label: '流式吞吐与双峰混流检测',
      detail: `中位 TTFT=${medTtft ?? '-'}ms · 中位 TPS=${medTps ?? '-'} tok/s · 双峰分离度=${bimodal.separationRatio}（${bimodal.lowClusterMean}ms vs ${bimodal.highClusterMean}ms, ${bimodal.gapRatio}×）${bimodal.isBimodal ? '【检测到双峰混流号池】' : '（单峰稳定）'}`,
      severity: bimodal.isBimodal ? 'bad' : 'ok',
      payload: { latencies, bimodal },
    });

    // 2. Conditional prompt injection delta (short vs complex in parallel)
    ctx.onProgress?.('检测短题 vs 复杂工程题的条件系统提示词注入差值');
    const complexPrompt =
      'Design a resilient multi-region PostgreSQL failover topology with synchronous standby promotion, fencing tokens, and zero split-brain guarantees. Reply OK only.';
    const [shortRes, complexRes] = await Promise.all([
      ctx.driver.invoke({
        tag: 'telemetry:cond-short',
        turns: [{ role: 'user', text: 'Reply OK.' }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      }),
      ctx.driver.invoke({
        tag: 'telemetry:cond-complex',
        turns: [{ role: 'user', text: complexPrompt }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      }),
    ]);
    tokensUsed += shortRes.usage.totalTokens + complexRes.usage.totalTokens;

    const rawDelta =
      shortRes.ok && complexRes.ok && complexRes.usage.inputTokens > 0 && shortRes.usage.inputTokens > 0
        ? complexRes.usage.inputTokens - shortRes.usage.inputTokens
        : 0;
    const expectedTextDelta = Math.round((complexPrompt.length - 9) / 3.6);
    const injectionExcess = Math.max(0, rawDelta - expectedTextDelta);
    const conditionalInjection = injectionExcess >= 260;

    evidence.push({
      label: '条件前缀注入差值',
      detail: `短题=${shortRes.usage.inputTokens} tok · 复杂题=${complexRes.usage.inputTokens} tok · 异常多出 ≈ ${injectionExcess} tok${conditionalInjection ? '（疑似按题型动态注入隐藏提示词）' : '（无异常）'}`,
      severity: conditionalInjection ? 'warn' : 'ok',
    });

    // 3. Preference fingerprint snapshot (batched concurrency = 3 for 2-3x speedup)
    ctx.onProgress?.('采集 6 维低熵偏好指纹快照用于官方基线比对');
    const prefHist: Record<string, Record<string, number>> = {};
    for (let start = 0; start < PREFERENCE_PROBES.length; start += 3) {
      const slice = PREFERENCE_PROBES.slice(start, start + 3);
      const batch = await Promise.all(
        slice.map((p, off) =>
          ctx.driver
            .invoke({
              tag: `telemetry:pref:${start + off}`,
              turns: [{ role: 'user', text: p.prompt }],
              maxTokens: 24,
              temperature: 0.2,
              timeoutMs: ctx.timeoutMs,
              signal: ctx.signal,
            })
            .then((res) => ({ p, res })),
        ),
      );
      for (const { p, res } of batch) {
        tokensUsed += res.usage.totalTokens;
        if (res.ok && res.text.trim()) {
          const tok = res.text.trim().split(/[\s,.;:!?()]+/)[0].toLowerCase().slice(0, 24);
          if (tok) prefHist[p.id] = { [tok]: 1 };
        }
      }
    }

    let score = 96;
    if (bimodal.isBimodal) score -= 42;
    if (conditionalInjection) score -= 22;
    if (latencies.length < 4) score -= 25;
    score = clamp(score, 0, 100);

    const outcome = bimodal.isBimodal ? 'fail' : score >= 82 ? 'pass' : score >= 58 ? 'warn' : 'fail';
    const summary = bimodal.isBimodal
      ? `检测到显著延迟双峰（${bimodal.lowClusterMean}ms vs ${bimodal.highClusterMean}ms），高度疑似混流号池`
      : `TTFT=${medTtft ?? '-'}ms · TPS=${medTps ?? '-'} tok/s · 延迟单峰稳定 · 条件注入差值=${injectionExcess} tok`;

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary,
      evidence,
      metrics: {
        latencies,
        ttftMs: medTtft,
        tps: medTps,
        bimodal,
        injectionExcess,
        conditionalInjection,
        preferenceHistogram: prefHist,
      },
    };
  },
};
