export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed >>> 0) || 0x9e3779b9;
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const avg = mean(values);
  const variance = values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function coefficientOfVariation(values: number[]): number {
  const avg = mean(values);
  if (avg <= 1e-9) return 0;
  return stdDev(values) / avg;
}

/**
 * Normalize a frequency/probability dictionary into a probability simplex.
 */
export function toDistribution(counts: Record<string, number>): Record<string, number> {
  const total = Object.values(counts).reduce((acc, v) => acc + Math.max(0, v), 0);
  if (total <= 0) return {};
  const dist: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    if (v > 0) dist[k] = v / total;
  }
  return dist;
}

/**
 * Hellinger similarity in [0, 1], where 1 means identical distributions.
 */
export function hellingerSimilarity(p: Record<string, number>, q: Record<string, number>): number {
  const keys = new Set([...Object.keys(p), ...Object.keys(q)]);
  if (keys.size === 0) return 0;
  let bc = 0;
  for (const k of keys) {
    const pv = p[k] ?? 0;
    const qv = q[k] ?? 0;
    bc += Math.sqrt(Math.max(0, pv) * Math.max(0, qv));
  }
  const hDist = Math.sqrt(Math.max(0, 1 - clamp(bc, 0, 1)));
  return clamp(1 - hDist, 0, 1);
}

/**
 * Jensen-Shannon Divergence in [0, 1] using base-2 logarithms.
 */
export function jensenShannonDivergence(p: Record<string, number>, q: Record<string, number>): number {
  const keys = new Set([...Object.keys(p), ...Object.keys(q)]);
  if (keys.size === 0) return 1;
  let klPM = 0;
  let klQM = 0;
  for (const k of keys) {
    const pv = p[k] ?? 0;
    const qv = q[k] ?? 0;
    const mv = 0.5 * (pv + qv);
    if (pv > 0 && mv > 0) klPM += pv * Math.log2(pv / mv);
    if (qv > 0 && mv > 0) klQM += qv * Math.log2(qv / mv);
  }
  return clamp(0.5 * (klPM + klQM), 0, 1);
}

export interface BimodalAnalysis {
  isBimodal: boolean;
  separationRatio: number;
  lowClusterMean: number;
  highClusterMean: number;
  gapRatio: number;
}

/**
 * 1-D Otsu-style optimal two-cluster split to catch mixed-route latency pools (e.g. 70/30 fast/slow backend).
 */
export function detectBimodalLatencies(samples: number[]): BimodalAnalysis {
  if (samples.length < 6) {
    const avg = mean(samples);
    return { isBimodal: false, separationRatio: 0, lowClusterMean: avg, highClusterMean: avg, gapRatio: 1 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const totalMean = mean(sorted);
  const totalVar = sorted.reduce((acc, v) => acc + (v - totalMean) ** 2, 0);
  if (totalVar <= 1e-6) {
    return { isBimodal: false, separationRatio: 0, lowClusterMean: totalMean, highClusterMean: totalMean, gapRatio: 1 };
  }

  let bestScore = 0;
  let bestLowMean = totalMean;
  let bestHighMean = totalMean;

  for (let split = 2; split <= sorted.length - 2; split++) {
    const left = sorted.slice(0, split);
    const right = sorted.slice(split);
    const mL = mean(left);
    const mR = mean(right);
    const withinVar =
      left.reduce((acc, v) => acc + (v - mL) ** 2, 0) +
      right.reduce((acc, v) => acc + (v - mR) ** 2, 0);
    const betweenShare = 1 - withinVar / totalVar;
    if (betweenShare > bestScore) {
      bestScore = betweenShare;
      bestLowMean = mL;
      bestHighMean = mR;
    }
  }

  const gapRatio = bestLowMean > 0 ? bestHighMean / bestLowMean : 1;
  const isBimodal = bestScore >= 0.72 && gapRatio >= 1.85 && (bestHighMean - bestLowMean) >= 350;
  return {
    isBimodal,
    separationRatio: Number(bestScore.toFixed(3)),
    lowClusterMean: Math.round(bestLowMean),
    highClusterMean: Math.round(bestHighMean),
    gapRatio: Number(gapRatio.toFixed(2)),
  };
}
