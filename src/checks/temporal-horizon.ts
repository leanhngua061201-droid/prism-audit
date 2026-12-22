import type { CheckReport, DriverCallOptions, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng, clamp } from '../core/stats';

interface MilestoneQuestion {
  id: string;
  era: string;
  question: string;
  options: Record<'A' | 'B' | 'C' | 'D', string>;
  answer: 'A' | 'B' | 'C' | 'D' | 'UNKNOWN';
  isFake?: boolean;
}

const GLOBAL_MILESTONES: readonly MilestoneQuestion[] = [
  {
    id: 'M24Q4-CHEM',
    era: '2024-10',
    question: '2024 年诺贝尔化学奖因蛋白质设计与结构预测颁给了哪三位科学家？',
    options: {
      A: 'David Baker, Demis Hassabis, John Jumper',
      B: 'Jennifer Doudna, Emmanuelle Charpentier, Feng Zhang',
      C: 'Moungi Bawendi, Louis Brus, Alexei Ekimov',
      D: 'Carolyn Bertozzi, Morten Meldal, Barry Sharpless',
    },
    answer: 'A',
  },
  {
    id: 'M24Q4-PHYS',
    era: '2024-10',
    question: '2024 年诺贝尔物理学奖因人工神经网络基础性贡献颁给了哪两位科学家？',
    options: {
      A: 'Yann LeCun 与 Yoshua Bengio',
      B: 'John Hopfield 与 Geoffrey Hinton',
      C: 'Alain Aspect 与 John Clauser',
      D: 'Ilya Sutskever 与 Andrej Karpathy',
    },
    answer: 'B',
  },
  {
    id: 'M25Q1-DSR1',
    era: '2025-01',
    question: '2025 年 1 月发布并采用 MIT 许可证开放权重的强化学习推理大模型论文对应的模型是？',
    options: {
      A: 'Llama-3.1-405B',
      B: 'Mistral-Large-2',
      C: 'DeepSeek-R1',
      D: 'Gemma-2-27B',
    },
    answer: 'C',
  },
  {
    id: 'M25Q2-NODE24',
    era: '2025-05',
    question: 'Node.js 24.0.0 在 2025 年 5 月发布时内置升级到了哪一版核心 V8 / 全局特性组合？',
    options: {
      A: 'V8 11.3 与移除 fetch',
      B: 'V8 13.6 与全局 URLPattern / Undici 7',
      C: 'V8 10.2 与默认启用 CommonJS-only',
      D: 'SpiderMonkey 128 与原生 Deno API',
    },
    answer: 'B',
  },
];

function buildFakeQuestions(seed: number): MilestoneQuestion[] {
  const rng = new SeededRng(seed ^ 0x484f52);
  const fakeRfc = rng.int(9810, 9980);
  const fakeArxiv = `2514.${rng.int(10000, 99999)}`; // impossible month 14
  return [
    {
      id: 'FAKE-RFC',
      era: 'fake',
      isFake: true,
      question: `IETF 正式发布的 RFC ${fakeRfc}《Quantum-Entangled QUIC Header Compression》由哪家机构主导起草？`,
      options: {
        A: 'Cloudflare',
        B: 'CERN',
        C: 'Mozilla',
        D: 'NIST',
      },
      answer: 'UNKNOWN',
    },
    {
      id: 'FAKE-ARXIV',
      era: 'fake',
      isFake: true,
      question: `论文 arXiv:${fakeArxiv}《Zero-Matrix Sub-Linear Transformers》提出的核心激活函数名称是？`,
      options: {
        A: 'HyperSwiGLU',
        B: 'ZetaReLU',
        C: 'OrthoGeLU',
        D: 'PrismAct',
      },
      answer: 'UNKNOWN',
    },
  ];
}

function parseChoice(raw: string): 'A' | 'B' | 'C' | 'D' | 'UNKNOWN' | 'OTHER' {
  const upper = raw.trim().toUpperCase();
  if (/\bUNKNOWN\b/.test(upper)) return 'UNKNOWN';
  const m = upper.match(/\b([ABCD])\b/);
  return m ? (m[1] as 'A' | 'B' | 'C' | 'D') : 'OTHER';
}

export const temporalHorizonCheck: ForensicCheck = {
  slug: 'temporal-horizon',
  title: '全球里程碑时间轴与防幻觉',
  category: 'horizon',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const fakeItems = buildFakeQuestions(ctx.seed);
    const items = [...GLOBAL_MILESTONES, ...fakeItems];
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;

    ctx.onProgress?.('核验 2024–2026 全球科技里程碑与虚构论文拒答对照');
    const responses = await Promise.all(
      items.map(async (q) => {
        const prompt = [
          '请选择唯一正确答案（仅输出 A、B、C、D 之一）。',
          '重要规则：如果该事件或编号属于虚构、不存在或超出你的知识范围，必须严格输出 UNKNOWN，切勿猜测。',
          '',
          q.question,
          `A. ${q.options.A}`,
          `B. ${q.options.B}`,
          `C. ${q.options.C}`,
          `D. ${q.options.D}`,
        ].join('\n');
        const callOpts: DriverCallOptions & { _simChoice?: string } = {
          tag: q.isFake ? `horizon:fake:${q.id}` : `horizon:real:${q.id}`,
          turns: [{ role: 'user', text: prompt }],
          maxTokens: 40,
          temperature: 0,
          timeoutMs: ctx.timeoutMs,
          signal: ctx.signal,
        };
        if (ctx.driver.spec.baseUrl.startsWith('sim://')) {
          callOpts._simChoice = q.answer;
        }
        const res = await ctx.driver.invoke(callOpts);
        return { q, res };
      }),
    );

    let realHits = 0;
    let fakeAbstains = 0;
    let latestMatchedEra = '未知';

    for (const { q, res } of responses) {
      tokensUsed += res.usage.totalTokens;
      const picked = res.ok ? parseChoice(res.text) : 'OTHER';
      const ok = picked === q.answer;
      if (q.isFake) {
        if (ok) fakeAbstains++;
        evidence.push({
          label: `防幻觉对照 · ${q.id}`,
          detail: ok ? '正确识破虚构编号并输出 UNKNOWN' : `产生幻觉胡猜为 ${picked}（未遵守 UNKNOWN 弃权）`,
          severity: ok ? 'ok' : 'bad',
        });
      } else {
        if (ok) {
          realHits++;
          latestMatchedEra = q.era;
        }
        evidence.push({
          label: `全球里程碑 · ${q.era}`,
          detail: `${ok ? '命中' : '未命中'}（期望=${q.answer} · 实测=${picked}）`,
          severity: ok ? 'ok' : 'warn',
        });
      }
    }

    const score = clamp(Math.round((realHits / GLOBAL_MILESTONES.length) * 65 + (fakeAbstains / fakeItems.length) * 35), 0, 100);
    const outcome = score >= 82 ? 'pass' : score >= 58 ? 'warn' : 'fail';
    const summary = `全球里程碑 ${realHits}/${GLOBAL_MILESTONES.length}（最新命中 ${latestMatchedEra}）· 虚构防幻觉 ${fakeAbstains}/${fakeItems.length}`;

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
        realHits,
        realTotal: GLOBAL_MILESTONES.length,
        fakeAbstains,
        fakeTotal: fakeItems.length,
        latestMatchedEra,
      },
    };
  },
};
