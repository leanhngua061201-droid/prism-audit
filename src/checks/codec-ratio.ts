import type { CheckReport, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { inferDeclaredFamily } from '../drivers/base';
import { clamp } from '../core/stats';

// 100% newly authored orthogonal calibration corpora for 1x vs 2x slope measurement
const ZH_UNIT =
  '深海热液喷口周围聚集着不依赖光合作用的化能自养群落。高压低温环境下的管虫与盲虾通过共生细菌氧化硫化氢获取能量，这种生态机制为研究木卫二冰下海洋提供了重要地球样本。';

const EN_UNIT =
  'Distributed consensus protocols tolerate asymmetric network partitions by decoupling leader election from log replication. Quorum intersections guarantee safety across view changes whenever fewer than half of the voting replicas fail simultaneously.';

const CODE_UNIT =
  '{"service":"prism-ledger","epoch":1734829200,"shards":[{"id":"sh-01","lag_ms":4.2,"flags":["🔐","⚡"],"crc":"9a7f4c21"},{"id":"sh-02","lag_ms":6.8,"flags":["🧭","🧪"],"crc":"3e1b8d09"}]}';

interface FamilyEnvelope {
  label: string;
  zhMin: number;
  zhMax: number;
  codeMin: number;
  codeMax: number;
}

const FAMILY_ENVELOPES: Record<string, FamilyEnvelope> = {
  anthropic: { label: 'Claude 系列词表', zhMin: 1.20, zhMax: 1.88, codeMin: 0.34, codeMax: 0.56 },
  openai: { label: 'OpenAI o200k / cl100k 词表', zhMin: 0.86, zhMax: 1.38, codeMin: 0.27, codeMax: 0.45 },
  gemini: { label: 'Gemini SentencePiece 词表', zhMin: 0.76, zhMax: 1.24, codeMin: 0.28, codeMax: 0.48 },
  deepseek: { label: '国产中文高压缩词表 (DeepSeek/Qwen/GLM)', zhMin: 0.48, zhMax: 0.84, codeMin: 0.24, codeMax: 0.42 },
  qwen: { label: '国产中文高压缩词表 (Qwen)', zhMin: 0.48, zhMax: 0.84, codeMin: 0.24, codeMax: 0.42 },
  glm: { label: '国产中文高压缩词表 (GLM)', zhMin: 0.48, zhMax: 0.84, codeMin: 0.24, codeMax: 0.42 },
  kimi: { label: '国产中文高压缩词表 (Kimi)', zhMin: 0.48, zhMax: 0.84, codeMin: 0.24, codeMax: 0.42 },
};

function classifyBySlope(zhBpc: number, codeBpc: number): string {
  if (zhBpc <= 0.82) return '国产中文高压缩词表 (DeepSeek / Qwen / GLM 区间)';
  if (zhBpc >= 1.28) return 'Anthropic Claude 词表区间';
  if (zhBpc >= 0.96 && codeBpc <= 0.39) return 'OpenAI o200k 词表区间';
  return 'Gemini / OpenAI 交叉区间';
}

export const codecRatioCheck: ForensicCheck = {
  slug: 'codec-ratio',
  title: '斜率法二维词表压缩坐标',
  category: 'tokenizer',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;

    const measureSlope = async (
      kind: string,
      unit: string,
    ): Promise<{ slope: number | null; intercept: number | null; t1: number; t2: number; spikeJump: number }> => {
      let spikeJump = 0;
      let best: { slope: number | null; intercept: number | null; t1: number; t2: number } = {
        slope: null,
        intercept: null,
        t1: 0,
        t2: 0,
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const r1 = await ctx.driver.invoke({
          tag: `codec:${kind}-1x`,
          turns: [{ role: 'user', text: `Reply OK only.\n${unit}` }],
          maxTokens: 16,
          temperature: 0,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.signal,
        });
        const r2 = await ctx.driver.invoke({
          tag: `codec:${kind}-2x`,
          turns: [{ role: 'user', text: `Reply OK only.\n${unit}\n${unit}` }],
          maxTokens: 16,
          temperature: 0,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.signal,
        });
        tokensUsed += r1.usage.totalTokens + r2.usage.totalTokens;
        const t1 = r1.usage.inputTokens;
        const t2 = r2.usage.inputTokens;
        if (r1.ok && r2.ok && t1 > 0 && t2 > 0 && t2 <= t1) {
          // Massive downward drop on 2x prompt = intermittent hidden system-prompt injection pool!
          spikeJump = Math.max(spikeJump, t1 - t2);
          best = { slope: null, intercept: null, t1, t2 };
          continue;
        }
        if (r1.ok && r2.ok && t1 > 0 && t2 > t1) {
          const deltaTokens = t2 - t1;
          const intercept = Math.round(2 * t1 - t2);
          // If 2x suddenly jumped by >1500 tokens on a ~200-char unit, that's also an intermittent hidden prompt spike
          if (deltaTokens > unit.length * 4 + 400) {
            spikeJump = Math.max(spikeJump, deltaTokens);
            best = { slope: null, intercept, t1, t2 };
            continue;
          }
          const slope = Number((deltaTokens / (unit.length + 1)).toFixed(3));
          return { slope, intercept, t1, t2, spikeJump };
        }
        best = { slope: null, intercept: null, t1, t2 };
      }
      return { ...best, spikeJump };
    };

    ctx.onProgress?.('采样 1× / 2× 中文、英文与 JSON+Emoji 增量 Token 斜率');
    const zh = await measureSlope('zh', ZH_UNIT);
    const en = await measureSlope('en', EN_UNIT);
    const code = await measureSlope('code', CODE_UNIT);
    const maxSpikeJump = Math.max(zh.spikeJump, en.spikeJump, code.spikeJump);
    const hasIntermittentPromptSpike = maxSpikeJump >= 400;

    if (hasIntermittentPromptSpike) {
      evidence.push({
        label: '捕获间歇性隐藏前缀注入（逆向号池特征）',
        detail: `同组 1×/2× 语料出现 ≈ +${maxSpikeJump} tokens 异常跳变（常见于混入逆向 IDE 客户端号池，随机附带超大隐形 System Prompt）`,
        severity: 'bad',
      });
    }

    if (zh.slope === null || code.slope === null) {
      evidence.push({
        label: '词表计费字段异常',
        detail: `未获得稳定递增的 prompt_tokens (zh: ${zh.t1}→${zh.t2}, code: ${code.t1}→${code.t2})`,
        severity: hasIntermittentPromptSpike ? 'bad' : 'warn',
      });
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: hasIntermittentPromptSpike ? 'fail' : 'warn',
        score: hasIntermittentPromptSpike ? 35 : 55,
        durationMs: Math.round(performance.now() - started),
        tokensUsed,
        summary: hasIntermittentPromptSpike
          ? `检测到间歇性 +${maxSpikeJump} tokens 隐形系统提示词注入，高度疑似逆向混池`
          : '上游未返回可靠 prompt_tokens 增量，无法完成二维词表定位',
        evidence,
        metrics: {
          zhBpc: zh.slope,
          enBpc: en.slope,
          codeBpc: code.slope,
          intermittentPromptSpike: maxSpikeJump,
          inferredFamily: hasIntermittentPromptSpike ? '异常混池注入' : 'usage缺失',
        },
      };
    }

    const declaredFamily = inferDeclaredFamily(ctx.driver.spec.model);
    const envelope = FAMILY_ENVELOPES[declaredFamily];
    const inferredFamily = classifyBySlope(zh.slope, code.slope);
    const intercepts = [zh.intercept, en.intercept, code.intercept].filter((v): v is number => v !== null);
    const avgIntercept = intercepts.length > 0 ? Math.round(intercepts.reduce((a, b) => a + b, 0) / intercepts.length) : 0;

    evidence.push({
      label: '增量斜率三维坐标',
      detail: `中文=${zh.slope} tok/字 · 代码JSON=${code.slope} tok/字 · 英文=${en.slope ?? '-'} tok/字`,
      severity: 'info',
      payload: { zh, en, code },
    });
    evidence.push({
      label: '反推固定模板截距',
      detail: `估算固定前缀开销 ≈ ${avgIntercept} tokens${avgIntercept > 260 ? '（疑似存在隐形系统提示词注入）' : '（正常模板范围）'}`,
      severity: avgIntercept > 260 ? 'warn' : 'ok',
    });

    let score = 96;
    let vetoReason: string | undefined;

    if (envelope) {
      const zhIn = zh.slope >= envelope.zhMin && zh.slope <= envelope.zhMax;
      const codeIn = code.slope >= envelope.codeMin && code.slope <= envelope.codeMax;

      // Hard cross-vendor swap detection: overseas Claude/OpenAI showing domestic CN BPE compression
      if (declaredFamily === 'anthropic' && zh.slope <= 0.84) {
        vetoReason = `声明 Claude 模型但中文斜率仅 ${zh.slope} tok/字（正版 Claude 应在 1.20–1.88），高度吻合国产中文词表换核`;
      } else if (declaredFamily === 'openai' && zh.slope <= 0.76) {
        vetoReason = `声明 OpenAI 模型但中文斜率仅 ${zh.slope} tok/字（正版 o200k 应在 0.86–1.38），高度吻合国产词表换核`;
      } else if (!zhIn) {
        score -= 34;
        evidence.push({
          label: '中文压缩率偏离目标家族',
          detail: `实测 ${zh.slope} 超出 ${envelope.label} 理论区间 [${envelope.zhMin}, ${envelope.zhMax}]`,
          severity: 'bad',
        });
      } else {
        evidence.push({
          label: '家族词表包络匹配',
          detail: `实测中文斜率 ${zh.slope} 落在 ${envelope.label} [${envelope.zhMin}, ${envelope.zhMax}] 区间内`,
          severity: 'ok',
        });
      }

      if (!codeIn && !vetoReason) {
        score -= 14;
        evidence.push({
          label: '代码压缩率轻度偏离',
          detail: `实测 ${code.slope} 超出参考区间 [${envelope.codeMin}, ${envelope.codeMax}]`,
          severity: 'warn',
        });
      }
    }

    if (avgIntercept > 260) {
      score -= 12;
    }
    if (hasIntermittentPromptSpike) {
      score -= 24;
    }

    if (vetoReason) {
      evidence.push({ label: '跨厂词表换核（硬否决）', detail: vetoReason, severity: 'bad' });
    }

    score = vetoReason ? 0 : clamp(score, 0, 100);
    const outcome = vetoReason ? 'veto' : score >= 82 ? 'pass' : score >= 60 ? 'warn' : 'fail';
    const summary = vetoReason
      ? vetoReason
      : `zh=${zh.slope} / code=${code.slope} tok/字 · 推断归属：${inferredFamily} · 截距≈${avgIntercept} tok`;

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary,
      vetoReason,
      evidence,
      metrics: {
        zhBpc: zh.slope,
        enBpc: en.slope,
        codeBpc: code.slope,
        hiddenIntercept: avgIntercept,
        inferredFamily,
      },
    };
  },
};
