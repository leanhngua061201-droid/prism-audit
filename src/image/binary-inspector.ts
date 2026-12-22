import zlib from 'node:zlib';

export const IMAGE_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024, // 25 MiB
  maxPixels: 64_000_000, // 64 MP
  maxInflatedBytes: 256 * 1024 * 1024, // 256 MiB
  maxMetadataBytes: 4 * 1024 * 1024, // 4 MiB
};

export interface DecodedRgbaImage {
  width: number;
  height: number;
  rgba: Uint8Array;
  colorEncoding: string;
  hasAlphaChannel: boolean;
  hasTrnsChunk: boolean;
}

export interface TransparencyAudit {
  supported: boolean;
  encoding: string;
  transparentPct: number;
  semiTransparentPct: number;
  opaquePct: number;
  visibleSubjectPct: number;
  perimeterTransparentPct: number;
  cornerAlphas: [number, number, number, number];
  isAllTransparent: boolean;
  isCornersOnlyTransparent: boolean;
  isOpaqueRgba: boolean;
  isFakeCheckerboard: boolean;
}

export interface BinaryInspectionReport {
  ok: boolean;
  errorCode?: 'LIMIT_EXCEEDED' | 'CORRUPTED_STRUCTURE' | 'UNSUPPORTED_FORMAT';
  errorMessage?: string;
  format: 'png' | 'jpeg' | 'webp' | 'unknown';
  fileBytes: number;
  width: number;
  height: number;
  bitDepth?: number;
  colorType?: number;
  colorEncoding: string;
  pngCrcValid?: boolean;
  chunkTypes: string[];
  hasC2paContainer: boolean;
  c2paOffset?: number;
  c2paTotalLength?: number;
  metadataKeys: string[];
  workflowIndicators: string[];
  transparency: TransparencyAudit;
  decoded?: DecodedRgbaImage;
}

export interface ColorSwatch {
  id: 'red' | 'orange' | 'yellow' | 'green' | 'cyan' | 'blue' | 'purple' | 'magenta';
  zhName: string;
  enName: string;
  rgb: [number, number, number];
  hueMin: number;
  hueMax: number;
}

// 8 high-separation colors -> 8*7*6*5 = 1,680 ordered 4-color permutations
export const EIGHT_COLOR_PALETTE: readonly ColorSwatch[] = [
  { id: 'red', zhName: '正红', enName: 'crimson red', rgb: [220, 32, 32], hueMin: 346, hueMax: 14 },
  { id: 'orange', zhName: '亮橙', enName: 'bright orange', rgb: [242, 128, 16], hueMin: 18, hueMax: 40 },
  { id: 'yellow', zhName: '明黄', enName: 'vivid yellow', rgb: [242, 214, 18], hueMin: 46, hueMax: 72 },
  { id: 'green', zhName: '翠绿', enName: 'emerald green', rgb: [26, 178, 72], hueMin: 95, hueMax: 155 },
  { id: 'cyan', zhName: '天青', enName: 'bright cyan', rgb: [18, 194, 214], hueMin: 170, hueMax: 202 },
  { id: 'blue', zhName: '钴蓝', enName: 'cobalt blue', rgb: [28, 92, 232], hueMin: 210, hueMax: 248 },
  { id: 'purple', zhName: '靛紫', enName: 'royal purple', rgb: [132, 46, 224], hueMin: 260, hueMax: 295 },
  { id: 'magenta', zhName: '洋红', enName: 'hot magenta', rgb: [228, 36, 152], hueMin: 306, hueMax: 340 },
];

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

export function computeCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function detectImageFormat(buf: Buffer): 'png' | 'jpeg' | 'webp' | 'unknown' {
  if (buf.length >= 8 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return 'unknown';
}

function emptyTransparency(encoding: string, supported = false): TransparencyAudit {
  return {
    supported,
    encoding,
    transparentPct: 0,
    semiTransparentPct: 0,
    opaquePct: 100,
    visibleSubjectPct: 100,
    perimeterTransparentPct: 0,
    cornerAlphas: [255, 255, 255, 255],
    isAllTransparent: false,
    isCornersOnlyTransparent: false,
    isOpaqueRgba: false,
    isFakeCheckerboard: false,
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Detects opaque images where a relay or model painted a gray/white fake transparency checkerboard
 * instead of delivering real alpha transparency.
 */
function detectFakeCheckerboard(rgba: Uint8Array, width: number, height: number): boolean {
  if (width < 32 || height < 32) return false;
  // Inspect top perimeter band (first 24 rows) for low-saturation alternating light/gray pixel transitions
  const sampleRows = Math.min(24, height);
  let achromaticCount = 0;
  let totalSampled = 0;
  let edgeTransitions = 0;
  const luminances: number[] = [];

  for (let y = 2; y < sampleRows; y += 2) {
    let prevLum = -1;
    for (let x = 2; x < width - 2; x += 2) {
      const i = (y * width + x) * 4;
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const a = rgba[i + 3];
      if (a < 245) return false; // Genuine transparency exists
      totalSampled++;
      const spread = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = Math.round((r + g + b) / 3);
      if (spread <= 12 && lum >= 165) {
        achromaticCount++;
        luminances.push(lum);
        if (prevLum >= 0 && Math.abs(lum - prevLum) >= 20 && Math.abs(lum - prevLum) <= 85) {
          edgeTransitions++;
        }
      }
      prevLum = lum;
    }
  }

  if (totalSampled < 100 || achromaticCount / totalSampled < 0.8) return false;
  // Two distinct bright neutral clusters (e.g. ~204 gray and ~255 white) with periodic transitions
  let brightCount = 0;
  let midGrayCount = 0;
  for (const lum of luminances) {
    if (lum >= 238) brightCount++;
    else if (lum >= 175 && lum <= 225) midGrayCount++;
  }
  const hasTwoTones = brightCount / luminances.length >= 0.25 && midGrayCount / luminances.length >= 0.25;
  return hasTwoTones && edgeTransitions >= Math.max(12, Math.floor(width / 40));
}

function analyzeTransparency(decoded: DecodedRgbaImage): TransparencyAudit {
  const { width, height, rgba, colorEncoding, hasAlphaChannel, hasTrnsChunk } = decoded;
  const totalPx = width * height;
  let zeroAlpha = 0;
  let semiAlpha = 0;
  let opaque = 0;

  for (let i = 3; i < rgba.length; i += 4) {
    const a = rgba[i];
    if (a <= 8) zeroAlpha++;
    else if (a >= 247) opaque++;
    else semiAlpha++;
  }

  // Perimeter border (outer 5% frame) transparency check
  const marginX = Math.max(2, Math.floor(width * 0.05));
  const marginY = Math.max(2, Math.floor(height * 0.05));
  let perimTotal = 0;
  let perimTrans = 0;
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 128))) {
    for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 128))) {
      const isBorder = x < marginX || x >= width - marginX || y < marginY || y >= height - marginY;
      if (!isBorder) continue;
      perimTotal++;
      if (rgba[(y * width + x) * 4 + 3] <= 24) perimTrans++;
    }
  }

  const corners: [number, number, number, number] = [
    rgba[3],
    rgba[(width - 1) * 4 + 3],
    rgba[((height - 1) * width) * 4 + 3],
    rgba[((height * width) - 1) * 4 + 3],
  ];

  const transparentPct = Number(((zeroAlpha / totalPx) * 100).toFixed(2));
  const semiTransparentPct = Number(((semiAlpha / totalPx) * 100).toFixed(2));
  const opaquePct = Number(((opaque / totalPx) * 100).toFixed(2));
  const visibleSubjectPct = Number((((opaque + semiAlpha) / totalPx) * 100).toFixed(2));
  const perimeterTransparentPct = perimTotal > 0 ? Number(((perimTrans / perimTotal) * 100).toFixed(2)) : 0;

  const isAllTransparent = transparentPct >= 98.5;
  const allCornersZero = corners.every((c) => c <= 12);
  const isCornersOnlyTransparent = allCornersZero && transparentPct < 5 && perimeterTransparentPct < 35;
  const isOpaqueRgba = (hasAlphaChannel || hasTrnsChunk) && transparentPct < 0.5 && semiTransparentPct < 0.5;
  const isFakeCheckerboard = transparentPct < 1 && detectFakeCheckerboard(rgba, width, height);

  return {
    supported: true,
    encoding: colorEncoding,
    transparentPct,
    semiTransparentPct,
    opaquePct,
    visibleSubjectPct,
    perimeterTransparentPct,
    cornerAlphas: corners,
    isAllTransparent,
    isCornersOnlyTransparent,
    isOpaqueRgba,
    isFakeCheckerboard,
  };
}

function classifyWorkflowKey(key: string, valuePreview: string): string | null {
  const k = key.toLowerCase();
  if (k === 'workflow' || k === 'prompt') return `ComfyUI(${key})`;
  if (k === 'parameters' && /steps:|sampler:|cfg scale:/i.test(valuePreview)) return 'A1111/SD-WebUI(parameters)';
  if (k === 'software' && /comfy|automatic1111|invokeai|fooocus|novelai/i.test(valuePreview)) return `Software(${valuePreview.slice(0, 32)})`;
  return null;
}

function inspectPng(buf: Buffer, decodePixels: boolean): BinaryInspectionReport {
  let offset = 8;
  const chunkTypes: string[] = [];
  let ihdr: { width: number; height: number; bitDepth: number; colorType: number; interlace: number } | null = null;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  let hasC2paContainer = false;
  let c2paOffset: number | undefined;
  let c2paTotalLength: number | undefined;
  let metadataBytes = 0;
  const metadataKeys: string[] = [];
  const workflowIndicators: string[] = [];
  let crcAllOk = true;
  let sawIend = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (offset + 12 + length > buf.length) {
      return {
        ok: false,
        errorCode: 'CORRUPTED_STRUCTURE',
        errorMessage: `PNG 块截断（offset=${offset}, declaredLen=${length}, fileLen=${buf.length}）`,
        format: 'png',
        fileBytes: buf.length,
        width: ihdr?.width ?? 0,
        height: ihdr?.height ?? 0,
        colorEncoding: 'corrupted',
        pngCrcValid: false,
        chunkTypes,
        hasC2paContainer,
        metadataKeys,
        workflowIndicators,
        transparency: emptyTransparency('corrupted'),
      };
    }

    const typeBuf = buf.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const storedCrc = buf.readUInt32BE(offset + 8 + length);
    const calcCrc = computeCrc32(buf.subarray(offset + 4, offset + 8 + length));
    if (storedCrc !== calcCrc) crcAllOk = false;

    if (type !== 'IDAT') chunkTypes.push(type);

    if (type === 'IHDR') {
      if (length !== 13) {
        return {
          ok: false,
          errorCode: 'CORRUPTED_STRUCTURE',
          errorMessage: 'PNG IHDR 块长度非法',
          format: 'png',
          fileBytes: buf.length,
          width: 0,
          height: 0,
          colorEncoding: 'corrupted',
          pngCrcValid: false,
          chunkTypes,
          hasC2paContainer: false,
          metadataKeys,
          workflowIndicators,
          transparency: emptyTransparency('corrupted'),
        };
      }
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
      if (ihdr.width <= 0 || ihdr.height <= 0 || ihdr.width * ihdr.height > IMAGE_LIMITS.maxPixels) {
        return {
          ok: false,
          errorCode: 'LIMIT_EXCEEDED',
          errorMessage: `图像总像素 ${ihdr.width}×${ihdr.height} 超出安全上限 (${IMAGE_LIMITS.maxPixels})`,
          format: 'png',
          fileBytes: buf.length,
          width: ihdr.width,
          height: ihdr.height,
          colorEncoding: 'limit-exceeded',
          chunkTypes,
          hasC2paContainer: false,
          metadataKeys,
          workflowIndicators,
          transparency: emptyTransparency('limit-exceeded'),
        };
      }
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'caBX' || type === 'c2pa' || type === 'jumb') {
      metadataBytes += length;
      if (metadataBytes > IMAGE_LIMITS.maxMetadataBytes) {
        return {
          ok: false,
          errorCode: 'LIMIT_EXCEEDED',
          errorMessage: `元数据块总大小超出安全上限 (${IMAGE_LIMITS.maxMetadataBytes} bytes)`,
          format: 'png',
          fileBytes: buf.length,
          width: ihdr?.width ?? 0,
          height: ihdr?.height ?? 0,
          colorEncoding: 'limit-exceeded',
          chunkTypes,
          hasC2paContainer: true,
          metadataKeys,
          workflowIndicators,
          transparency: emptyTransparency('limit-exceeded'),
        };
      }
      hasC2paContainer = true;
      c2paOffset = offset;
      c2paTotalLength = 12 + length;
    } else if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      metadataBytes += length;
      if (metadataBytes > IMAGE_LIMITS.maxMetadataBytes) {
        return {
          ok: false,
          errorCode: 'LIMIT_EXCEEDED',
          errorMessage: `文本元数据体积超出上限 (${IMAGE_LIMITS.maxMetadataBytes} bytes)`,
          format: 'png',
          fileBytes: buf.length,
          width: ihdr?.width ?? 0,
          height: ihdr?.height ?? 0,
          colorEncoding: 'limit-exceeded',
          chunkTypes,
          hasC2paContainer,
          metadataKeys,
          workflowIndicators,
          transparency: emptyTransparency('limit-exceeded'),
        };
      }
      const zeroIdx = data.indexOf(0);
      if (zeroIdx > 0) {
        const key = data.subarray(0, zeroIdx).toString('latin1');
        metadataKeys.push(`${type}:${key}`);
        // Only inspect structural metadata preview — never export full prompts/workflows!
        let preview = '';
        if (type === 'tEXt') {
          preview = data.subarray(zeroIdx + 1, Math.min(data.length, zeroIdx + 256)).toString('utf8');
        } else if (type === 'iTXt') {
          preview = data.subarray(zeroIdx + 1, Math.min(data.length, zeroIdx + 256)).toString('utf8');
        }
        const wf = classifyWorkflowKey(key, preview);
        if (wf) workflowIndicators.push(wf);
      }
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      offset += 12 + length;
      break;
    }

    offset += 12 + length;
  }

  if (!ihdr || !sawIend || !crcAllOk) {
    return {
      ok: false,
      errorCode: 'CORRUPTED_STRUCTURE',
      errorMessage: !crcAllOk ? 'PNG 块 CRC-32 校验失败（文件结构已损坏）' : 'PNG 缺少 IHDR 或 IEND 块',
      format: 'png',
      fileBytes: buf.length,
      width: ihdr?.width ?? 0,
      height: ihdr?.height ?? 0,
      bitDepth: ihdr?.bitDepth,
      colorType: ihdr?.colorType,
      colorEncoding: 'corrupted',
      pngCrcValid: crcAllOk,
      chunkTypes,
      hasC2paContainer,
      c2paOffset,
      c2paTotalLength,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency('corrupted'),
    };
  }

  const ctNames: Record<number, string> = {
    0: trns ? 'Grayscale+tRNS' : 'Grayscale',
    2: trns ? 'RGB+tRNS' : 'RGB',
    3: trns ? 'Indexed(PLTE+tRNS)' : 'Indexed(PLTE)',
    4: 'Grayscale+Alpha',
    6: 'RGBA',
  };
  const colorEncoding = `${ctNames[ihdr.colorType] ?? `CT${ihdr.colorType}`} (${ihdr.bitDepth}bit)`;

  if (!decodePixels) {
    return {
      ok: true,
      format: 'png',
      fileBytes: buf.length,
      width: ihdr.width,
      height: ihdr.height,
      bitDepth: ihdr.bitDepth,
      colorType: ihdr.colorType,
      colorEncoding,
      pngCrcValid: true,
      chunkTypes: [...chunkTypes, `IDAT×${idatParts.length}`],
      hasC2paContainer,
      c2paOffset,
      c2paTotalLength,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency(colorEncoding, false),
    };
  }

  // Only decode non-interlaced 8-bit/16-bit standard PNGs; report unsupported encodings cleanly
  const supported =
    ihdr.interlace === 0 &&
    (ihdr.bitDepth === 8 || (ihdr.bitDepth === 16 && (ihdr.colorType === 2 || ihdr.colorType === 6 || ihdr.colorType === 4 || ihdr.colorType === 0))) &&
    [0, 2, 3, 4, 6].includes(ihdr.colorType);

  if (!supported || idatParts.length === 0) {
    return {
      ok: true,
      format: 'png',
      fileBytes: buf.length,
      width: ihdr.width,
      height: ihdr.height,
      bitDepth: ihdr.bitDepth,
      colorType: ihdr.colorType,
      colorEncoding,
      pngCrcValid: true,
      chunkTypes: [...chunkTypes, `IDAT×${idatParts.length}`],
      hasC2paContainer,
      c2paOffset,
      c2paTotalLength,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency(colorEncoding, false),
    };
  }

  const channelsMap: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsMap[ihdr.colorType];
  const bytesPerChannel = ihdr.bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerChannel;
  const stride = ihdr.width * bpp;
  const expectedRawBytes = (stride + 1) * ihdr.height;

  if (expectedRawBytes > IMAGE_LIMITS.maxInflatedBytes) {
    return {
      ok: false,
      errorCode: 'LIMIT_EXCEEDED',
      errorMessage: `PNG 解压后字节 (${expectedRawBytes}) 超出安全上限`,
      format: 'png',
      fileBytes: buf.length,
      width: ihdr.width,
      height: ihdr.height,
      colorEncoding,
      pngCrcValid: true,
      chunkTypes,
      hasC2paContainer,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency(colorEncoding, false),
    };
  }

  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatParts), {
      maxOutputLength: Math.min(IMAGE_LIMITS.maxInflatedBytes, expectedRawBytes + 4096),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isLimit = /maxOutputLength|output length/i.test(msg);
    return {
      ok: false,
      errorCode: isLimit ? 'LIMIT_EXCEEDED' : 'CORRUPTED_STRUCTURE',
      errorMessage: isLimit ? 'PNG 触发反解压炸弹字节上限' : `PNG IDAT 解压失败: ${msg}`,
      format: 'png',
      fileBytes: buf.length,
      width: ihdr.width,
      height: ihdr.height,
      colorEncoding,
      pngCrcValid: true,
      chunkTypes,
      hasC2paContainer,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency(colorEncoding, false),
    };
  }

  if (raw.length < expectedRawBytes) {
    return {
      ok: false,
      errorCode: 'CORRUPTED_STRUCTURE',
      errorMessage: 'PNG 解压后的扫描线字节不足',
      format: 'png',
      fileBytes: buf.length,
      width: ihdr.width,
      height: ihdr.height,
      colorEncoding,
      pngCrcValid: true,
      chunkTypes,
      hasC2paContainer,
      metadataKeys,
      workflowIndicators,
      transparency: emptyTransparency(colorEncoding, false),
    };
  }

  // Unfilter scanlines
  const recon = new Uint8Array(ihdr.height * stride);
  for (let y = 0; y < ihdr.height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOut - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      recon[rowOut + x] = out;
    }
  }

  // Convert decoded pixels to unified 8-bit RGBA
  const rgba = new Uint8Array(ihdr.width * ihdr.height * 4);
  const trnsGray = ihdr.colorType === 0 && trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
  const trnsRgb =
    ihdr.colorType === 2 && trns && trns.length >= 6
      ? [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)]
      : null;

  for (let p = 0; p < ihdr.width * ihdr.height; p++) {
    const dst = p * 4;
    const src = p * bpp;
    if (ihdr.colorType === 6) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + bytesPerChannel];
      rgba[dst + 2] = recon[src + bytesPerChannel * 2];
      rgba[dst + 3] = recon[src + bytesPerChannel * 3];
    } else if (ihdr.colorType === 2) {
      const r = recon[src];
      const g = recon[src + bytesPerChannel];
      const b = recon[src + bytesPerChannel * 2];
      const r16 = bytesPerChannel === 2 ? (r << 8) | recon[src + 1] : r;
      const g16 = bytesPerChannel === 2 ? (g << 8) | recon[src + 3] : g;
      const b16 = bytesPerChannel === 2 ? (b << 8) | recon[src + 5] : b;
      const isKey = trnsRgb !== null && r16 === trnsRgb[0] && g16 === trnsRgb[1] && b16 === trnsRgb[2];
      rgba[dst] = r;
      rgba[dst + 1] = g;
      rgba[dst + 2] = b;
      rgba[dst + 3] = isKey ? 0 : 255;
    } else if (ihdr.colorType === 3 && plte) {
      const idx = recon[src];
      rgba[dst] = idx * 3 + 2 < plte.length ? plte[idx * 3] : 0;
      rgba[dst + 1] = idx * 3 + 2 < plte.length ? plte[idx * 3 + 1] : 0;
      rgba[dst + 2] = idx * 3 + 2 < plte.length ? plte[idx * 3 + 2] : 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx] : 255;
    } else if (ihdr.colorType === 4) {
      const g = recon[src];
      const a = recon[src + bytesPerChannel];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = a;
    } else if (ihdr.colorType === 0) {
      const g = recon[src];
      const g16 = bytesPerChannel === 2 ? (g << 8) | recon[src + 1] : g;
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = trnsGray >= 0 && g16 === trnsGray ? 0 : 255;
    }
  }

  const decoded: DecodedRgbaImage = {
    width: ihdr.width,
    height: ihdr.height,
    rgba,
    colorEncoding,
    hasAlphaChannel: ihdr.colorType === 6 || ihdr.colorType === 4,
    hasTrnsChunk: trns !== null,
  };
  const transparency = analyzeTransparency(decoded);

  return {
    ok: true,
    format: 'png',
    fileBytes: buf.length,
    width: ihdr.width,
    height: ihdr.height,
    bitDepth: ihdr.bitDepth,
    colorType: ihdr.colorType,
    colorEncoding,
    pngCrcValid: true,
    chunkTypes: [...chunkTypes, `IDAT×${idatParts.length}`],
    hasC2paContainer,
    c2paOffset,
    c2paTotalLength,
    metadataKeys,
    workflowIndicators,
    transparency,
    decoded,
  };
}

function inspectJpeg(buf: Buffer): BinaryInspectionReport {
  let offset = 2;
  let width = 0;
  let height = 0;
  let hasC2paContainer = false;
  const chunkTypes: string[] = [];
  const metadataKeys: string[] = [];
  const workflowIndicators: string[] = [];

  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) {
      chunkTypes.push(marker === 0xda ? 'SOS' : 'EOI');
      break;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;
    const data = buf.subarray(offset + 4, offset + 2 + segLen);

    if (marker >= 0xc0 && marker <= 0xc3 && data.length >= 5) {
      height = data.readUInt16BE(1);
      width = data.readUInt16BE(3);
      chunkTypes.push(`SOF${marker - 0xc0}`);
    } else if (marker === 0xeb) {
      // APP11 JUMBF / C2PA
      chunkTypes.push('APP11');
      if (data.length >= 2 && data.subarray(0, 2).toString('ascii') === 'JP') {
        hasC2paContainer = true;
      }
    } else if (marker === 0xe1) {
      chunkTypes.push('APP1');
      const head = data.subarray(0, 32).toString('latin1');
      if (head.startsWith('Exif')) metadataKeys.push('JPEG:Exif');
      else if (head.includes('http://ns.adobe.com/xap/')) metadataKeys.push('JPEG:XMP');
    } else if (marker === 0xfe) {
      chunkTypes.push('COM');
      metadataKeys.push('JPEG:COM');
      const preview = data.subarray(0, 200).toString('utf8');
      const wf = classifyWorkflowKey('parameters', preview);
      if (wf) workflowIndicators.push(wf);
    }
    offset += 2 + segLen;
  }

  return {
    ok: width > 0 && height > 0,
    errorCode: width > 0 && height > 0 ? undefined : 'CORRUPTED_STRUCTURE',
    errorMessage: width > 0 && height > 0 ? undefined : '无法解析 JPEG SOF 图像尺寸',
    format: 'jpeg',
    fileBytes: buf.length,
    width,
    height,
    colorEncoding: 'JPEG (opaque YCbCr)',
    chunkTypes,
    hasC2paContainer,
    metadataKeys,
    workflowIndicators,
    transparency: emptyTransparency('JPEG (no alpha)', false),
  };
}

function inspectWebp(buf: Buffer): BinaryInspectionReport {
  let offset = 12;
  let width = 0;
  let height = 0;
  let hasAlpha = false;
  let hasC2paContainer = false;
  const chunkTypes: string[] = [];
  const metadataKeys: string[] = [];

  while (offset + 8 <= buf.length) {
    const fourcc = buf.subarray(offset, offset + 4).toString('ascii');
    const len = buf.readUInt32LE(offset + 4);
    const data = buf.subarray(offset + 8, Math.min(buf.length, offset + 8 + len));
    chunkTypes.push(fourcc);

    if (fourcc === 'VP8X' && data.length >= 10) {
      hasAlpha = (data[0] & 0x10) !== 0;
      width = 1 + (data[4] | (data[5] << 8) | (data[6] << 16));
      height = 1 + (data[7] | (data[8] << 8) | (data[9] << 16));
    } else if (fourcc === 'VP8 ' && data.length >= 10 && width === 0) {
      width = data.readUInt16LE(6) & 0x3fff;
      height = data.readUInt16LE(8) & 0x3fff;
    } else if (fourcc === 'VP8L' && data.length >= 5 && width === 0) {
      const bits = data.readUInt32LE(1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
      hasAlpha = ((bits >> 28) & 1) !== 0;
    } else if (fourcc === 'C2PA') {
      hasC2paContainer = true;
    } else if (fourcc === 'EXIF' || fourcc === 'XMP ') {
      metadataKeys.push(`WEBP:${fourcc.trim()}`);
    }
    offset += 8 + len + (len % 2);
  }

  return {
    ok: width > 0 && height > 0,
    errorCode: width > 0 && height > 0 ? undefined : 'CORRUPTED_STRUCTURE',
    errorMessage: width > 0 && height > 0 ? undefined : '无法解析 WebP 头部尺寸',
    format: 'webp',
    fileBytes: buf.length,
    width,
    height,
    colorEncoding: hasAlpha ? 'WebP (VP8X+Alpha)' : 'WebP',
    chunkTypes,
    hasC2paContainer,
    metadataKeys,
    workflowIndicators: [],
    transparency: emptyTransparency(hasAlpha ? 'WebP+Alpha (decoder unsupported)' : 'WebP', false),
  };
}

export function inspectImageBinary(buf: Buffer, decodePixels = true): BinaryInspectionReport {
  if (buf.length > IMAGE_LIMITS.maxFileBytes) {
    return {
      ok: false,
      errorCode: 'LIMIT_EXCEEDED',
      errorMessage: `文件体积 ${(buf.length / (1024 * 1024)).toFixed(2)} MiB 超过安全上限 (${IMAGE_LIMITS.maxFileBytes / (1024 * 1024)} MiB)`,
      format: 'unknown',
      fileBytes: buf.length,
      width: 0,
      height: 0,
      colorEncoding: 'limit-exceeded',
      chunkTypes: [],
      hasC2paContainer: false,
      metadataKeys: [],
      workflowIndicators: [],
      transparency: emptyTransparency('limit-exceeded'),
    };
  }
  const fmt = detectImageFormat(buf);
  if (fmt === 'png') return inspectPng(buf, decodePixels);
  if (fmt === 'jpeg') return inspectJpeg(buf);
  if (fmt === 'webp') return inspectWebp(buf);
  return {
    ok: false,
    errorCode: 'UNSUPPORTED_FORMAT',
    errorMessage: '不支持的图像魔数格式（仅支持 PNG / JPEG / WebP）',
    format: 'unknown',
    fileBytes: buf.length,
    width: 0,
    height: 0,
    colorEncoding: 'unknown',
    chunkTypes: [],
    hasC2paContainer: false,
    metadataKeys: [],
    workflowIndicators: [],
    transparency: emptyTransparency('unknown'),
  };
}

function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max <= 1e-6 ? 0 : d / max;
  return { h, s, v: max };
}

function matchColorHue(hue: number): ColorSwatch['id'] | null {
  for (const sw of EIGHT_COLOR_PALETTE) {
    if (sw.hueMin > sw.hueMax) {
      if (hue >= sw.hueMin || hue <= sw.hueMax) return sw.id;
    } else if (hue >= sw.hueMin && hue <= sw.hueMax) {
      return sw.id;
    }
  }
  return null;
}

export interface QuadrantSampleResult {
  quadrant: 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
  expected: ColorSwatch['id'];
  detected: ColorSwatch['id'] | 'indeterminate';
  matched: boolean;
  saturatedCoveragePct: number;
}

/**
 * Evaluates a 2x2 separated color-tile challenge directly from decoded RGBA pixels:
 * counts ONLY visible (alpha >= 200) and high-saturation (s >= 0.42, v >= 0.25) pixels.
 */
export function evaluateQuadrantTiles(
  decoded: DecodedRgbaImage,
  expected: Record<'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight', ColorSwatch['id']>,
): QuadrantSampleResult[] {
  const { width, height, rgba } = decoded;
  const midX = Math.floor(width / 2);
  const midY = Math.floor(height / 2);
  const padX = Math.floor(width * 0.04);
  const padY = Math.floor(height * 0.04);

  const regions: Array<{
    q: 'topLeft' | 'topRight' | 'bottomLeft' | 'bottomRight';
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }> = [
    { q: 'topLeft', x0: padX, y0: padY, x1: midX - padX, y1: midY - padY },
    { q: 'topRight', x0: midX + padX, y0: padY, x1: width - padX, y1: midY - padY },
    { q: 'bottomLeft', x0: padX, y0: midY + padY, x1: midX - padX, y1: height - padY },
    { q: 'bottomRight', x0: midX + padX, y0: midY + padY, x1: width - padX, y1: height - padY },
  ];

  const step = Math.max(1, Math.floor(Math.min(width, height) / 256));
  return regions.map(({ q, x0, y0, x1, y1 }) => {
    const votes = new Map<ColorSwatch['id'], number>();
    let totalSampled = 0;
    let satHits = 0;

    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        totalSampled++;
        const i = (y * width + x) * 4;
        if (rgba[i + 3] < 200) continue;
        const { h, s, v } = rgbToHsv(rgba[i], rgba[i + 1], rgba[i + 2]);
        if (s < 0.42 || v < 0.25) continue;
        const cls = matchColorHue(h);
        if (cls) {
          satHits++;
          votes.set(cls, (votes.get(cls) ?? 0) + 1);
        }
      }
    }

    const covPct = totalSampled > 0 ? Number(((satHits / totalSampled) * 100).toFixed(2)) : 0;
    let bestId: ColorSwatch['id'] | 'indeterminate' = 'indeterminate';
    let bestVotes = 0;
    for (const [id, cnt] of votes.entries()) {
      if (cnt > bestVotes) {
        bestVotes = cnt;
        bestId = id;
      }
    }
    // Require at least 4% saturated visible coverage & dominant majority (>= 55%) to avoid noise
    if (covPct < 4 || (satHits > 0 && bestVotes / satHits < 0.55)) {
      bestId = 'indeterminate';
    }
    return {
      quadrant: q,
      expected: expected[q],
      detected: bestId,
      matched: bestId === expected[q],
      saturatedCoveragePct: covPct,
    };
  });
}

export interface EditFidelityMetrics {
  dimensionsMatch: boolean;
  inputSize: string;
  outputSize: string;
  unmodifiedPassThrough: boolean;
  exactOuterMatch: boolean;
  outerPsnrDb: number | null; // null when exactOuterMatch=true or dimensions mismatch (never Infinity in JSON!)
  transitionBandMeanDiff: number | null;
  centerChangedPct: number;
  centerTargetMatched: boolean;
  centerDetectedColor: ColorSwatch['id'] | 'indeterminate';
}

export function evaluateEditMaskFidelity(
  inputImg: DecodedRgbaImage,
  outputImg: DecodedRgbaImage,
  maskBox: { x0: number; y0: number; x1: number; y1: number },
  expectedCenterColor: ColorSwatch['id'],
): EditFidelityMetrics {
  const inputSize = `${inputImg.width}x${inputImg.height}`;
  const outputSize = `${outputImg.width}x${outputImg.height}`;
  if (inputImg.width !== outputImg.width || inputImg.height !== outputImg.height) {
    return {
      dimensionsMatch: false,
      inputSize,
      outputSize,
      unmodifiedPassThrough: false,
      exactOuterMatch: false,
      outerPsnrDb: null,
      transitionBandMeanDiff: null,
      centerChangedPct: 0,
      centerTargetMatched: false,
      centerDetectedColor: 'indeterminate',
    };
  }

  const { width, height } = inputImg;
  const band = Math.max(4, Math.floor(width * 0.02));
  let outerSqErr = 0;
  let outerCount = 0;
  let bandDiffSum = 0;
  let bandCount = 0;
  let centerChanged = 0;
  let centerTotal = 0;
  const centerVotes = new Map<ColorSwatch['id'], number>();
  let centerSatHits = 0;
  let allZeroDiff = true;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const dr = inputImg.rgba[i] - outputImg.rgba[i];
      const dg = inputImg.rgba[i + 1] - outputImg.rgba[i + 1];
      const db = inputImg.rgba[i + 2] - outputImg.rgba[i + 2];
      const absDiff = (Math.abs(dr) + Math.abs(dg) + Math.abs(db)) / 3;
      if (absDiff > 0) allZeroDiff = false;

      const inInner = x >= maskBox.x0 && x < maskBox.x1 && y >= maskBox.y0 && y < maskBox.y1;
      const inOuterMargin =
        x < maskBox.x0 - band || x >= maskBox.x1 + band || y < maskBox.y0 - band || y >= maskBox.y1 + band;

      if (inInner) {
        centerTotal++;
        if (absDiff >= 18) centerChanged++;
        if (outputImg.rgba[i + 3] >= 200) {
          const { h, s, v } = rgbToHsv(outputImg.rgba[i], outputImg.rgba[i + 1], outputImg.rgba[i + 2]);
          if (s >= 0.42 && v >= 0.25) {
            const c = matchColorHue(h);
            if (c) {
              centerSatHits++;
              centerVotes.set(c, (centerVotes.get(c) ?? 0) + 1);
            }
          }
        }
      } else if (inOuterMargin) {
        outerCount++;
        outerSqErr += (dr * dr + dg * dg + db * db) / 3;
      } else {
        bandCount++;
        bandDiffSum += absDiff;
      }
    }
  }

  const outerMse = outerCount > 0 ? outerSqErr / outerCount : 0;
  const exactOuterMatch = outerMse < 1e-9;
  const outerPsnrDb = exactOuterMatch ? null : Number((10 * Math.log10((255 * 255) / outerMse)).toFixed(2));
  const transitionBandMeanDiff = bandCount > 0 ? Number((bandDiffSum / bandCount).toFixed(2)) : null;
  const centerChangedPct = centerTotal > 0 ? Number(((centerChanged / centerTotal) * 100).toFixed(2)) : 0;

  let centerDetected: ColorSwatch['id'] | 'indeterminate' = 'indeterminate';
  let best = 0;
  for (const [k, cnt] of centerVotes.entries()) {
    if (cnt > best) {
      best = cnt;
      centerDetected = k;
    }
  }
  if (centerSatHits < centerTotal * 0.08 || (centerSatHits > 0 && best / centerSatHits < 0.5)) {
    centerDetected = 'indeterminate';
  }

  return {
    dimensionsMatch: true,
    inputSize,
    outputSize,
    unmodifiedPassThrough: allZeroDiff || centerChangedPct < 2.0,
    exactOuterMatch,
    outerPsnrDb,
    transitionBandMeanDiff,
    centerChangedPct,
    centerTargetMatched: centerDetected === expectedCenterColor && centerChangedPct >= 15,
    centerDetectedColor: centerDetected,
  };
}
