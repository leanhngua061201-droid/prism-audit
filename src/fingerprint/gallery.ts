import fs from 'node:fs';
import path from 'node:path';
import { canonicalizeCellId, type CellId } from './battery';

export interface CellCountEntry {
  n: number;
  counts: Record<string, number>;
}

export interface ReferenceFingerprint {
  model: string;
  family: string;
  collectedAt: string;
  channel: string;
  cells: Partial<Record<CellId, CellCountEntry>>;
}

export interface FingerprintGallery {
  protocol: string;
  sourceLabel: string;
  models: ReferenceFingerprint[];
}

interface RawGalleryJson {
  protocol?: string;
  source?: { dataset?: string; author?: string; datasetDoi?: string; license?: string };
  models?: Record<
    string,
    {
      model?: string;
      collectedAt?: string;
      channel?: string;
      cells?: Record<string, { n?: number; counts?: Record<string, number> }>;
    }
  >;
}

interface SeaModule {
  isSea(): boolean;
  getAsset(key: string, encoding: 'utf8'): string;
}

function loadSea(): SeaModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('node:sea') as SeaModule;
    return typeof mod?.isSea === 'function' && mod.isSea() ? mod : null;
  } catch {
    return null;
  }
}

export function inferFingerprintFamily(model: string): string {
  const m = model.toLowerCase();
  if (m.includes('claude')) return 'anthropic';
  if (/(^|\/|-)(gpt|chatgpt|o1|o3|o4|codex)/.test(m)) return 'openai';
  if (m.includes('gemini') || m.includes('gemma')) return 'google';
  if (m.includes('deepseek')) return 'deepseek';
  if (m.includes('qwen') || m.includes('qwq')) return 'qwen';
  if (m.includes('glm') || m.includes('chatglm') || m.includes('z-ai/')) return 'glm';
  if (m.includes('kimi') || m.includes('moonshot')) return 'kimi';
  if (m.includes('minimax')) return 'minimax';
  if (m.includes('doubao') || m.includes('seed')) return 'doubao';
  if (m.includes('llama')) return 'llama';
  if (m.includes('mistral') || m.includes('mixtral') || m.includes('ministral')) return 'mistral';
  if (m.includes('grok')) return 'xai';
  return 'other';
}

export function parseRawGallery(raw: RawGalleryJson): FingerprintGallery {
  const models: ReferenceFingerprint[] = [];
  for (const [id, entry] of Object.entries(raw.models || {})) {
    const modelName = String(entry?.model || id).trim();
    if (!modelName) continue;
    const cells: Partial<Record<CellId, CellCountEntry>> = {};
    let cellCount = 0;
    for (const [rawKey, val] of Object.entries(entry?.cells || {})) {
      const cid = canonicalizeCellId(rawKey);
      if (!cid || !val?.counts || typeof val.counts !== 'object') continue;
      const cleanCounts: Record<string, number> = {};
      let sum = 0;
      for (const [tok, cnt] of Object.entries(val.counts)) {
        const num = Number(cnt);
        if (Number.isFinite(num) && num > 0) {
          const normTok = String(tok).trim().toLowerCase();
          cleanCounts[normTok] = (cleanCounts[normTok] ?? 0) + num;
          sum += num;
        }
      }
      const n = Number(val.n) > 0 ? Number(val.n) : Math.round(sum);
      if (n >= 10 && sum > 0) {
        cells[cid] = { n, counts: cleanCounts };
        cellCount++;
      }
    }
    if (cellCount >= 3) {
      models.push({
        model: modelName,
        family: inferFingerprintFamily(modelName),
        collectedAt: String(entry?.collectedAt || '2026-07-08'),
        channel: String(entry?.channel || 'cc-by-4.0'),
        cells,
      });
    }
  }
  return {
    protocol: String(raw.protocol || 'pamela-v1.0.0'),
    sourceLabel: raw.source?.datasetDoi
      ? `${raw.source.author || 'Bruckner'} (${raw.source.datasetDoi}, ${raw.source.license || 'CC-BY-4.0'})`
      : 'PrismAudit Bundled Reference Gallery',
    models,
  };
}

let cachedGallery: FingerprintGallery | null = null;

export function loadBundledFingerprintGallery(): FingerprintGallery {
  if (cachedGallery) return cachedGallery;
  const sea = loadSea();
  let rawText: string | null = null;
  if (sea) {
    try {
      rawText = sea.getAsset('one-token-refs.json', 'utf8');
    } catch {
      rawText = null;
    }
  }
  if (!rawText) {
    const candidates = [
      path.resolve(process.cwd(), 'src', 'data', 'one-token-refs.json'),
      path.resolve(__dirname, '..', 'data', 'one-token-refs.json'),
      path.resolve(__dirname, '..', 'src', 'data', 'one-token-refs.json'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        rawText = fs.readFileSync(p, 'utf8');
        break;
      }
    }
  }
  if (!rawText) {
    cachedGallery = { protocol: 'pamela-v1.0.0', sourceLabel: 'empty', models: [] };
    return cachedGallery;
  }
  cachedGallery = parseRawGallery(JSON.parse(rawText) as RawGalleryJson);
  return cachedGallery;
}

// Variant guard tokens: two models MUST share the exact same set of variant tokens to alias-match
// (prevents e.g. `gpt-4o-mini` from ever matching `gpt-4o`, or `claude-opus-4-5` matching `claude-sonnet-4.5`)
const VARIANT_GUARD_TOKENS = new Set([
  'mini',
  'nano',
  'micro',
  'flash',
  'lite',
  'pro',
  'ultra',
  'opus',
  'sonnet',
  'haiku',
  'r1',
  'r2',
  'v2',
  'v3',
  'v4',
  'coder',
  'reasoner',
  'thinking',
  'air',
  'turbo',
  'max',
  'small',
  'medium',
  'large',
  'preview',
]);

function normalizeModelCore(raw: string): { core: string; variants: string[]; compact: string } {
  const noProvider = raw.trim().toLowerCase().replace(/^[a-z0-9_.-]+\//, '');
  // Strip trailing date stamps like -20250929, -2025-05-14, -2507, :free, :exacto
  const stripped = noProvider
    .replace(/:[a-z0-9_-]+$/i, '')
    .replace(/-(?:20\d{2}-?\d{2}-?\d{2}|2[456]\d{2})$/, '')
    .replace(/(\d)\.(\d)/g, '$1-$2')
    .replace(/[_\s]+/g, '-');

  const tokens = stripped.split('-').filter(Boolean);
  const variants = tokens.filter((t) => VARIANT_GUARD_TOKENS.has(t)).sort();
  const compact = tokens.filter((t) => t !== 'instruct' && t !== 'latest').join('-');
  return { core: stripped, variants, compact };
}

/**
 * Strictly match a user-declared model name (e.g. `claude-sonnet-4-5`, `glm-4.5`, `deepseek-chat`)
 * against the gallery without ever collapsing distinct tiers (`gpt-4o-mini` !== `gpt-4o`).
 */
export function resolveDeclaredReferenceModel(
  declaredModel: string,
  gallery: ReferenceFingerprint[],
): ReferenceFingerprint | null {
  const rawLower = declaredModel.trim().toLowerCase();
  if (!rawLower) return null;

  // 1. Exact full ID match
  const exact = gallery.find((m) => m.model.toLowerCase() === rawLower);
  if (exact) return exact;

  const target = normalizeModelCore(declaredModel);
  const targetVarKey = target.variants.join('|');

  // 2. Canonical normalized exact match with identical variant tokens
  for (const entry of gallery) {
    const cand = normalizeModelCore(entry.model);
    if (cand.variants.join('|') !== targetVarKey) continue;
    if (cand.core === target.core || cand.compact === target.compact) {
      return entry;
    }
  }

  // 3. Safe prefix/base match when declared omits parameter size (e.g. `qwen3` -> not ambiguous, or `deepseek-chat-v3`)
  // Only accept if unique and variant tokens match 100%
  const prefixMatches = gallery.filter((entry) => {
    const cand = normalizeModelCore(entry.model);
    if (cand.variants.join('|') !== targetVarKey) return false;
    return cand.compact.startsWith(`${target.compact}-`) || target.compact.startsWith(`${cand.compact}-`);
  });
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }

  return null;
}
