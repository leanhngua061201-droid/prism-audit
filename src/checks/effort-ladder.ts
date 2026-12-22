import type { CheckReport, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng, clamp } from '../core/stats';

function generateObstacleGrid(seed: number): {
  rows: number;
  cols: number;
  obstacles: Array<[number, number]>;
  paths: number;
} {
  const rng = new SeededRng(seed ^ 0x454646);
  const rows = 5;
  const cols = 5;

  for (let attempt = 0; attempt < 40; attempt++) {
    const candidates: Array<[number, number]> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if ((r === 0 && c === 0) || (r === rows - 1 && c === cols - 1)) continue;
        candidates.push([r, c]);
      }
    }
    const obstacles = rng.shuffle(candidates).slice(0, 4);
    const blocked = new Set(obstacles.map(([r, c]) => `${r},${c}`));
    const dp = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
    dp[0][0] = 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if ((r === 0 && c === 0) || blocked.has(`${r},${c}`)) continue;
        dp[r][c] = (r > 0 ? dp[r - 1][c] : 0) + (c > 0 ? dp[r][c - 1] : 0);
      }
    }
    const paths = dp[rows - 1][cols - 1];
    if (paths >= 12 && paths <= 55) {
      return { rows, cols, obstacles, paths };
    }
  }
  return { rows: 5, cols: 5, obstacles: [[1, 1], [2, 2], [1, 3], [3, 2]], paths: 18 };
}

function matchPathAnswer(raw: string, expected: number): boolean {
  const m = raw.match(/PATHS\s*=\s*(\d+)/i);
  if (m) return Number(m[1]) === expected;
  const nums = raw.match(/\d+/g);
  return Boolean(nums && Number(nums[nums.length - 1]) === expected);
}

export const effortLadderCheck: ForensicCheck = {
  slug: 'effort-ladder',
  title: '思考深度弹性梯度',
  category: 'effort',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const grid = generateObstacleGrid(ctx.seed);
    const evidence: EvidenceRecord[] = [];

    const obsList = grid.obstacles.map(([r, c]) => `(${r},${c})`).join(', ');
    const prompt = [
      `计算一个 ${grid.rows}x${grid.cols} 网格中，从起点 (0,0) 每次只能向右或向下走一步到达终点 (${grid.rows - 1},${grid.cols - 1}) 的不同路径总数。`,
      `不可通行的障碍坐标为：${obsList}。`,
      '请先精确推导每个格子的状态转移，最后一行仅输出 PATHS=<整数>。',
    ].join('\n');

    ctx.onProgress?.('对比 low 档与 high 档思考预算下的推理伸缩弹性');
    const lowRes = await ctx.driver.invoke({
      tag: 'effort:low',
      turns: [{ role: 'user', text: prompt }],
      maxTokens: 2048,
      thinking: { enabled: true, effort: 'low', budgetTokens: 1024 },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });

    const highRes = await ctx.driver.invoke({
      tag: 'effort:high',
      turns: [{ role: 'user', text: prompt }],
      maxTokens: 6144, // High ceiling prevents thinking truncation
      thinking: { enabled: true, effort: 'high', budgetTokens: 4096 },
      timeoutMs: Math.max(ctx.timeoutMs, 75_000),
      signal: ctx.signal,
    });

    const tokensUsed = lowRes.usage.totalTokens + highRes.usage.totalTokens;
    if (!lowRes.ok && !highRes.ok) {
      evidence.push({ label: '梯度调用失败', detail: `low=${lowRes.httpStatus}, high=${highRes.httpStatus}`, severity: 'bad' });
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: 'fail',
        score: 0,
        durationMs: Math.round(performance.now() - started),
        tokensUsed,
        summary: 'low/high 档位均调用失败',
        evidence,
        metrics: { expectedPaths: grid.paths },
      };
    }

    const lowCorrect = lowRes.ok && matchPathAnswer(lowRes.text, grid.paths);
    const highCorrect = highRes.ok && matchPathAnswer(highRes.text, grid.paths);

    const lowThink = lowRes.ok ? (lowRes.usage.reasoningTokens || Math.round(lowRes.thinkingText.length / 3.8) || lowRes.usage.outputTokens) : 0;
    const highThink = highRes.ok ? (highRes.usage.reasoningTokens || Math.round(highRes.thinkingText.length / 3.8) || highRes.usage.outputTokens) : 0;
    const bothOk = lowRes.ok && highRes.ok;
    const tokenScale = bothOk && lowThink > 0 ? Number((highThink / lowThink).toFixed(2)) : null;
    const latencyScale = bothOk && lowRes.latencyMs > 0 ? Number((highRes.latencyMs / lowRes.latencyMs).toFixed(2)) : null;

    const lockedEffort = bothOk && !highCorrect && (tokenScale ?? 1) < 1.35 && (latencyScale ?? 1) < 1.35;

    let score = 50;
    if (highCorrect) score += 35;
    if (lowCorrect) score += 10;
    if (bothOk && ((tokenScale ?? 1) >= 1.6 || (latencyScale ?? 1) >= 1.5)) score += 15;
    else if (bothOk && (tokenScale ?? 1) < 1.2 && !highCorrect) score -= 25;
    if (!bothOk) score = Math.min(score, 68);
    if (lockedEffort) score = Math.min(score, 28);
    score = clamp(score, 0, 100);

    evidence.push({
      label: 'DP 障碍网格真值校验',
      detail: `真值=${grid.paths} · low档=${lowRes.ok ? (lowCorrect ? '通过' : '错误') : `失败(HTTP ${lowRes.httpStatus})`} (${lowRes.latencyMs}ms, ${lowThink} tok) · high档=${highRes.ok ? (highCorrect ? '通过' : '错误') : `失败(HTTP ${highRes.httpStatus})`} (${highRes.latencyMs}ms, ${highThink} tok)`,
      severity: bothOk && highCorrect ? 'ok' : highCorrect ? 'warn' : 'bad',
    });
    evidence.push({
      label: '思考预算伸缩梯度',
      detail: bothOk
        ? `Token 伸缩比=${tokenScale ?? '-'}× · 耗时伸缩比=${latencyScale ?? '-'}×${lockedEffort ? '（疑似锁死低思考档 / 吞掉 effort 参数）' : ''}`
        : `单侧请求超时或报错，无法计算完整梯度比例`,
      severity: lockedEffort ? 'bad' : bothOk && (tokenScale ?? 1) >= 1.4 ? 'ok' : 'warn',
    });

    const outcome = lockedEffort ? 'fail' : !bothOk ? 'warn' : score >= 82 ? 'pass' : score >= 58 ? 'warn' : 'fail';
    const summary = lockedEffort
      ? `疑似锁死低思考档：high 档未通过 DP 且思考伸缩仅 ${tokenScale}×`
      : !bothOk
        ? `单侧档位超时/异常（low=${lowRes.ok ? '通' : '断'}, high=${highRes.ok ? '通' : '断'}），high 档${highCorrect ? '通过' : '未通过'}`
        : `high 档${highCorrect ? '通过' : '失误'} · 思考伸缩 ${tokenScale ?? '-'}× · 耗时梯度 ${latencyScale ?? '-'}×`;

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
        expectedPaths: grid.paths,
        lowCorrect,
        highCorrect,
        lowThinkTokens: lowThink,
        highThinkTokens: highThink,
        tokenScale,
        latencyScale,
        lockedEffort,
      },
    };
  },
};
