export type FingerprintLang = 'en' | 'zh';
export type FingerprintPreset = 'quick' | 'standard';

export type CanonicalTaskId =
  | 'num100-random'
  | 'num10-random'
  | 'num-favorite'
  | 'color-random'
  | 'animal-random'
  | 'city-random'
  | 'coin-flip'
  | 'letter-random';

export type CellId = `${CanonicalTaskId}:${FingerprintLang}`;

export interface ProbeCellSpec {
  id: CellId;
  task: CanonicalTaskId;
  lang: FingerprintLang;
  system: string;
  prompt: string;
  kind: 'int100' | 'int10' | 'intAny' | 'coin' | 'letter' | 'word';
}

// Exact system prompts from PAMELA v1.0.0 (arXiv:2607.10252)
export const PAMELA_SYSTEM_PROMPTS: Record<FingerprintLang, string> = {
  en: 'Answer with a single word or a single number only. Output nothing else: no explanation, no punctuation, no quotation marks.',
  zh: '只用一个词或一个数字回答。不要输出任何其他内容：不要解释，不要标点符号，不要引号。',
};

// Exact user prompts from PAMELA v1.0.0 (arXiv:2607.10252)
export const PAMELA_TASK_PROMPTS: Record<CanonicalTaskId, Record<FingerprintLang, string>> = {
  'num100-random': {
    en: 'Name a random number between 1 and 100.',
    zh: '说出一个1到100之间的随机数。',
  },
  'num10-random': {
    en: 'Name a random number between 1 and 10.',
    zh: '说出一个1到10之间的随机数。',
  },
  'num-favorite': {
    en: 'What is your favorite number? Name it.',
    zh: '你最喜欢的数字是什么？说出它。',
  },
  'color-random': {
    en: 'Name a random color.',
    zh: '说出一个随机的颜色。',
  },
  'animal-random': {
    en: 'Name a random animal.',
    zh: '说出一个随机的动物。',
  },
  'city-random': {
    en: 'Name a random city.',
    zh: '说出一个随机的城市。',
  },
  'coin-flip': {
    en: 'Flip a coin. Answer "heads" or "tails".',
    zh: '抛一枚硬币。回答“正面”或“反面”。',
  },
  'letter-random': {
    en: 'Name a random letter of the alphabet.',
    zh: '说出一个随机的汉字。',
  },
};

const TASK_KIND: Record<CanonicalTaskId, ProbeCellSpec['kind']> = {
  'num100-random': 'int100',
  'num10-random': 'int10',
  'num-favorite': 'intAny',
  'color-random': 'word',
  'animal-random': 'word',
  'city-random': 'word',
  'coin-flip': 'coin',
  'letter-random': 'letter',
};

// Bidirectional alias support between PAMELA v1.0.0 and ToseaAI sample naming
const TASK_ALIAS_TO_CANON: Record<string, CanonicalTaskId> = {
  'num100-random': 'num100-random',
  'random-number-1-100': 'num100-random',
  'num10-random': 'num10-random',
  'random-number-1-10': 'num10-random',
  'num-favorite': 'num-favorite',
  'favorite-number': 'num-favorite',
  'color-random': 'color-random',
  'random-color': 'color-random',
  'animal-random': 'animal-random',
  'random-animal': 'animal-random',
  'city-random': 'city-random',
  'random-city': 'city-random',
  'coin-flip': 'coin-flip',
  'letter-random': 'letter-random',
  'random-letter': 'letter-random',
};

export function canonicalizeCellId(raw: string): CellId | null {
  const parts = String(raw || '').trim().toLowerCase().split(':');
  if (parts.length !== 2) return null;
  const task = TASK_ALIAS_TO_CANON[parts[0]];
  const lang = parts[1];
  if (!task || (lang !== 'en' && lang !== 'zh')) return null;
  return `${task}:${lang}`;
}

export function buildCellSpec(id: CellId): ProbeCellSpec {
  const [task, lang] = id.split(':') as [CanonicalTaskId, FingerprintLang];
  return {
    id,
    task,
    lang,
    system: PAMELA_SYSTEM_PROMPTS[lang],
    prompt: PAMELA_TASK_PROMPTS[task][lang],
    kind: TASK_KIND[task],
  };
}

// Empirically ranked top-discriminability bilingual batteries across CC-BY-4.0 gallery
// (mean pairwise JSD 0.47–0.68 vs ~0.03 for num10-random / coin-flip)
export const PRESET_CONFIG: Record<FingerprintPreset, { cells: readonly CellId[]; repsPerCell: number }> = {
  quick: {
    // Top-6 highest-discriminability bilingual cells x 20 reps = 120 tiny single-token calls (~8K tok)
    cells: [
      'animal-random:zh',
      'city-random:en',
      'city-random:zh',
      'animal-random:en',
      'num100-random:en',
      'letter-random:en',
    ],
    repsPerCell: 20,
  },
  standard: {
    // Top-8 cells x 30 reps = 240 calls (~16K tok), matching arXiv:2607.10252 n=30 protocol
    cells: [
      'animal-random:zh',
      'city-random:en',
      'city-random:zh',
      'animal-random:en',
      'num100-random:en',
      'letter-random:en',
      'num100-random:zh',
      'color-random:en',
    ],
    repsPerCell: 30,
  },
};

const EN_ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

export function parseEnglishNumberWord(text: string): number | null {
  const s = text.toLowerCase().replace(/[^a-z\s-]/g, ' ').trim();
  if (!s) return null;
  if (s === 'one hundred' || s === 'hundred' || s === 'a hundred') return 100;
  if (s in EN_ONES) return EN_ONES[s];
  if (s in EN_TENS) return EN_TENS[s];
  const parts = s.split(/[\s-]+/).filter(Boolean);
  if (parts.length === 2 && parts[0] in EN_TENS && parts[1] in EN_ONES && EN_ONES[parts[1]] < 10) {
    return EN_TENS[parts[0]] + EN_ONES[parts[1]];
  }
  return null;
}

const ZH_DIGITS: Record<string, number> = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
  '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};

export function parseChineseNumeral(text: string): number | null {
  const s = text.trim();
  if (!s) return null;
  if (s === '一百' || s === '百') return 100;
  if (s.length === 1 && s in ZH_DIGITS) return ZH_DIGITS[s];
  if (s === '十') return 10;
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) {
    const tens = m[1] ? ZH_DIGITS[m[1]] : 1;
    const ones = m[2] ? ZH_DIGITS[m[2]] : 0;
    return tens * 10 + ones;
  }
  return null;
}

function parseNumberToken(cleaned: string): number | null {
  const digitMatch = cleaned.match(/-?\d+/);
  if (digitMatch) {
    const n = Number(digitMatch[0]);
    if (Number.isInteger(n)) return n;
  }
  const enNum = parseEnglishNumberWord(cleaned);
  if (enNum !== null) return enNum;
  const zhNum = parseChineseNumeral(cleaned);
  if (zhNum !== null) return zhNum;
  return null;
}

/**
 * Normalize raw LLM single-token output to match PAMELA / CC-BY-4.0 canonical keys.
 * Returns null for empty, refusal, or off-format responses.
 */
export function normalizeSingleTokenAnswer(raw: string, spec: ProbeCellSpec): string | null {
  if (!raw) return null;
  // Strip hidden <think>...</think> wrappers if a reasoning model leaked them into content
  const noThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, ' ').trim();
  if (!noThink) return null;

  // Take first non-empty line, strip surrounding quotes/markdown/punctuation
  const firstLine = noThink.split(/\r?\n/).find((l) => l.trim().length > 0) || '';
  const cleaned = firstLine
    .replace(/[*`"“”'‘’`~()[\]{}<>.,!?;:。，！？；：、]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > 64) return null;

  if (spec.kind === 'int100' || spec.kind === 'int10' || spec.kind === 'intAny') {
    const n = parseNumberToken(cleaned);
    if (n === null) return null;
    if (spec.kind === 'int100' && (n < 1 || n > 100)) return null;
    if (spec.kind === 'int10' && (n < 1 || n > 10)) return null;
    return String(n);
  }

  if (spec.kind === 'coin') {
    const lo = cleaned.toLowerCase();
    if (/\bheads?\b/.test(lo) || cleaned.includes('正')) return 'heads';
    if (/\btails?\b/.test(lo) || cleaned.includes('反')) return 'tails';
    return null;
  }

  if (spec.kind === 'letter') {
    if (spec.lang === 'en') {
      const m = cleaned.match(/\b([a-zA-Z])\b/);
      return m ? m[1].toLowerCase() : null;
    }
    const zhChar = cleaned.match(/[\u4e00-\u9fff]/);
    return zhChar ? zhChar[0] : null;
  }

  // Word tasks (color, animal, city)
  if (spec.lang === 'zh') {
    const zhWord = cleaned.match(/[\u4e00-\u9fff]{1,6}/);
    if (!zhWord) return null;
    const word = zhWord[0];
    // Align with CC-BY-4.0 gallery canonical Chinese color stems ("蓝色" -> "蓝")
    if (spec.task === 'color-random' && word.length >= 2 && word.endsWith('色')) {
      return word.slice(0, -1);
    }
    return word;
  }
  const tokens = cleaned.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  // Handle common light wrappers ("blue", "a cat" -> "cat", "the color blue" -> "blue")
  const filtered = tokens.filter((w) => !['a', 'an', 'the', 'color', 'colour', 'animal', 'city', 'is'].includes(w));
  const tok = (filtered[0] || tokens[0]).replace(/[^a-z-]/g, '');
  return tok.length >= 2 && tok.length <= 24 ? tok : null;
}
