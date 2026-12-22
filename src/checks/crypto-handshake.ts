import type { CheckReport, EvidenceRecord, SignatureArtifact, ToolDecl } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { SeededRng, clamp } from '../core/stats';
import { inferDeclaredFamily } from '../drivers/base';

function mutateSignatureToken(sig: string): string {
  if (sig.length < 8) return `${sig}_TAMPERED`;
  const mid = Math.floor(sig.length / 2);
  const chars = sig.split('');
  for (let i = 0; i < 4 && mid + i < chars.length; i++) {
    const ch = chars[mid + i];
    chars[mid + i] = ch === 'Z' ? 'A' : ch === 'a' ? 'b' : 'Z';
  }
  return chars.join('');
}

function buildTamperedBlock(sig: SignatureArtifact): unknown {
  const tamperedVal = mutateSignatureToken(sig.rawValue);
  if (sig.rawBlock && typeof sig.rawBlock === 'object') {
    const cloned = JSON.parse(JSON.stringify(sig.rawBlock)) as Record<string, unknown>;
    if (sig.kind === 'anthropic-signature') cloned.signature = tamperedVal;
    else if (sig.kind === 'openai-encrypted') cloned.encrypted_content = tamperedVal;
    else if (sig.kind === 'gemini-thought-sig') cloned.thoughtSignature = tamperedVal;
    return cloned;
  }
  if (sig.kind === 'anthropic-signature') {
    return { type: 'thinking', thinking: 'Verification round', signature: tamperedVal };
  }
  if (sig.kind === 'openai-encrypted') {
    return { type: 'reasoning', encrypted_content: tamperedVal };
  }
  return { thought: true, text: 'Verification round', thoughtSignature: tamperedVal };
}

function buildMiniDagPrompt(seed: number): { prompt: string; expected: number } {
  const rng = new SeededRng(seed ^ 0x1357);
  const ab = rng.int(2, 6);
  const ac = rng.int(3, 8);
  const bd = rng.int(2, 7);
  const cd = rng.int(1, 5);
  const df = rng.int(3, 8);
  const cf = rng.int(7, 14);
  const expected = Math.min(ab + bd + df, ac + cd + df, ac + cf);
  const prompt = [
    'Compute the shortest directed path weight from node A to node F:',
    `A -> B (weight = ${ab})`,
    `A -> C (weight = ${ac})`,
    `B -> D (weight = ${bd})`,
    `C -> D (weight = ${cd})`,
    `D -> F (weight = ${df})`,
    `C -> F (weight = ${cf})`,
    'Reply concisely with FINAL_PATH=<integer>.',
  ].join('\n');
  return { prompt, expected };
}

const DUAL_TOOLS: ToolDecl[] = [
  {
    name: 'convert_currency',
    description: 'Convert monetary amount from one ISO currency code to another.',
    parameters: {
      type: 'object',
      properties: {
        amount: { type: 'number' },
        from: { type: 'string' },
        to: { type: 'string' },
      },
      required: ['amount', 'from', 'to'],
    },
  },
  {
    name: 'lookup_timezone',
    description: 'Look up the current IANA timezone offset for a given city name.',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string' },
      },
      required: ['city'],
    },
  },
];

export const cryptoHandshakeCheck: ForensicCheck = {
  slug: 'crypto-handshake',
  title: '原生验签与并发工具取证',
  category: 'protocol',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const evidence: EvidenceRecord[] = [];
    let tokensUsed = 0;
    let score = 100;
    let vetoReason: string | undefined;

    const declaredFamily = inferDeclaredFamily(ctx.driver.spec.model);
    const dag = buildMiniDagPrompt(ctx.seed);

    // 1. Native thinking + cryptographic signature extraction
    ctx.onProgress?.('触发原生思考块并采集签名与响应头');
    const r1 = await ctx.driver.invoke({
      tag: 'handshake:thinking',
      turns: [{ role: 'user', text: dag.prompt }],
      maxTokens: 2048,
      thinking: { enabled: true, effort: 'medium', budgetTokens: 1200, includeEncrypted: true },
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });
    tokensUsed += r1.usage.totalTokens;

    if (!r1.ok) {
      evidence.push({
        label: '首轮连通性失败',
        detail: `HTTP ${r1.httpStatus}: ${r1.errorMessage || '未知错误'}`,
        severity: 'bad',
      });
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: 'fail',
        score: 0,
        durationMs: Math.round(performance.now() - started),
        tokensUsed,
        summary: `首轮请求失败 (HTTP ${r1.httpStatus}): ${r1.errorMessage || '无法连通上游'}`,
        evidence,
        metrics: { httpStatus: r1.httpStatus, headers: r1.headers },
      };
    }

    // Check resolved model exposure mismatch
    if (r1.resolvedModel) {
      const resolvedFam = inferDeclaredFamily(r1.resolvedModel);
      if (
        (declaredFamily === 'anthropic' || declaredFamily === 'openai' || declaredFamily === 'gemini') &&
        (resolvedFam === 'deepseek' || resolvedFam === 'qwen' || resolvedFam === 'glm' || resolvedFam === 'kimi')
      ) {
        vetoReason = `声明模型为 ${ctx.driver.spec.model}，但上游响应字段暴露底层为 ${r1.resolvedModel}`;
        evidence.push({ label: '响应模型字段穿帮', detail: vetoReason, severity: 'bad' });
      } else {
        evidence.push({
          label: '响应模型声明',
          detail: `resolved_model=${r1.resolvedModel}`,
          severity: 'info',
        });
      }
    }

    // Header forensics
    const hdrKeys = Object.keys(r1.headers);
    const proxyHints = hdrKeys.filter((k) => /oneapi|proxy|via/i.test(k));
    evidence.push({
      label: 'HTTP 响应头指纹',
      detail: hdrKeys.length > 0 ? hdrKeys.map((k) => `${k}: ${r1.headers[k]}`).join(' | ') : '未捕获特征响应头',
      severity: proxyHints.length > 0 ? 'warn' : 'info',
      payload: r1.headers,
    });

    // 2. Signature tamper roundtrip (ONLY veto if signature existed AND tampered block got HTTP 200!)
    let sigStatus: 'verified' | 'tamper-accepted' | 'not-present' = 'not-present';
    if (r1.signature) {
      ctx.onProgress?.('回传篡改字节的签名块验证服务端真伪校验');
      const tamperedBlock = buildTamperedBlock(r1.signature);
      const rTamper = await ctx.driver.invoke({
        tag: 'handshake:sig-tamper',
        turns: [
          { role: 'user', text: dag.prompt },
          { role: 'assistant', text: r1.text || `FINAL_PATH=${dag.expected}`, rawBlocks: [tamperedBlock] },
          { role: 'user', text: 'Confirm FINAL_PATH value in one word.' },
        ],
        maxTokens: 256,
        thinking: { enabled: true, effort: 'low', budgetTokens: 1024, includeEncrypted: true },
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      });
      tokensUsed += rTamper.usage.totalTokens;

      if (rTamper.ok && rTamper.httpStatus >= 200 && rTamper.httpStatus < 300) {
        sigStatus = 'tamper-accepted';
        vetoReason = `二轮回传被篡改的 ${r1.signature.kind} 思考签名后上游仍返回 HTTP 200，证实未执行官方加密验签`;
        evidence.push({ label: '篡改签名验真失败（硬伪造）', detail: vetoReason, severity: 'bad' });
      } else if (rTamper.httpStatus >= 400 && rTamper.httpStatus < 500) {
        sigStatus = 'verified';
        evidence.push({
          label: '加密思考签名真伪通过',
          detail: `篡改 ${r1.signature.kind} 后被上游以 HTTP ${rTamper.httpStatus} 严格拒收`,
          severity: 'ok',
        });
      } else {
        score -= 10;
        evidence.push({
          label: '验签回传异常状态',
          detail: `HTTP ${rTamper.httpStatus}: ${rTamper.errorMessage || '非预期错误'}`,
          severity: 'warn',
        });
      }
    } else {
      // No signature returned — do NOT false-veto Chat/non-thinking endpoints; mild deduction only on native Anthropic/Responses
      const expectedNativeSig = ctx.driver.dialect === 'anthropic' || ctx.driver.dialect === 'openai-responses';
      if (expectedNativeSig) score -= 12;
      evidence.push({
        label: '加密签名未返回',
        detail: expectedNativeSig
          ? '原生协议未返回加密思考签名块（可能为非思考模型或代理剥离，不触发硬否决）'
          : '当前为标准 Chat 兼容协议，默认无加密思考签名块（豁免）',
        severity: expectedNativeSig ? 'warn' : 'info',
      });
    }

    // 3. Dual parallel tool calling
    ctx.onProgress?.('测试双工具并发函数调用能力');
    const rTools = await ctx.driver.invoke({
      tag: 'handshake:dual-tools',
      turns: [
        {
          role: 'user',
          text: 'Call BOTH tools in parallel right now in a single assistant turn: (1) convert_currency for 250 USD to JPY, and (2) lookup_timezone for Zurich.',
        },
      ],
      tools: DUAL_TOOLS,
      maxTokens: 512,
      temperature: 0,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });
    tokensUsed += rTools.usage.totalTokens;

    const calledNames = new Set(rTools.toolCalls.map((tc) => tc.name));
    const hasCurr = calledNames.has('convert_currency');
    const hasTz = calledNames.has('lookup_timezone');
    if (hasCurr && hasTz) {
      evidence.push({
        label: '双工具并发调用',
        detail: `单轮同时触发 convert_currency + lookup_timezone（共 ${rTools.toolCalls.length} 项）`,
        severity: 'ok',
      });
    } else if (hasCurr || hasTz) {
      score -= 18;
      evidence.push({
        label: '并发工具退化',
        detail: `仅触发单工具：${[...calledNames].join(', ')}（疑似网关不支持并行 tool_calls）`,
        severity: 'warn',
      });
    } else {
      score -= 32;
      evidence.push({
        label: '工具调用失效',
        detail: rTools.ok ? '模型未返回任何结构化 tool_call' : `HTTP ${rTools.httpStatus}: ${rTools.errorMessage}`,
        severity: 'bad',
      });
    }

    // 4. Unicode & Emoji structural fidelity
    const sentinel = `🧭🔬✨—棱镜验真Ω${(ctx.seed % 89) + 10}`;
    const rUni = await ctx.driver.invoke({
      tag: 'handshake:unicode',
      turns: [
        {
          role: 'user',
          text: `Return valid JSON {"exact":"<string>","ok":true} copying the exact UTF-8 sequence after ECHO_EXACT: ${sentinel}`,
        },
      ],
      maxTokens: 160,
      temperature: 0,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    });
    tokensUsed += rUni.usage.totalTokens;
    const unicodeOk = rUni.ok && rUni.text.includes(sentinel);
    if (unicodeOk) {
      evidence.push({ label: 'Unicode / Emoji 保真', detail: '结构化多字节字符零损坏', severity: 'ok' });
    } else {
      score -= 14;
      evidence.push({ label: 'Unicode 保真异常', detail: `未精确复现 ${sentinel}`, severity: 'warn' });
    }

    score = clamp(score, 0, 100);
    const outcome = vetoReason ? 'veto' : score >= 82 ? 'pass' : score >= 58 ? 'warn' : 'fail';
    const summary = vetoReason
      ? vetoReason
      : `验签状态=${sigStatus} · 并发工具=${hasCurr && hasTz ? '双通' : calledNames.size + '/2'} · Unicode=${unicodeOk ? '完好' : '异常'}`;

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score: vetoReason ? 0 : score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary,
      vetoReason,
      evidence,
      metrics: {
        sigStatus,
        dualToolCount: rTools.toolCalls.length,
        unicodeOk,
        headers: r1.headers,
        resolvedModel: r1.resolvedModel ?? null,
      },
    };
  },
};
