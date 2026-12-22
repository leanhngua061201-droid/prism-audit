import zlib from 'node:zlib';
import { SeededRng } from './stats';

// Visually unambiguous characters: excludes 0/O, 1/I/L, 2/Z, 5/S, 8/B
export const SAFE_GLYPH_ALPHABET = 'ACDEFGHJKMNPQRTUVWXY34679';

export interface PaletteColor {
  id: 'red' | 'blue' | 'green' | 'amber' | 'violet';
  zhName: string;
  aliases: string[];
  rgb: [number, number, number];
}

export const QUADRANT_PALETTE: readonly PaletteColor[] = [
  { id: 'red', zhName: '红', aliases: ['红', '红色', 'red', 'crimson'], rgb: [214, 48, 49] },
  { id: 'blue', zhName: '蓝', aliases: ['蓝', '蓝色', 'blue', 'cobalt'], rgb: [25, 92, 232] },
  { id: 'green', zhName: '绿', aliases: ['绿', '绿色', 'green', 'emerald'], rgb: [22, 163, 74] },
  { id: 'amber', zhName: '黄', aliases: ['黄', '黄色', '橙', 'amber', 'yellow', 'gold'], rgb: [234, 162, 14] },
  { id: 'violet', zhName: '紫', aliases: ['紫', '紫色', 'purple', 'violet'], rgb: [139, 61, 214] },
];

// 5x7 crisp bitmap font for SAFE_GLYPH_ALPHABET
const GLYPH_5X7: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  M: ['10001', '11011', '10101', '10001', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10001', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['10010', '10010', '10010', '11111', '00010', '00010', '00010'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
};

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgbPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter none
    const srcStart = y * stride;
    raw.set(pixels.subarray(srcStart, srcStart + stride), rowStart + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

export interface OpticalChallenge {
  pngBase64: string;
  width: number;
  height: number;
  code: string;
  reversedCode: string;
  quadrants: {
    topLeft: PaletteColor;
    topRight: PaletteColor;
    bottomLeft: PaletteColor;
    bottomRight: PaletteColor;
  };
  targetQuadrant: 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
  targetQuadrantZh: string;
  targetColor: PaletteColor;
}

export function buildOpticalChallenge(seed: number): OpticalChallenge {
  const rng = new SeededRng(seed);
  const width = 440;
  const height = 200;
  const pixels = new Uint8Array(width * height * 3);

  const setPx = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const idx = (y * width + x) * 3;
    pixels[idx] = r;
    pixels[idx + 1] = g;
    pixels[idx + 2] = b;
  };

  const fillRect = (x0: number, y0: number, w: number, h: number, rgb: [number, number, number]): void => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        setPx(x, y, rgb[0], rgb[1], rgb[2]);
      }
    }
  };

  // Clean porcelain background
  fillRect(0, 0, width, height, [246, 248, 252]);

  // Subtle horizontal divider bar between left 2x2 color quadrant and right code panel
  fillRect(156, 18, 2, 164, [215, 224, 238]);

  // Pick 4 distinct colors for the 2x2 quadrant matrix on the left
  const picked = rng.shuffle(QUADRANT_PALETTE).slice(0, 4);
  const quadrants = {
    topLeft: picked[0],
    topRight: picked[1],
    bottomLeft: picked[2],
    bottomRight: picked[3],
  };

  // Draw crisp 54x54 color tiles with white gutter
  fillRect(22, 34, 56, 56, quadrants.topLeft.rgb);
  fillRect(86, 34, 56, 56, quadrants.topRight.rgb);
  fillRect(22, 102, 56, 56, quadrants.bottomLeft.rgb);
  fillRect(86, 102, 56, 56, quadrants.bottomRight.rgb);

  // Thin dark border around the 2x2 matrix for unambiguous spatial alignment
  for (let x = 18; x <= 145; x++) {
    setPx(x, 30, 30, 48, 86);
    setPx(x, 161, 30, 48, 86);
  }
  for (let y = 30; y <= 161; y++) {
    setPx(18, y, 30, 48, 86);
    setPx(145, y, 30, 48, 86);
  }

  // Generate 6-character unambiguous code on the right panel
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += SAFE_GLYPH_ALPHABET[rng.int(0, SAFE_GLYPH_ALPHABET.length - 1)];
  }

  // Light subtle grid lines behind glyphs (does not obscure stroke readability)
  for (let y = 36; y < 170; y += 22) {
    for (let x = 172; x < 424; x++) {
      setPx(x, y, 232, 238, 248);
    }
  }

  // Draw 6 crisp high-contrast glyphs (scale 6x6 per pixel => 30x42 px per char)
  const scale = 6;
  const inkPalette: Array<[number, number, number]> = [
    [16, 36, 92],
    [19, 68, 168],
    [28, 42, 74],
  ];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const bitmap = GLYPH_5X7[ch];
    const baseX = 178 + i * 40;
    const baseY = 74 + rng.int(-8, 8);
    const ink = rng.pick(inkPalette);
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (bitmap[row][col] === '1') {
          fillRect(baseX + col * scale, baseY + row * scale, scale, scale, ink);
        }
      }
    }
  }

  // Gentle top & bottom accent wave lines (kept clear of character strokes)
  for (let x = 174; x < 424; x++) {
    const yTop = Math.round(42 + Math.sin(x / 18 + seed) * 4);
    const yBot = Math.round(154 + Math.cos(x / 16 + seed) * 4);
    setPx(x, yTop, 96, 146, 232);
    setPx(x, yTop + 1, 96, 146, 232);
    setPx(x, yBot, 96, 146, 232);
    setPx(x, yBot + 1, 96, 146, 232);
  }

  const quadSpecs: Array<{ key: OpticalChallenge['targetQuadrant']; zh: string }> = [
    { key: 'topLeft', zh: '左上角' },
    { key: 'topRight', zh: '右上角' },
    { key: 'bottomLeft', zh: '左下角' },
    { key: 'bottomRight', zh: '右下角' },
  ];
  const chosenQuad = rng.pick(quadSpecs);
  const pngBuf = encodeRgbPng(width, height, pixels);

  return {
    pngBase64: pngBuf.toString('base64'),
    width,
    height,
    code,
    reversedCode: code.split('').reverse().join(''),
    quadrants,
    targetQuadrant: chosenQuad.key,
    targetQuadrantZh: chosenQuad.zh,
    targetColor: quadrants[chosenQuad.key],
  };
}
