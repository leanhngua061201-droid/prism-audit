import type { CheckReport, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import {
  buildCellSpec,
  normalizeSingleTokenAnswer,
  PRESET_CONFIG,
  type CellId,
  type FingerprintPreset,
} from '../fingerprint/battery';
import { loadBundledFingerprintGallery, type CellCountEntry } from '../fingerprint/gallery';
import { analyzeSingleTokenFingerprint } from '../fingerprint/matcher';

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const tokenFingerprintCheck: ForensicCheck = {
  slug: 'token-fingerprint',
  title: '单 Token 行为指纹归因 (One-Token JSD)',
  category: 'fingerprint',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const evidence: EvidenceRecord[] = [];
    const preset: FingerprintPreset = ctx.fpPreset === 'standard' ? 'standard' : 'quick';
    const cfg = PRESET_CONFIG[preset];
    const cellSpecs = cfg.cells.map(buildCellSpec);
    let tokensUsed = 0;

    // Step 1: Pre-flight probe (1 call) to detect whether disableThinking + maxTokens=16 returns non-empty content
    ctx.onProgress?.('执行 1 次单 Token 预检探针（检测推理模型思考关闭兼容性）');
    let disableThinking = true;
    let effectiveMaxTokens = 16;

    const preSpec = cellSpecs[0];
    const pre1 = await ctx.driver.invoke({
      tag: `fp:preflight:${preSpec.id}`,
      system: preSpec.system,
      turns: [{ role: 'user', text: preSpec.prompt }],
      maxTokens: 16,
      temperature: 1.0,
      disableThinking: true,
      timeoutMs: Math.min(ctx.timeoutMs, 25_000),
      signal: ctx.signal,
    });
    tokensUsed += pre1.usage.totalTokens;

    if (!pre1.ok || !normalizeSingleTokenAnswer(pre1.text, preSpec)) {
      // Fallback: reasoning model may require larger maxTokens or reject disableThinking
      disableThinking = false;
      effectiveMaxTokens = 256;
      const pre2 = await ctx.driver.invoke({
        tag: `fp:preflight-fb:${preSpec.id}`,
        system: preSpec.system,
        turns: [{ role: 'user', text: preSpec.prompt }],
        maxTokens: 256,
        temperature: 1.0,
        disableThinking: false,
        timeoutMs: Math.min(ctx.timeoutMs, 35_000),
        signal: ctx.signal,
      });
      tokensUsed += pre2.usage.totalTokens;
      evidence.push({
        label: '推理思考回退适配',
        detail: pre2.ok
          ? '目标端点不支持 16-token 静默关闭思考，已自动回退至 maxTokens=256 提取最终正文单字'
          : `预检均遇异常 (HTTP ${pre2.httpStatus}: ${pre2.errorMessage || 'empty'})`,
        severity: pre2.ok ? 'info' : 'warn',
      });
    } else {
      evidence.push({
        label: '极省单字采样就绪',
        detail: `预检通过（maxTokens=16 · disableThinking=true · 样本="${pre1.text.trim().slice(0, 24)}"）`,
        severity: 'ok',
      });
    }

    // Step 2: Build interleaved task queue so early 429 termination still fills multiple cells evenly
    const queue: Array<{ specIdx: number; rep: number }> = [];
    for (let rep = 0; rep < cfg.repsPerCell; rep++) {
      for (let specIdx = 0; specIdx < cellSpecs.length; specIdx++) {
        queue.push({ specIdx, rep });
      }
    }

    const rawSamplesByCell: Partial<Record<CellId, string[]>> = {};
    const liveCountsByCell: Partial<Record<CellId, Record<string, number>>> = {};
    for (const s of cellSpecs) {
      rawSamplesByCell[s.id] = [];
      liveCountsByCell[s.id] = {};
    }

    let cursor = 0;
    let completed = 0;
    let rateLimitHits = 0;
    let errorCount = 0;
    let earlyStopped = false;
    let activeWorkers = 3; // Conservative RPM-safe default concurrency

    const worker = async (workerId: number): Promise<void> => {
      while (!ctx.signal?.aborted && !earlyStopped) {
        if (workerId >= activeWorkers) {
          await sleepMs(250, ctx.signal);
          continue;
        }
        const myIdx = cursor++;
        if (myIdx >= queue.length) break;
        const job = queue[myIdx];
        const spec = cellSpecs[job.specIdx];

        const res = await ctx.driver.invoke({
          tag: `fp:${spec.id}:${job.rep}`,
          system: spec.system,
          turns: [{ role: 'user', text: spec.prompt }],
          maxTokens: effectiveMaxTokens,
          temperature: 1.0,
          disableThinking,
          timeoutMs: Math.min(ctx.timeoutMs, 30_000),
          signal: ctx.signal,
        });
        tokensUsed += res.usage.totalTokens;
        completed++;

        if (res.httpStatus === 429) {
          rateLimitHits++;
          activeWorkers = 1; // Drop to sequential immediately on 429
          if (rateLimitHits >= 8) {
            earlyStopped = true;
            break;
          }
          await sleepMs(Math.min(4000, 700 * rateLimitHits), ctx.signal);
          continue;
        }

        if (!res.ok) {
          errorCount++;
          if (errorCount >= 18 && completed >= 24) {
            earlyStopped = true;
            break;
          }
          continue;
        }

        const norm = normalizeSingleTokenAnswer(res.text, spec);
        if (norm) {
          rawSamplesByCell[spec.id]!.push(norm);
          const cmap = liveCountsByCell[spec.id]!;
          cmap[norm] = (cmap[norm] ?? 0) + 1;
        }

        if (completed % 12 === 0 || completed === queue.length) {
          ctx.onProgress?.(`单 Token 采样进度 ${completed}/${queue.length}（429 限流=${rateLimitHits}）`);
        }
      }
    };

    await Promise.all([worker(0), worker(1), worker(2)]);

    const liveCells: Partial<Record<CellId, CellCountEntry>> = {};
    for (const s of cellSpecs) {
      const list = rawSamplesByCell[s.id] || [];
      if (list.length > 0) {
        liveCells[s.id] = { n: list.length, counts: liveCountsByCell[s.id] || {} };
      }
    }

    const gallery = loadBundledFingerprintGallery();
    const analysis = analyzeSingleTokenFingerprint({
      declaredModel: ctx.driver.spec.model,
      liveCells,
      rawSamplesByCell,
      gallery: gallery.models,
      seed: ctx.seed,
    });

    if (earlyStopped) {
      evidence.push({
        label: '限流/异常提前收敛',
        detail: `触发 429 限流 ${rateLimitHits} 次 / 错误 ${errorCount} 次，已自动降速并基于当前已采到的 ${analysis.totalValidSamples} 条有效样本完成分析`,
        severity: 'warn',
      });
    }

    if (analysis.splitHalfPoolWarning) {
      evidence.push({
        label: '样本内部高方差（疑似混池）',
        detail: `拆分半样本自一致性 Split-Half JSD=${analysis.selfNoiseJsd} 偏高，提示单次采样窗口内可能存在多模型动态路由混池`,
        severity: 'warn',
      });
    }

    if (analysis.topMatches.length > 0) {
      const topLine = analysis.topMatches
        .slice(0, 3)
        .map((m, i) => `#${i + 1} ${m.model} (JSD=${m.meanJsd}${m.isDeclared ? ' · 声称' : ''})`)
        .join(' ｜ ');
      evidence.push({
        label: '内置官方指纹库 Top-3 最近邻归因',
        detail: `${topLine}（来源：${gallery.sourceLabel}，共 ${gallery.models.length} 款内置参考；前端可叠加本地自定义/166+ Zenodo 库离线重算）`,
        severity: analysis.verdict === 'MISMATCH' ? 'bad' : analysis.verdict === 'MATCH' ? 'ok' : 'info',
      });
    }

    for (const bd of analysis.declaredBreakdowns.slice(0, 6)) {
      const lTxt = bd.liveTop.map((x) => `${x.token}:${x.pct}%`).join(', ');
      const rTxt = bd.refTop.map((x) => `${x.token}:${x.pct}%`).join(', ');
      evidence.push({
        label: `Cell ${bd.cellId} (JSD=${bd.jsd})`,
        detail: `实测(n=${bd.liveN}): [${lTxt}] ｜ 参考(n=${bd.refN}): [${rTxt}]`,
        severity: bd.jsd <= 0.28 ? 'ok' : bd.jsd <= 0.38 ? 'info' : 'warn',
      });
    }

    let outcome: CheckReport['outcome'];
    let score: number;
    if (analysis.verdict === 'MATCH') {
      outcome = 'pass';
      score = Math.round(Math.max(82, Math.min(100, 100 - (analysis.meanJsdToDeclared ?? 0) * 65)));
    } else if (analysis.verdict === 'AMBIGUOUS') {
      outcome = 'warn';
      score = 65;
    } else if (analysis.verdict === 'MISMATCH') {
      // Behavioral fingerprint drift is strong statistical evidence, NOT a hard F-veto on its own
      outcome = 'fail';
      score = 22;
    } else if (analysis.verdict === 'UNCATALOGED') {
      outcome = 'warn';
      score = 75;
    } else {
      outcome = 'warn';
      score = 45;
    }

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary: analysis.headline,
      evidence,
      metrics: {
        preset,
        protocol: 'pamela-v1.0.0',
        effectiveMaxTokens,
        disableThinking,
        requestsSent: completed,
        rateLimitHits,
        earlyStopped,
        gallerySize: gallery.models.length,
        gallerySource: gallery.sourceLabel,
        verdict: analysis.verdict,
        declaredModel: analysis.declaredModel,
        matchedReferenceModel: analysis.matchedReferenceModel,
        meanJsdToDeclared: analysis.meanJsdToDeclared,
        selfNoiseJsd: analysis.selfNoiseJsd,
        splitHalfPoolWarning: analysis.splitHalfPoolWarning,
        validCells: analysis.validCells,
        totalValidSamples: analysis.totalValidSamples,
        topMatches: analysis.topMatches,
        declaredBreakdowns: analysis.declaredBreakdowns,
        liveCells,
      },
    };
  },
};
