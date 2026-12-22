import type { CheckReport, CheckSlug, RadarAxes, TrustGrade, VerdictBundle } from '../types';
import { clamp } from './stats';

const TRUST_WEIGHTS: Partial<Record<CheckSlug, number>> = {
  'crypto-handshake': 0.24,
  'optical-captcha': 0.16,
  'codec-ratio': 0.22,
  'logic-forge': 0.16,
  'audit-review': 0.10,
  'temporal-horizon': 0.06,
  'cohort-telemetry': 0.06,
};

const USABILITY_WEIGHTS: Partial<Record<CheckSlug, number>> = {
  'logic-forge': 0.24,
  'audit-review': 0.20,
  'effort-ladder': 0.22,
  'context-retention': 0.16,
  'cohort-telemetry': 0.10,
  'cache-endurance': 0.08,
};

function weightedAverage(checks: CheckReport[], weights: Partial<Record<CheckSlug, number>>): number {
  let num = 0;
  let den = 0;
  for (const c of checks) {
    if (c.outcome === 'skip') continue;
    const w = weights[c.slug];
    if (!w) continue;
    num += c.score * w;
    den += w;
  }
  if (den <= 0) return 50;
  return Math.round(clamp(num / den, 0, 100));
}

function axisScore(checks: CheckReport[], slugs: CheckSlug[], fallback = 75): number {
  const active = checks.filter((c) => slugs.includes(c.slug) && c.outcome !== 'skip');
  if (active.length === 0) return fallback;
  const avg = active.reduce((acc, c) => acc + c.score, 0) / active.length;
  return Math.round(clamp(avg, 0, 100));
}

export function synthesizeVerdict(checks: CheckReport[], declaredModel: string): VerdictBundle {
  const hardVetoes = checks
    .filter((c) => c.outcome === 'veto')
    .map((c) => ({
      slug: c.slug,
      title: c.title,
      reason: c.vetoReason || c.summary,
    }));

  const rawTrust = weightedAverage(checks, TRUST_WEIGHTS);
  const usabilityScore = weightedAverage(checks, USABILITY_WEIGHTS);

  let trustGrade: TrustGrade;
  let trustScore = rawTrust;

  if (hardVetoes.length > 0) {
    trustGrade = 'F';
    trustScore = Math.min(rawTrust, 28);
  } else {
    const trustFailCount = checks.filter((c) => c.outcome === 'fail' && Boolean(TRUST_WEIGHTS[c.slug])).length;
    if (rawTrust >= 90 && trustFailCount === 0) trustGrade = 'S';
    else if (rawTrust >= 78 && trustFailCount === 0) trustGrade = 'A';
    else if (rawTrust >= 64) trustGrade = 'B';
    else if (rawTrust >= 45) trustGrade = 'C';
    else trustGrade = 'F';
  }

  let usabilityLabel = '满血可用';
  if (usabilityScore >= 85) usabilityLabel = '满血高可靠';
  else if (usabilityScore >= 70) usabilityLabel = '常规可用（偶有折损）';
  else if (usabilityScore >= 52) usabilityLabel = '明显降智 / 限流折损';
  else usabilityLabel = '严重缩水（不建议生产）';

  const advisories: string[] = [];
  for (const c of checks) {
    if (c.outcome === 'veto') {
      advisories.push(`【硬伪造否决】${c.title}：${c.vetoReason || c.summary}`);
    } else if (c.outcome === 'fail') {
      advisories.push(`【高危异常】${c.title}：${c.summary}`);
    } else if (c.outcome === 'warn') {
      advisories.push(`【提醒】${c.title}：${c.summary}`);
    }
  }

  const codecCheck = checks.find((c) => c.slug === 'codec-ratio');
  const inferredOrigin =
    typeof codecCheck?.metrics?.inferredFamily === 'string'
      ? codecCheck.metrics.inferredFamily
      : '待标定';

  const radar: RadarAxes = {
    protocol: axisScore(checks, ['crypto-handshake', 'optical-captcha']),
    tokenizer: axisScore(checks, ['codec-ratio']),
    reasoning: axisScore(checks, ['logic-forge', 'audit-review']),
    effort: axisScore(checks, ['effort-ladder', 'temporal-horizon']),
    context: axisScore(checks, ['context-retention']),
    telemetry: axisScore(checks, ['cohort-telemetry', 'cache-endurance']),
  };

  let headline: string;
  if (hardVetoes.length > 0) {
    headline = `触发 ${hardVetoes.length} 项硬伪造一票否决（${hardVetoes[0].title}），判定非正版满血 ${declaredModel}`;
  } else if (trustGrade === 'S' && usabilityScore >= 85) {
    headline = `真伪核验 ${trustGrade} 级 · 干活适配度 ${usabilityScore} 分，符合满血 ${declaredModel} 物理特征`;
  } else if ((trustGrade === 'S' || trustGrade === 'A') && usabilityScore < 70) {
    headline = `壳身验真 ${trustGrade} 级，但干活适配度仅 ${usabilityScore} 分——疑似思考档被锁死、截断或号池抖动`;
  } else if (trustGrade === 'A' || trustGrade === 'B') {
    headline = `验真评级 ${trustGrade} 级（${trustScore} 分），建议结合右侧雷达薄弱项复核`;
  } else {
    headline = `验真评级 ${trustGrade} 级（${trustScore} 分），多项核心物理特征偏离 ${declaredModel}`;
  }

  return {
    trustGrade,
    trustScore,
    usabilityScore,
    usabilityLabel,
    hardVetoes,
    advisories,
    radar,
    inferredOrigin,
    headline,
  };
}
