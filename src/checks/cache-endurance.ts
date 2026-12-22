import type { CheckReport, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng, clamp } from '../core/stats';

/**
 * Generates a ~2.9K-3.1K token unique JSON Schema specification so it safely exceeds
 * OpenAI (1024), Anthropic (2048), and Gemini (2048) official prompt-cache floors.
 */
function buildCacheableSchemaDoc(seed: number): string {
  const rng = new SeededRng(seed ^ 0x434143);
  const properties: Record<string, unknown> = {};
  const domains = ['telemetry', 'ledger', 'settlement', 'routing', 'attestation', 'quota', 'billing', 'audit'];
  const units = ['ms', 'usd_micros', 'bytes', 'tokens', 'ratio', 'count', 'epoch_sec'];

  for (let i = 0; i < 62; i++) {
    const dom = domains[i % domains.length];
    const unit = units[i % units.length];
    const key = `${dom}_metric_${String(i + 1).padStart(2, '0')}_${rng.int(100, 999)}`;
    properties[key] = {
      type: i % 3 === 0 ? 'string' : 'number',
      unit,
      description: `Deterministic schema field #${i + 1} for ${dom} verification shard ${rng.int(10, 99)} ensuring unique session cache prefix isolation.`,
      constraints: {
        immutable: i % 2 === 0,
        retentionDays: 30 + (i % 90),
        checksumTag: `PRISM-${rng.int(10000, 99999)}`,
      },
    };
  }

  return JSON.stringify(
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: `PrismAuditCacheFixture-${seed}`,
      type: 'object',
      properties,
    },
    null,
    2,
  );
}

export const cacheEnduranceCheck: ForensicCheck = {
  slug: 'cache-endurance',
  title: '多轮缓存粘性与号池抖动',
  category: 'cache',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const rounds = clamp(ctx.cacheRounds ?? 5, 4, 8);
    const schemaPrefix = buildCacheableSchemaDoc(ctx.seed);
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;

    const hitRatios: number[] = [];
    const roundLogs: Array<{ round: number; input: number; cacheRead: number; cacheWrite: number; hitPct: number }> = [];

    ctx.onProgress?.(`发送 ~3.0K token 随机 Schema 前缀连续 ${rounds} 轮核验缓存粘性`);
    for (let r = 1; r <= rounds; r++) {
      const res = await ctx.driver.invoke({
        tag: `cache:round:${r}`,
        system: `Reference Schema Document (do not repeat):\n${schemaPrefix}`,
        systemCacheControl: true, // Explicit Anthropic cache_control: { type: 'ephemeral' }
        turns: [{ role: 'user', text: `Round ${r}: Reply with strictly "ACK-${r}".` }],
        maxTokens: 16,
        temperature: 0,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });
      tokensUsed += res.usage.totalTokens;
      const inp = res.usage.inputTokens;
      const read = res.usage.cacheReadTokens;
      const write = res.usage.cacheWriteTokens;
      const hitPct = inp > 0 ? Math.round((read / inp) * 100) : 0;
      roundLogs.push({ round: r, input: inp, cacheRead: read, cacheWrite: write, hitPct });
      if (r >= 2) hitRatios.push(hitPct);
    }

    const warmHits = hitRatios.filter((p) => p >= 50).length;
    const warmDrops = hitRatios.filter((p) => p === 0).length;
    const avgWarmHit = hitRatios.length > 0 ? Math.round(hitRatios.reduce((a, b) => a + b, 0) / hitRatios.length) : 0;

    // Detect hidden prompt injection jumps across identical-prefix rounds (e.g. +4376 tok IDE pool leak!)
    const validInputs = roundLogs.map((r) => r.input).filter((n) => n > 0);
    const inputSpread = validInputs.length >= 2 ? Math.max(...validInputs) - Math.min(...validInputs) : 0;
    const hiddenPromptSpike = inputSpread >= 400;

    // Interleaved hits and zero drops = hallmark of multi-account pool rotation
    const poolRotationJitter = warmHits >= 1 && warmDrops >= 1;
    const neverHit = warmHits === 0;

    let score = 95;
    if (poolRotationJitter) score = 38;
    else if (hiddenPromptSpike) score = 34;
    else if (neverHit) score = 52;
    else if (avgWarmHit < 70) score = 74;
    if (hiddenPromptSpike && poolRotationJitter) score = 22;
    score = clamp(score, 0, 100);

    if (hiddenPromptSpike) {
      evidence.push({
        label: '同前缀输入 Token 异常跳变（逆向混池实锤）',
        detail: `完全相同的静态前缀在不同轮次间 input_tokens 波动达 +${inputSpread} tokens（min=${Math.min(...validInputs)}, max=${Math.max(...validInputs)}），证实后台路由混入附带隐形大系统提示词的异构号池`,
        severity: 'bad',
      });
    }

    for (const rl of roundLogs) {
      evidence.push({
        label: `第 ${rl.round} 轮${rl.round === 1 ? '（冷写）' : '（暖读）'}`,
        detail: `input=${rl.input} · cache_read=${rl.cacheRead} (${rl.hitPct}%) · cache_write=${rl.cacheWrite}`,
        severity: rl.round === 1 ? 'info' : rl.hitPct >= 60 ? 'ok' : rl.hitPct === 0 ? 'bad' : 'warn',
      });
    }

    const outcome = poolRotationJitter || hiddenPromptSpike ? 'fail' : score >= 82 ? 'pass' : 'warn';
    const summary = hiddenPromptSpike
      ? `同前缀输入 Token 异常跳变 +${inputSpread} tok 且暖轮缓存命中 ${avgWarmHit}%，实锤混入注入隐形前缀的异构号池`
      : poolRotationJitter
        ? `检测到缓存命中/归零交替抖动（暖轮命中 ${warmHits}/${hitRatios.length}），疑似多账号号池轮询导致上下文缓存失效`
        : neverHit
          ? `连续 ${rounds} 轮均未观测到 cache_read 命中（上游可能未透传缓存字段或不支持 Prompt Cache）`
          : `暖轮平均缓存命中率 ${avgWarmHit}%（${warmHits}/${hitRatios.length} 轮稳定命中），账号会话粘性良好`;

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
        rounds,
        avgWarmHitPct: avgWarmHit,
        warmHits,
        warmDrops,
        poolRotationJitter,
        inputSpread,
        hiddenPromptSpike,
        roundLogs,
      },
    };
  },
};
