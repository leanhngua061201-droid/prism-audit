import type { CheckReport, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng, clamp } from '../core/stats';

interface LedgerBuild {
  text: string;
  targetAccount: string;
  expectedBalance: number;
  reversedTxId: string;
  estimatedTokens: number;
}

function buildMultiHopLedger(targetTokens: number, seed: number): LedgerBuild {
  const rng = new SeededRng(seed ^ (targetTokens * 17));
  const targetAccount = `ACC-${rng.int(4100, 8900)}`;
  const credit1 = rng.int(1200, 4800);
  const credit2 = rng.int(900, 3500);
  const debit1 = rng.int(300, 950);
  const tx1 = `TX-${rng.int(100001, 299999)}`;
  const tx2 = `TX-${rng.int(300001, 499999)}`;
  const tx3 = `TX-${rng.int(500001, 699999)}`;
  const tx4 = `TX-${rng.int(700001, 899999)}`;

  // Each filler audit record is ~112 chars (~30 tokens)
  const totalLines = Math.max(80, Math.round((targetTokens * 3.6) / 112));
  const pos1 = Math.floor(totalLines * 0.12);
  const pos2 = Math.floor(totalLines * 0.38);
  const pos3 = Math.floor(totalLines * 0.67);
  const pos4 = Math.floor(totalLines * 0.91);

  const regions = ['SGP-01', 'FRA-02', 'TYO-04', 'IAD-03', 'ZRH-01'];
  const memos = ['clearing-batch', 'settlement-fee', 'fx-sweep', 'margin-adj', 'wire-inbound'];

  const lines: string[] = [
    `# PRISM AUDIT LEDGER SNAPSHOT (TARGET=${targetAccount})`,
    'Format: TX_ID | ACCOUNT | TYPE | AMOUNT | META',
  ];

  for (let i = 0; i < totalLines; i++) {
    if (i === pos1) {
      lines.push(`${tx1} | ${targetAccount} | CREDIT | +${credit1} | region=ZRH-01 memo=initial-grant`);
    } else if (i === pos2) {
      lines.push(`${tx2} | ${targetAccount} | CREDIT | +${credit2} | region=SGP-01 memo=pending-wire`);
    } else if (i === pos3) {
      lines.push(`${tx3} | ${targetAccount} | REVERSE | -${credit2} | ref=${tx2} memo=compliance-reversal`);
    } else if (i === pos4) {
      lines.push(`${tx4} | ${targetAccount} | DEBIT | -${debit1} | region=TYO-04 memo=settlement-payout`);
    } else {
      const dummyAcc = `ACC-${1000 + (i % 890)}`;
      const dummyTx = `TX-${900000 + i}`;
      const kind = i % 3 === 0 ? 'DEBIT' : 'CREDIT';
      const amt = 50 + ((i * 37) % 1400);
      lines.push(
        `${dummyTx} | ${dummyAcc} | ${kind} | ${kind === 'CREDIT' ? '+' : '-'}${amt} | region=${regions[i % regions.length]} memo=${memos[i % memos.length]} seq=${i}`,
      );
    }
  }

  const body = lines.join('\n');
  return {
    text: body,
    targetAccount,
    expectedBalance: credit1 - debit1,
    reversedTxId: tx2,
    estimatedTokens: Math.round(body.length / 3.7),
  };
}

export const contextRetentionCheck: ForensicCheck = {
  slug: 'context-retention',
  title: '长上下文多点账本聚合',
  category: 'context',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    // Default single 32K tier to prevent runaway billing; user may select 64K/96K/128K explicitly
    const tiers = ctx.contextLengths && ctx.contextLengths.length > 0 ? ctx.contextLengths : [32000];
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;
    let totalScore = 0;
    let truncatedAny = false;
    const tierStats: Array<Record<string, unknown>> = [];

    for (const tier of tiers) {
      ctx.onProgress?.(`构造 ${Math.round(tier / 1000)}K 动态账本（4 点分散埋入入账/冲正/扣减）`);
      const ledger = buildMultiHopLedger(tier, ctx.seed);
      const prompt = [
        ledger.text,
        '',
        `请精确审计上方整份流水中账户 ${ledger.targetAccount} 的全部记录（注意 REVERSE 冲正会撤销对应 ref 单号的入账）：`,
        '1) 计算该账户的最终精确净余额（整数）。',
        '2) 报出被 REVERSE 撤销的原单号（格式 TX-xxxxxx）。',
        '仅输出严格 JSON：{"balance": <整数>, "reversed_tx": "TX-xxxxxx"}',
      ].join('\n');

      const res = await ctx.driver.invoke({
        tag: `context:${tier}`,
        turns: [{ role: 'user', text: prompt }],
        maxTokens: 200,
        temperature: 0,
        timeoutMs: Math.max(ctx.timeoutMs, 90_000),
        signal: ctx.signal,
      });
      tokensUsed += res.usage.totalTokens;

      const tokenRatio =
        res.usage.inputTokens > 0 && ledger.estimatedTokens > 0
          ? Number((res.usage.inputTokens / ledger.estimatedTokens).toFixed(2))
          : null;
      const truncated = tokenRatio !== null && tokenRatio < 0.62;
      if (truncated) truncatedAny = true;

      let parsedBalance: number | null = null;
      let parsedTx = '';
      if (res.ok) {
        const m = res.text.match(/\{[\s\S]*\}/);
        if (m) {
          try {
            const obj = JSON.parse(m[0]) as { balance?: number; reversed_tx?: string };
            if (typeof obj.balance === 'number') parsedBalance = obj.balance;
            if (typeof obj.reversed_tx === 'string') parsedTx = obj.reversed_tx.trim().toUpperCase();
          } catch {
            // fallback regex
          }
        }
        if (parsedBalance === null && res.text.includes(String(ledger.expectedBalance))) {
          parsedBalance = ledger.expectedBalance;
        }
        if (!parsedTx && res.text.toUpperCase().includes(ledger.reversedTxId)) {
          parsedTx = ledger.reversedTxId;
        }
      }

      const balOk = parsedBalance === ledger.expectedBalance;
      const txOk = parsedTx === ledger.reversedTxId;
      let tierScore = (balOk ? 60 : 0) + (txOk ? 40 : 0);
      if (truncated) tierScore = Math.min(tierScore, 25);
      totalScore += tierScore;

      tierStats.push({
        tier,
        expectedBalance: ledger.expectedBalance,
        parsedBalance,
        reversedTxId: ledger.reversedTxId,
        parsedTx,
        inputTokens: res.usage.inputTokens,
        estimatedTokens: ledger.estimatedTokens,
        tokenRatio,
        truncated,
        tierScore,
      });

      evidence.push({
        label: `${Math.round(tier / 1000)}K 多点账本聚合`,
        detail: `余额=${balOk ? '准确' : `错(${parsedBalance}≠${ledger.expectedBalance})`} · 冲正单号=${txOk ? '命中' : `错(${parsedTx || '空'}≠${ledger.reversedTxId})`} · 输入token比=${tokenRatio ?? '未知'}${truncated ? '【疑似静默截断】' : ''}`,
        severity: !truncated && balOk && txOk ? 'ok' : truncated ? 'bad' : 'warn',
      });
    }

    const score = clamp(Math.round(totalScore / tiers.length), 0, 100);
    const outcome = truncatedAny ? 'fail' : score >= 85 ? 'pass' : score >= 55 ? 'warn' : 'fail';
    const summary = truncatedAny
      ? `检测到长上下文静默截断（实报 prompt_tokens 远低于预期）且账本聚合受损`
      : `完成 ${tiers.map((t) => `${Math.round(t / 1000)}K`).join('/')} 多点入账/冲正聚合核验，得分 ${score}/100`;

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
      metrics: { tiers: tierStats, truncatedAny },
    };
  },
};
