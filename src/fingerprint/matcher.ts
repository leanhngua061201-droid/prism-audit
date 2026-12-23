import { jensenShannonDivergence, SeededRng, toDistribution } from '../core/stats';
import type { CellId } from './battery';
import { resolveDeclaredReferenceModel, type CellCountEntry, type ReferenceFingerprint } from './gallery';

export interface CellJsdBreakdown {
  cellId: CellId;
  liveN: number;
  refN: number;
  jsd: number;
  liveTop: Array<{ token: string; pct: number }>;
  refTop: Array<{ token: string; pct: number }>;
}

export interface GalleryNeighborMatch {
  model: string;
  family: string;
  meanJsd: number;
  sharedCells: number;
  isDeclared: boolean;
}

export type FingerprintVerdictCode = 'MATCH' | 'AMBIGUOUS' | 'MISMATCH' | 'UNCATALOGED' | 'INSUFFICIENT';

export interface FingerprintAnalysisResult {
  verdict: FingerprintVerdictCode;
  declaredModel: string;
  matchedReferenceModel: string | null;
  meanJsdToDeclared: number | null;
  selfNoiseJsd: number | null;
  splitHalfPoolWarning: boolean;
  validCells: number;
  totalValidSamples: number;
  topMatches: GalleryNeighborMatch[];
  declaredBreakdowns: CellJsdBreakdown[];
  headline: string;
}

const MIN_VALID_PER_CELL = 10;

function topTokens(counts: Record<string, number>, limit = 4): Array<{ token: string; pct: number }> {
  const dist = toDistribution(counts);
  return Object.entries(dist)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([token, p]) => ({ token, pct: Math.round(p * 100) }));
}

/**
 * Compute finite-sample bootstrap split-half JSD across live raw sample lists.
 * Serves both as a dynamic finite-sample noise floor AND a mixed-pool drift detector.
 */
export function computeSplitHalfNoiseJsd(
  rawSamplesByCell: Partial<Record<CellId, string[]>>,
  seed = 20260704,
  iterations = 12,
): number | null {
  const rng = new SeededRng(seed);
  const cellVals: number[] = [];

  for (const samples of Object.values(rawSamplesByCell)) {
    if (!samples || samples.length < MIN_VALID_PER_CELL) continue;
    let sum = 0;
    for (let it = 0; it < iterations; it++) {
      const shuffled = rng.shuffle(samples);
      const half = Math.floor(shuffled.length / 2);
      const aCounts: Record<string, number> = {};
      const bCounts: Record<string, number> = {};
      for (let i = 0; i < half; i++) aCounts[shuffled[i]] = (aCounts[shuffled[i]] ?? 0) + 1;
      for (let i = half; i < half * 2; i++) bCounts[shuffled[i]] = (bCounts[shuffled[i]] ?? 0) + 1;
      sum += jensenShannonDivergence(toDistribution(aCounts), toDistribution(bCounts));
    }
    cellVals.push(sum / iterations);
  }

  if (cellVals.length === 0) return null;
  return Number((cellVals.reduce((a, b) => a + b, 0) / cellVals.length).toFixed(4));
}

export function compareLiveCellsToReference(
  liveCells: Partial<Record<CellId, CellCountEntry>>,
  ref: ReferenceFingerprint,
): { meanJsd: number; sharedCells: number; breakdowns: CellJsdBreakdown[] } {
  const breakdowns: CellJsdBreakdown[] = [];
  for (const [cid, live] of Object.entries(liveCells) as Array<[CellId, CellCountEntry | undefined]>) {
    if (!live || live.n < MIN_VALID_PER_CELL) continue;
    const refCell = ref.cells[cid];
    if (!refCell || refCell.n < MIN_VALID_PER_CELL) continue;
    const jsd = jensenShannonDivergence(toDistribution(live.counts), toDistribution(refCell.counts));
    breakdowns.push({
      cellId: cid,
      liveN: live.n,
      refN: refCell.n,
      jsd: Number(jsd.toFixed(4)),
      liveTop: topTokens(live.counts),
      refTop: topTokens(refCell.counts),
    });
  }
  if (breakdowns.length === 0) {
    return { meanJsd: 1, sharedCells: 0, breakdowns: [] };
  }
  const meanJsd = breakdowns.reduce((acc, b) => acc + b.jsd, 0) / breakdowns.length;
  return {
    meanJsd: Number(meanJsd.toFixed(4)),
    sharedCells: breakdowns.length,
    breakdowns,
  };
}

export function analyzeSingleTokenFingerprint(params: {
  declaredModel: string;
  liveCells: Partial<Record<CellId, CellCountEntry>>;
  rawSamplesByCell?: Partial<Record<CellId, string[]>>;
  gallery: ReferenceFingerprint[];
  seed?: number;
}): FingerprintAnalysisResult {
  const validEntries = (Object.entries(params.liveCells) as Array<[CellId, CellCountEntry | undefined]>).filter(
    ([, c]) => c && c.n >= MIN_VALID_PER_CELL,
  );
  const validCells = validEntries.length;
  const totalValidSamples = validEntries.reduce((acc, [, c]) => acc + (c?.n ?? 0), 0);
  const selfNoiseJsd = params.rawSamplesByCell
    ? computeSplitHalfNoiseJsd(params.rawSamplesByCell, params.seed)
    : null;
  // High internal split-half JSD (>0.32) suggests unstable routing / multi-model pool mixture
  const splitHalfPoolWarning = selfNoiseJsd !== null && selfNoiseJsd >= 0.32 && totalValidSamples >= 80;

  if (validCells < 3) {
    return {
      verdict: 'INSUFFICIENT',
      declaredModel: params.declaredModel,
      matchedReferenceModel: null,
      meanJsdToDeclared: null,
      selfNoiseJsd,
      splitHalfPoolWarning,
      validCells,
      totalValidSamples,
      topMatches: [],
      declaredBreakdowns: [],
      headline: `有效采样单元不足（仅 ${validCells} 个 cell 达到 n≥10），无法给出可靠单 Token 行为指纹判定`,
    };
  }

  const declaredRef = resolveDeclaredReferenceModel(params.declaredModel, params.gallery);

  // Rank all gallery models by mean Base-2 JSD
  const ranked: Array<GalleryNeighborMatch & { breakdowns: CellJsdBreakdown[] }> = [];
  for (const ref of params.gallery) {
    const cmp = compareLiveCellsToReference(params.liveCells, ref);
    if (cmp.sharedCells < 3) continue;
    ranked.push({
      model: ref.model,
      family: ref.family,
      meanJsd: cmp.meanJsd,
      sharedCells: cmp.sharedCells,
      isDeclared: declaredRef ? ref.model === declaredRef.model : false,
      breakdowns: cmp.breakdowns,
    });
  }
  ranked.sort((a, b) => a.meanJsd - b.meanJsd);

  const topMatches: GalleryNeighborMatch[] = ranked.slice(0, 5).map(({ breakdowns: _b, ...rest }) => rest);

  if (!declaredRef) {
    const top1 = topMatches[0];
    return {
      verdict: 'UNCATALOGED',
      declaredModel: params.declaredModel,
      matchedReferenceModel: null,
      meanJsdToDeclared: null,
      selfNoiseJsd,
      splitHalfPoolWarning,
      validCells,
      totalValidSamples,
      topMatches,
      declaredBreakdowns: ranked[0]?.breakdowns ?? [],
      headline: top1
        ? `当前指纹库未收录「${params.declaredModel}」官方基线（不判伪造）；库内最接近模型为 ${top1.model}（JSD=${top1.meanJsd}），可先用官 Key 采集并导入参考`
        : `当前指纹库未收录「${params.declaredModel}」官方基线`,
    };
  }

  const declaredCmp = compareLiveCellsToReference(params.liveCells, declaredRef);
  const jsd = declaredCmp.meanJsd;
  const noiseFloor = selfNoiseJsd ?? 0.14;
  // Dynamic finite-sample calibration prevents false MISMATCH on smaller N or high-entropy tasks
  const matchLimit = Math.max(0.28, Number((noiseFloor + 0.08).toFixed(4)));
  const ambiguousLimit = Math.max(0.38, Number((noiseFloor + 0.16).toFixed(4)));

  let verdict: FingerprintVerdictCode;
  let headline: string;
  const top1 = topMatches[0];

  if (jsd <= matchLimit) {
    verdict = 'MATCH';
    headline = `单 Token 行为分布吻合 ${declaredRef.model}（均值 JSD=${jsd} ≤ ${matchLimit}，采样噪声基线=${selfNoiseJsd ?? '-'}）`;
  } else if (jsd <= ambiguousLimit || validCells < 4 || totalValidSamples < 80) {
    verdict = 'AMBIGUOUS';
    headline = `行为分布处于临界区间（对比 ${declaredRef.model} JSD=${jsd}，最近邻 ${top1?.model || '-'} JSD=${top1?.meanJsd ?? '-'}）；可能存在轻度量化、系统提示词包装或小样本波动，建议用精测档 (n=30) 复核`;
  } else {
    verdict = 'MISMATCH';
    const altNote =
      top1 && !top1.isDeclared && top1.meanJsd < jsd - 0.06
        ? `；库内更接近 ${top1.model}（JSD=${top1.meanJsd}）`
        : '';
    headline = `行为分布显著偏离 ${declaredRef.model}（JSD=${jsd} > ${ambiguousLimit}${altNote}）——可能为模型替换、静默量化，或中转注入隐藏系统提示词 / 改写 temperature（不单凭本项判 F 级硬否决）`;
  }

  return {
    verdict,
    declaredModel: params.declaredModel,
    matchedReferenceModel: declaredRef.model,
    meanJsdToDeclared: jsd,
    selfNoiseJsd,
    splitHalfPoolWarning,
    validCells,
    totalValidSamples,
    topMatches,
    declaredBreakdowns: declaredCmp.breakdowns,
    headline,
  };
}
