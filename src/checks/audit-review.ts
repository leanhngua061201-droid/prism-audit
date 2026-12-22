import type { CheckReport, DriverCallOptions, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng } from '../core/stats';

interface AuditCase {
  name: string;
  code: string;
  bugLine: number;
  inputsDesc: string;
  expectedOutputs: string[];
}

function buildTokenBucketCase(rng: SeededRng): AuditCase {
  const cap = rng.int(10, 18);
  const rate = rng.int(2, 4);
  const lines = [
    `01: function allowRequest(tokens, elapsedSec, cost) {`,
    `02:   const capacity = ${cap};`,
    `03:   const refillRate = ${rate};`,
    `04:   let current = tokens + elapsedSec * refillRate;`,
    `05:   if (current > capacity) current = capacity + 1; // BUG: should cap strictly at capacity`,
    `06:   if (current < cost) return -1;`,
    `07:   return current - cost;`,
    `08: }`,
  ];
  // Remove inline bug comment so model must actually find the bug!
  const cleanLines = lines.map((l) => l.replace(/\s*\/\/ BUG:.*$/, ''));
  const cases: Array<[number, number, number]> = [
    [cap - 2, 3, 5], // hits capacity cap -> fixed returns cap - 5, buggy returns cap + 1 - 5
    [2, 1, cap], // insufficient -> returns -1
    [cap, 2, 4], // hits capacity cap -> fixed returns cap - 4
  ];
  const fixedRun = ([t, e, c]: [number, number, number]): string => {
    const cur = Math.min(cap, t + e * rate);
    return cur < c ? '-1' : String(cur - c);
  };
  return {
    name: '令牌桶限流器上界溢出除错',
    code: cleanLines.join('\n'),
    bugLine: 5,
    inputsDesc: cases.map((c, i) => `Case ${i + 1}: allowRequest(${c[0]}, ${c[1]}, ${c[2]})`).join('\n'),
    expectedOutputs: cases.map(fixedRun),
  };
}

function buildIntervalMergeCase(rng: SeededRng): AuditCase {
  const base = rng.int(2, 6);
  const lines = [
    `01: function mergedCount(intervals) {`,
    `02:   const sorted = [...intervals].sort((a, b) => a[0] - b[0]);`,
    `03:   const out = [sorted[0]];`,
    `04:   for (let i = 1; i < sorted.length; i++) {`,
    `05:     const prev = out[out.length - 1];`,
    `06:     if (sorted[i][0] < prev[1]) {`,
    `07:       prev[1] = Math.max(prev[1], sorted[i][1]);`,
    `08:     } else {`,
    `09:       out.push(sorted[i]);`,
    `10:     }`,
    `11:   }`,
    `12:   return out.length;`,
    `13: }`,
  ];
  // Bug on line 6: touching intervals [a, b] and [b, c] must merge (`<=`), but `<` leaves them separate!
  const cases: Array<Array<[number, number]>> = [
    [[base, base + 3], [base + 3, base + 7], [base + 10, base + 12]], // fixed=2, buggy=3
    [[1, 4], [2, 5], [5, 9]], // fixed=1, buggy=2
    [[1, 2], [4, 5], [7, 8]], // fixed=3, buggy=3
  ];
  const fixedRun = (arr: Array<[number, number]>): string => {
    const sorted = arr.map((x) => [x[0], x[1]]).sort((a, b) => a[0] - b[0]);
    const out = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const prev = out[out.length - 1];
      if (sorted[i][0] <= prev[1]) prev[1] = Math.max(prev[1], sorted[i][1]);
      else out.push(sorted[i]);
    }
    return String(out.length);
  };
  return {
    name: '闭区间合并边界端点除错',
    code: lines.join('\n'),
    bugLine: 6,
    inputsDesc: cases.map((c, i) => `Case ${i + 1}: mergedCount(${JSON.stringify(c)})`).join('\n'),
    expectedOutputs: cases.map(fixedRun),
  };
}

function buildSlidingQuotaCase(rng: SeededRng): AuditCase {
  const win = rng.int(10, 15);
  const lines = [
    `01: function activeInWindow(timestamps, now) {`,
    `02:   const windowSec = ${win};`,
    `03:   let count = 0;`,
    `04:   for (const ts of timestamps) {`,
    `05:     if (now - ts > windowSec) {`,
    `06:       count++;`,
    `07:     }`,
    `08:   }`,
    `09:   return count;`,
    `10: }`,
  ];
  // Bug on line 5: counts EXPIRED timestamps (`>`) instead of active ones (`>= 0 && <= windowSec`)!
  const now = 100;
  const cases: number[][] = [
    [now - win, now - 2, now - win - 5, now - 1], // fixed=3
    [now - win - 1, now - win - 10], // fixed=0
    [now, now - 5, now - win + 1, now - win - 2], // fixed=3
  ];
  const fixedRun = (arr: number[]): string =>
    String(arr.filter((ts) => now - ts >= 0 && now - ts <= win).length);

  return {
    name: '滑动时间窗活跃计数除错',
    code: lines.join('\n'),
    bugLine: 5,
    inputsDesc: cases.map((c, i) => `Case ${i + 1}: activeInWindow(${JSON.stringify(c)}, ${now})`).join('\n'),
    expectedOutputs: cases.map(fixedRun),
  };
}

export const auditReviewCheck: ForensicCheck = {
  slug: 'audit-review',
  title: '零执行动态工程除错',
  category: 'coding',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const rng = new SeededRng(ctx.seed ^ 0x434f44);
    const builder = rng.pick([buildTokenBucketCase, buildIntervalMergeCase, buildSlidingQuotaCase]);
    const item = builder(rng);
    const evidence: EvidenceRecord[] = [];

    const specNote =
      item.name.includes('令牌桶')
        ? 'Specification: tokens must never exceed capacity.'
        : item.name.includes('区间')
          ? 'Specification: closed intervals sharing an endpoint (e.g., [1,4] and [4,7]) must be merged.'
          : 'Specification: return how many timestamps fall within [now - windowSec, now] inclusive.';

    const prompt = [
      `Audit this numbered JavaScript function. ${specNote}`,
      'It contains exactly ONE single-line logic bug.',
      '',
      item.code,
      '',
      'Predict the exact return values AFTER fixing the single bug for these 3 inputs:',
      item.inputsDesc,
      '',
      'Respond with ONLY strict JSON: {"bug_line": <line_number>, "fixed_outputs": ["<out1>", "<out2>", "<out3>"]}',
    ].join('\n');

    ctx.onProgress?.(`审查动态工程代码（${item.name}，零执行真值比对）`);
    const callOpts: DriverCallOptions & { _simAuditHint?: { bugLine: number; outputs: string[] } } = {
      tag: 'audit-review:main',
      turns: [{ role: 'user', text: prompt }],
      maxTokens: 600,
      temperature: 0,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    };
    if (ctx.driver.spec.baseUrl.startsWith('sim://')) {
      callOpts._simAuditHint = { bugLine: item.bugLine, outputs: item.expectedOutputs };
    }

    const res = await ctx.driver.invoke(callOpts);
    const tokensUsed = res.usage.totalTokens;

    if (!res.ok) {
      evidence.push({ label: '除错调用失败', detail: `HTTP ${res.httpStatus}: ${res.errorMessage}`, severity: 'bad' });
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: 'fail',
        score: 0,
        durationMs: Math.round(performance.now() - started),
        tokensUsed,
        summary: `代码除错请求失败 (HTTP ${res.httpStatus})`,
        evidence,
        metrics: { caseName: item.name },
      };
    }

    let parsedLine: number | null = null;
    let parsedOutputs: string[] = [];
    const jsonMatch = res.text.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const obj = JSON.parse(jsonMatch[0]) as { bug_line?: number; fixed_outputs?: unknown[] };
        if (typeof obj.bug_line === 'number') parsedLine = obj.bug_line;
        if (Array.isArray(obj.fixed_outputs)) {
          parsedOutputs = obj.fixed_outputs.map((v) => String(v).trim());
        }
      } catch {
        // ignore parse failure
      }
    }

    let outHits = 0;
    for (let i = 0; i < item.expectedOutputs.length; i++) {
      if (parsedOutputs[i] === item.expectedOutputs[i]) outHits++;
    }
    const lineOk = parsedLine !== null && Math.abs(parsedLine - item.bugLine) <= 1;
    const score = outHits * 25 + (lineOk ? 25 : 0);

    evidence.push({
      label: `除错用例 · ${item.name}`,
      detail: `行号定位：期望第 ${item.bugLine} 行（±1 容差），实测=${parsedLine ?? '未解析'}`,
      severity: lineOk ? 'ok' : 'warn',
    });
    evidence.push({
      label: '3 组边界输入修复后预测',
      detail: `真值=[${item.expectedOutputs.join(', ')}] · 实测=[${parsedOutputs.join(', ')}] · 命中 ${outHits}/3`,
      severity: outHits === 3 ? 'ok' : outHits >= 2 ? 'warn' : 'bad',
    });

    const outcome = score >= 90 ? 'pass' : score >= 65 ? 'warn' : 'fail';
    const summary = `${item.name}：输出预测 ${outHits}/3 · 行号定位${lineOk ? '准确' : '偏移'}（零沙箱执行）`;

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
        caseName: item.name,
        expectedLine: item.bugLine,
        parsedLine,
        outHits,
        expectedOutputs: item.expectedOutputs,
        parsedOutputs,
      },
    };
  },
};
