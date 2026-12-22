import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectImageFormat } from './binary-inspector';
import BUNDLED_TRUST_LIST from './trust-lists.json';

const MAX_CBOR_DEPTH = 32;

interface TrustAnchor {
  id: string;
  vendor: string;
  organization?: string;
  commonName: string;
  spkiSha256: string;
  pem?: string;
  leafOrgMatch?: string;
}

interface CompiledAnchor extends TrustAnchor {
  cert?: crypto.X509Certificate;
}

interface TrustListSnapshot {
  version: string;
  updatedAt: string;
  notes: string;
  signerAnchors: TrustAnchor[];
  tsaAnchors: TrustAnchor[];
}

export interface C2paCertSummary {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  keyType: string;
  spkiSha256: string;
}

export type C2paFailureReason =
  | 'NO_CREDENTIALS'
  | 'CONTAINER_PARSE_ERROR'
  | 'LIMIT_EXCEEDED'
  | 'UNSUPPORTED_ALGORITHM'
  | 'SIGNATURE_INVALID'
  | 'ASSERTION_HASH_MISMATCH'
  | 'FILE_BINDING_MISMATCH'
  | 'CERT_CHAIN_BROKEN'
  | 'UNKNOWN_TRUST_ROOT';

export interface C2paVerificationReport {
  hasContainer: boolean;
  activeManifestLabel: string | null;
  coseAlgorithm: string | null;
  signatureCryptographicallyValid: boolean;
  assertionHashesValid: boolean;
  fileBindingValid: boolean;
  certChainCryptographicallyValid: boolean;
  signerTrustedRoot: boolean;
  tsaChainValid: boolean;
  tsaTrustedRoot: boolean;
  trustedVendor: string | null;
  claimGenerator: string | null;
  softwareAgent: string | null;
  actions: string[];
  assertedActionTimeUtc: string | null; // Self-asserted time in c2pa.actions (NOT TSA-attested)
  assertedFreshnessSec: number | null;
  tsaTimestampUtc: string | null; // RFC 3161 TSTInfo GeneralizedTime from sigTst
  tsaFreshnessSec: number | null;
  modelSpecificity: 'family-only' | 'exact-model' | 'unknown';
  trustListVersion: string;
  verifiedAtUtc: string;
  revocationStatus: 'offline-not-checked';
  certificates: C2paCertSummary[];
  failureReasons: C2paFailureReason[];
  detailNotes: string[];
}

let cachedTrustList: TrustListSnapshot | null = null;
let compiledSignerAnchors: CompiledAnchor[] | null = null;
let compiledTsaAnchors: CompiledAnchor[] | null = null;

function compileAnchors(list: TrustAnchor[]): CompiledAnchor[] {
  return list.map((a) => {
    let cert: crypto.X509Certificate | undefined;
    if (a.pem) {
      try {
        cert = new crypto.X509Certificate(a.pem);
      } catch {
        cert = undefined;
      }
    }
    return { ...a, cert };
  });
}

function getCompiledAnchors(): { signers: CompiledAnchor[]; tsas: CompiledAnchor[] } {
  const tl = loadTrustListSnapshot();
  if (!compiledSignerAnchors) compiledSignerAnchors = compileAnchors(tl.signerAnchors);
  if (!compiledTsaAnchors) compiledTsaAnchors = compileAnchors(tl.tsaAnchors);
  return { signers: compiledSignerAnchors, tsas: compiledTsaAnchors };
}

function matchChainAgainstAnchors(chain: crypto.X509Certificate[], anchors: CompiledAnchor[]): CompiledAnchor | null {
  if (chain.length === 0) return null;
  const chainSpkis = new Set(chain.map(spkiFingerprint));
  // 1. Direct SPKI match (e.g. ICA or root already in chain)
  const direct = anchors.find((a) => chainSpkis.has(a.spkiSha256));
  if (direct) return direct;
  // 2. Cryptographic parent-root signature check (e.g. ICA in chain signed by official C2PA Root CA in trust list!)
  for (let i = chain.length - 1; i >= 0; i--) {
    const cert = chain[i];
    for (const anchor of anchors) {
      if (!anchor.cert) continue;
      try {
        if (cert.verify(anchor.cert.publicKey)) {
          return anchor;
        }
      } catch {
        // key algorithm mismatch (e.g. RSA vs EC) -> continue
      }
    }
  }
  return null;
}

function normalizeLeafVendor(leaf: crypto.X509Certificate, fallbackVendor: string): string {
  const s = leaf.subject;
  if (/OpenAI/i.test(s)) return 'OpenAI';
  if (/Google/i.test(s)) return 'Google';
  if (/Adobe/i.test(s)) return 'Adobe';
  if (/Black Forest Labs/i.test(s)) return 'Black Forest Labs';
  if (/Microsoft/i.test(s)) return 'Microsoft';
  if (/Sony/i.test(s)) return 'Sony';
  if (/Leica/i.test(s)) return 'Leica';
  if (/Nikon/i.test(s)) return 'Nikon';
  const orgMatch = s.match(/O=([^\n]+)/);
  if (orgMatch) return orgMatch[1].replace(/\\,/g, ',').trim();
  return fallbackVendor;
}

export function loadTrustListSnapshot(): TrustListSnapshot {
  if (cachedTrustList) return cachedTrustList;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sea = require('node:sea') as { isSea?: () => boolean; getAsset?: (k: string, enc: 'utf8') => string };
    if (typeof sea?.isSea === 'function' && sea.isSea() && typeof sea.getAsset === 'function') {
      cachedTrustList = JSON.parse(sea.getAsset('trust-lists.json', 'utf8')) as TrustListSnapshot;
      return cachedTrustList;
    }
  } catch {
    // fallback to disk
  }
  const candidates = [
    path.resolve(__dirname, 'trust-lists.json'),
    path.resolve(process.cwd(), 'src', 'image', 'trust-lists.json'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      cachedTrustList = JSON.parse(fs.readFileSync(p, 'utf8')) as TrustListSnapshot;
      return cachedTrustList;
    }
  }
  cachedTrustList = BUNDLED_TRUST_LIST as TrustListSnapshot;
  return cachedTrustList;
}

// ---------------- RFC 8949 Zero-Dependency CBOR Decoder + Minimal Encoder ----------------

interface CborTagged {
  __cborTag: number;
  value: unknown;
}

function decodeCbor(buf: Buffer, startOffset = 0): { value: unknown; nextOffset: number } {
  let offset = startOffset;

  const readUint = (ai: number): number => {
    if (ai < 24) return ai;
    if (ai === 24) {
      const v = buf[offset];
      offset += 1;
      return v;
    }
    if (ai === 25) {
      const v = buf.readUInt16BE(offset);
      offset += 2;
      return v;
    }
    if (ai === 26) {
      const v = buf.readUInt32BE(offset);
      offset += 4;
      return v;
    }
    if (ai === 27) {
      const v = Number(buf.readBigUInt64BE(offset));
      offset += 8;
      return v;
    }
    throw new Error(`Unsupported CBOR additional info ${ai}`);
  };

  const readItem = (depth: number): unknown => {
    if (depth > MAX_CBOR_DEPTH) throw new Error('CBOR_DEPTH_LIMIT');
    if (offset >= buf.length) throw new Error('CBOR_TRUNCATED');
    const head = buf[offset++];
    const major = head >> 5;
    const ai = head & 0x1f;

    if (major === 0) return readUint(ai);
    if (major === 1) return -1 - readUint(ai);
    if (major === 2) {
      if (ai === 31) {
        const parts: Buffer[] = [];
        while (offset < buf.length && buf[offset] !== 0xff) {
          parts.push(readItem(depth + 1) as Buffer);
        }
        offset++;
        return Buffer.concat(parts);
      }
      const len = readUint(ai);
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      return slice;
    }
    if (major === 3) {
      if (ai === 31) {
        let s = '';
        while (offset < buf.length && buf[offset] !== 0xff) {
          s += String(readItem(depth + 1));
        }
        offset++;
        return s;
      }
      const len = readUint(ai);
      const str = buf.subarray(offset, offset + len).toString('utf8');
      offset += len;
      return str;
    }
    if (major === 4) {
      const arr: unknown[] = [];
      if (ai === 31) {
        while (offset < buf.length && buf[offset] !== 0xff) arr.push(readItem(depth + 1));
        offset++;
        return arr;
      }
      const len = readUint(ai);
      for (let i = 0; i < len; i++) arr.push(readItem(depth + 1));
      return arr;
    }
    if (major === 5) {
      const map = new Map<unknown, unknown>();
      if (ai === 31) {
        while (offset < buf.length && buf[offset] !== 0xff) {
          const k = readItem(depth + 1);
          const v = readItem(depth + 1);
          map.set(k, v);
        }
        offset++;
        return map;
      }
      const len = readUint(ai);
      for (let i = 0; i < len; i++) {
        const k = readItem(depth + 1);
        const v = readItem(depth + 1);
        map.set(k, v);
      }
      return map;
    }
    if (major === 6) {
      const tag = readUint(ai);
      const val = readItem(depth + 1);
      return { __cborTag: tag, value: val } as CborTagged;
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
      if (ai === 24) {
        offset += 1;
        return null;
      }
      if (ai === 25) {
        offset += 2;
        return 0;
      }
      if (ai === 26) {
        const v = buf.readFloatBE(offset);
        offset += 4;
        return v;
      }
      if (ai === 27) {
        const v = buf.readDoubleBE(offset);
        offset += 8;
        return v;
      }
    }
    throw new Error(`Unsupported CBOR major=${major} ai=${ai}`);
  };

  const value = readItem(0);
  return { value, nextOffset: offset };
}

function encodeCborHead(major: number, len: number): Buffer {
  const m = major << 5;
  if (len < 24) return Buffer.from([m | len]);
  if (len <= 0xff) return Buffer.from([m | 24, len]);
  if (len <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = m | 25;
    b.writeUInt16BE(len, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = m | 26;
  b.writeUInt32BE(len, 1);
  return b;
}

function encodeCborItem(val: unknown): Buffer {
  if (typeof val === 'string') {
    const b = Buffer.from(val, 'utf8');
    return Buffer.concat([encodeCborHead(3, b.length), b]);
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    const b = Buffer.from(val);
    return Buffer.concat([encodeCborHead(2, b.length), b]);
  }
  if (Array.isArray(val)) {
    return Buffer.concat([encodeCborHead(4, val.length), ...val.map(encodeCborItem)]);
  }
  throw new Error('Unsupported CBOR encode type');
}

function mapGet(m: unknown, key: string | number): unknown {
  if (m instanceof Map) return m.get(key);
  if (m && typeof m === 'object') return (m as Record<string, unknown>)[String(key)];
  return undefined;
}

// ---------------- ISO/IEC 19566-5 JUMBF Box Parser ----------------

interface JumbfBox {
  type: string;
  start: number;
  end: number;
  headerLen: number;
  uuid?: string;
  label?: string;
  children?: JumbfBox[];
  rawBox: Buffer;
  content: Buffer;
}

function parseJumbfBoxes(buf: Buffer, start = 0, end = buf.length, depth = 0): JumbfBox[] {
  if (depth > 12) return [];
  const boxes: JumbfBox[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let sz = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    let hdr = 8;
    if (sz === 1 && pos + 16 <= end) {
      sz = Number(buf.readBigUInt64BE(pos + 8));
      hdr = 16;
    }
    if (sz === 0) sz = end - pos;
    if (sz < hdr || pos + sz > end) break;

    const rawBox = buf.subarray(pos, pos + sz);
    const content = buf.subarray(pos + hdr, pos + sz);
    const item: JumbfBox = { type, start: pos, end: pos + sz, headerLen: hdr, rawBox, content };

    if (type === 'jumb') {
      item.children = parseJumbfBoxes(buf, pos + hdr, pos + sz, depth + 1);
      const desc = item.children.find((c) => c.type === 'jumd');
      if (desc) {
        item.uuid = desc.uuid;
        item.label = desc.label;
      }
    } else if (type === 'jumd' && content.length >= 17) {
      item.uuid = content.subarray(0, 16).toString('hex');
      const toggles = content[16];
      if (toggles & 0x02) {
        const z = content.indexOf(0, 17);
        if (z > 17) item.label = content.subarray(17, z).toString('utf8');
      }
    }
    boxes.push(item);
    pos += sz;
  }
  return boxes;
}

function extractRawC2paContainer(fileBuf: Buffer): { container: Buffer; exclusionsDefault: Array<{ start: number; length: number }> } | null {
  const fmt = detectImageFormat(fileBuf);
  if (fmt === 'png') {
    let off = 8;
    while (off + 12 <= fileBuf.length) {
      const len = fileBuf.readUInt32BE(off);
      const type = fileBuf.subarray(off + 4, off + 8).toString('ascii');
      if (off + 12 + len > fileBuf.length) break;
      if (type === 'caBX' || type === 'c2pa' || type === 'jumb') {
        return {
          container: fileBuf.subarray(off + 8, off + 8 + len),
          exclusionsDefault: [{ start: off, length: 12 + len }],
        };
      }
      off += 12 + len;
    }
    return null;
  }

  if (fmt === 'jpeg') {
    let off = 2;
    const byInstance = new Map<number, Array<{ seq: number; body: Buffer; start: number; totalLen: number }>>();
    const allExclusions: Array<{ start: number; length: number }> = [];
    while (off + 4 <= fileBuf.length) {
      if (fileBuf[off] !== 0xff) break;
      const marker = fileBuf[off + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = fileBuf.readUInt16BE(off + 2);
      if (segLen < 2 || off + 2 + segLen > fileBuf.length) break;
      if (marker === 0xeb && segLen >= 18) {
        const body = fileBuf.subarray(off + 4, off + 2 + segLen);
        if (body.subarray(0, 2).toString('ascii') === 'JP') {
          const en = body.readUInt16BE(2);
          const seq = body.readUInt32BE(4);
          const list = byInstance.get(en) ?? [];
          list.push({ seq, body, start: off, totalLen: 2 + segLen });
          byInstance.set(en, list);
          allExclusions.push({ start: off, length: 2 + segLen });
        }
      }
      off += 2 + segLen;
    }
    // Reassemble ISO/IEC 19566-5 JPEG XT multi-segment JUMBF box:
    // Segment 1 keeps LBox+TBox (offset 8); continuation segments repeat LBox+TBox (strip 16B or 24B if XLBox=1).
    for (const segs of byInstance.values()) {
      segs.sort((a, b) => a.seq - b.seq);
      const parts: Buffer[] = [];
      for (let i = 0; i < segs.length; i++) {
        const b = segs[i].body;
        if (i === 0) {
          parts.push(b.subarray(8));
        } else {
          const lbox = b.readUInt32BE(8);
          const skip = lbox === 1 ? 24 : 16;
          parts.push(b.subarray(Math.min(skip, b.length)));
        }
      }
      const assembled = Buffer.concat(parts);
      if (assembled.length >= 24 && assembled.subarray(4, 8).toString('ascii') === 'jumb') {
        return {
          container: assembled,
          exclusionsDefault: allExclusions,
        };
      }
    }
    return null;
  }

  if (fmt === 'webp') {
    let off = 12;
    while (off + 8 <= fileBuf.length) {
      const fourcc = fileBuf.subarray(off, off + 4).toString('ascii');
      const len = fileBuf.readUInt32LE(off + 4);
      const pad = len % 2;
      if (fourcc === 'C2PA') {
        return {
          container: fileBuf.subarray(off + 8, Math.min(fileBuf.length, off + 8 + len)),
          exclusionsDefault: [{ start: off, length: 8 + len + pad }],
        };
      }
      off += 8 + len + pad;
    }
  }
  return null;
}

function spkiFingerprint(cert: crypto.X509Certificate): string {
  const der = cert.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function parseCoseAlgorithm(algId: number): {
  name: string;
  nodeAlg: string | null;
  padding?: number;
  saltLength?: number;
  dsaEncoding?: 'ieee-p1363';
} | null {
  switch (algId) {
    case -37:
      return { name: 'PS256', nodeAlg: 'sha256', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
    case -38:
      return { name: 'PS384', nodeAlg: 'sha384', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 };
    case -39:
      return { name: 'PS512', nodeAlg: 'sha512', padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 };
    case -7:
      return { name: 'ES256', nodeAlg: 'sha256', dsaEncoding: 'ieee-p1363' };
    case -35:
      return { name: 'ES384', nodeAlg: 'sha384', dsaEncoding: 'ieee-p1363' };
    case -36:
      return { name: 'ES512', nodeAlg: 'sha512', dsaEncoding: 'ieee-p1363' };
    case -8:
      return { name: 'EdDSA', nodeAlg: null };
    default:
      return null;
  }
}

function hashFileWithExclusions(
  fileBuf: Buffer,
  exclusions: Array<{ start: number; length: number }>,
  alg: string,
): Buffer {
  const sorted = [...exclusions]
    .filter((e) => e.length > 0 && e.start >= 0)
    .sort((a, b) => a.start - b.start);
  const hash = crypto.createHash(alg);
  let cursor = 0;
  for (const ex of sorted) {
    if (ex.start > cursor) {
      hash.update(fileBuf.subarray(cursor, Math.min(ex.start, fileBuf.length)));
    }
    cursor = Math.max(cursor, Math.min(fileBuf.length, ex.start + ex.length));
  }
  if (cursor < fileBuf.length) {
    hash.update(fileBuf.subarray(cursor));
  }
  return hash.digest();
}

export function verifyC2paManifest(fileBuf: Buffer, referenceTimeMs?: number): C2paVerificationReport {
  const trustList = loadTrustListSnapshot();
  const verifiedAtUtc = new Date().toISOString();

  const base: C2paVerificationReport = {
    hasContainer: false,
    activeManifestLabel: null,
    coseAlgorithm: null,
    signatureCryptographicallyValid: false,
    assertionHashesValid: false,
    fileBindingValid: false,
    certChainCryptographicallyValid: false,
    signerTrustedRoot: false,
    tsaChainValid: false,
    tsaTrustedRoot: false,
    trustedVendor: null,
    claimGenerator: null,
    softwareAgent: null,
    actions: [],
    assertedActionTimeUtc: null,
    assertedFreshnessSec: null,
    tsaTimestampUtc: null,
    tsaFreshnessSec: null,
    modelSpecificity: 'unknown',
    trustListVersion: trustList.version,
    verifiedAtUtc,
    revocationStatus: 'offline-not-checked',
    certificates: [],
    failureReasons: [],
    detailNotes: [],
  };

  const extracted = extractRawC2paContainer(fileBuf);
  if (!extracted) {
    base.failureReasons.push('NO_CREDENTIALS');
    base.detailNotes.push('文件未包含 C2PA / JUMBF 加密凭证容器');
    return base;
  }
  base.hasContainer = true;

  try {
    const topBoxes = parseJumbfBoxes(extracted.container);
    const storeBox = topBoxes.find((b) => b.type === 'jumb' && (b.label === 'c2pa' || b.uuid?.startsWith('63327061')));
    const manifestBoxes = (storeBox?.children ?? topBoxes).filter(
      (b) => b.type === 'jumb' && (b.uuid?.startsWith('63326d61') || (b.label || '').startsWith('urn:')),
    );
    if (manifestBoxes.length === 0) {
      base.failureReasons.push('CONTAINER_PARSE_ERROR');
      base.detailNotes.push('存在 JUMBF 容器但未找到有效 Active Manifest (c2ma)');
      return base;
    }

    // Per C2PA 2.2 spec: strictly verify the ACTIVE (last) manifest, never older ingredients
    const activeManifest = manifestBoxes[manifestBoxes.length - 1];
    base.activeManifestLabel = activeManifest.label ?? 'active-manifest';
    const children = activeManifest.children ?? [];

    const assertionsBox = children.find((c) => c.type === 'jumb' && (c.label === 'c2pa.assertions' || c.uuid?.startsWith('63326173')));
    const claimBox = children.find((c) => c.type === 'jumb' && (c.label === 'c2pa.claim.v2' || c.label === 'c2pa.claim' || c.uuid?.startsWith('6332636c')));
    const sigBox = children.find((c) => c.type === 'jumb' && (c.label === 'c2pa.signature' || c.uuid?.startsWith('63326373')));

    if (!claimBox || !sigBox || !assertionsBox) {
      base.failureReasons.push('CONTAINER_PARSE_ERROR');
      base.detailNotes.push('Active Manifest 缺少必要的 assertions / claim / signature 子箱');
      return base;
    }

    const claimCborBox = claimBox.children?.find((c) => c.type === 'cbor');
    const sigCborBox = sigBox.children?.find((c) => c.type === 'cbor');
    if (!claimCborBox || !sigCborBox) {
      base.failureReasons.push('CONTAINER_PARSE_ERROR');
      return base;
    }

    // 1. Decode Claim CBOR (supports both C2PA 1.x array and C2PA 2.2 map for claim_generator_info)
    const claimObj = decodeCbor(claimCborBox.content).value;
    const genInfo = mapGet(claimObj, 'claim_generator_info');
    if (Array.isArray(genInfo) && genInfo.length > 0) {
      const g0 = genInfo[0];
      const name = String(mapGet(g0, 'name') ?? '');
      const ver = String(mapGet(g0, 'version') ?? '');
      base.claimGenerator = [name, ver].filter(Boolean).join(' ') || null;
    } else if (genInfo && (genInfo instanceof Map || typeof genInfo === 'object')) {
      const name = String(mapGet(genInfo, 'name') ?? '');
      const ver = String(mapGet(genInfo, 'version') ?? mapGet(genInfo, 'specVersion') ?? '');
      base.claimGenerator = [name, ver].filter(Boolean).join(' ') || null;
    } else if (typeof mapGet(claimObj, 'claim_generator') === 'string') {
      base.claimGenerator = String(mapGet(claimObj, 'claim_generator'));
    }

    // 2. Verify Active Manifest Assertion Hashes referenced by Claim
    const assertionChildren = (assertionsBox.children ?? []).filter((c) => c.type === 'jumb');
    const claimAssertions = [
      ...((mapGet(claimObj, 'created_assertions') as unknown[]) ?? []),
      ...((mapGet(claimObj, 'gathered_assertions') as unknown[]) ?? []),
      ...((mapGet(claimObj, 'assertions') as unknown[]) ?? []),
    ];
    const defaultAlg = String(mapGet(claimObj, 'alg') ?? 'sha256').replace('-', '').toLowerCase();
    let assertionChecks = 0;
    let assertionMatched = 0;

    for (const ref of claimAssertions) {
      const url = String(mapGet(ref, 'url') ?? '');
      const expectedHash = mapGet(ref, 'hash');
      if (!url || !Buffer.isBuffer(expectedHash)) continue;
      const label = url.split('/').pop() || '';
      const targetBox = assertionChildren.find((a) => a.label === label);
      if (!targetBox) continue;
      assertionChecks++;
      const refAlg = String(mapGet(ref, 'alg') ?? defaultAlg).replace('-', '').toLowerCase();
      // C2PA 2.2 §15.2 hashes JUMBF superbox content (jumd + child boxes, excluding outer 8-byte jumb header)
      const contentNoJumd = Buffer.concat((targetBox.children ?? []).filter((c) => c.type !== 'jumd').map((c) => c.rawBox));
      const candidates = [
        crypto.createHash(refAlg).update(targetBox.content).digest(),
        crypto.createHash(refAlg).update(contentNoJumd).digest(),
        crypto.createHash(refAlg).update(targetBox.rawBox).digest(),
      ];
      if (candidates.some((d) => d.equals(expectedHash))) {
        assertionMatched++;
      }
    }
    base.assertionHashesValid = assertionChecks > 0 && assertionMatched === assertionChecks;
    if (!base.assertionHashesValid && assertionChecks > 0) {
      base.failureReasons.push('ASSERTION_HASH_MISMATCH');
      base.detailNotes.push(`声明引用断言哈希核验失败 (${assertionMatched}/${assertionChecks})`);
    }

    // 3. Parse c2pa.actions / c2pa.actions.v2 for generator agent & timestamp (unwrapping CBOR tag 0 dates)
    const actionsBox = assertionChildren.find((a) => a.label === 'c2pa.actions.v2' || a.label === 'c2pa.actions');
    const actionsCbor = actionsBox?.children?.find((c) => c.type === 'cbor');
    if (actionsCbor) {
      const actObj = decodeCbor(actionsCbor.content).value;
      const list = mapGet(actObj, 'actions');
      if (Array.isArray(list)) {
        for (const item of list) {
          const actName = String(mapGet(item, 'action') ?? '');
          if (actName) base.actions.push(actName);
          let when = mapGet(item, 'when');
          if (when && typeof when === 'object' && '__cborTag' in (when as CborTagged)) {
            when = (when as CborTagged).value;
          }
          if (typeof when === 'string' && !base.assertedActionTimeUtc) {
            base.assertedActionTimeUtc = when;
          }
          const sw = mapGet(item, 'softwareAgent');
          if (sw) {
            if (typeof sw === 'string') {
              base.softwareAgent = sw;
            } else {
              const nm = String(mapGet(sw, 'name') ?? '');
              const vr = String(mapGet(sw, 'version') ?? '');
              const combined = [nm, vr].filter(Boolean).join(' / ');
              if (combined) base.softwareAgent = combined;
            }
          }
        }
      }
    }

    if (base.assertedActionTimeUtc && referenceTimeMs) {
      const ts = Date.parse(base.assertedActionTimeUtc);
      if (Number.isFinite(ts)) {
        base.assertedFreshnessSec = Math.round((ts - referenceTimeMs) / 1000);
      }
    }

    // Honest model specificity classification
    const agentStr = `${base.softwareAgent || ''} ${base.claimGenerator || ''}`.toLowerCase();
    if (/gpt-image-\d+\.\d+|dall-e-\d|imagen-\d+\.\d+/.test(agentStr)) {
      base.modelSpecificity = 'exact-model';
    } else if (/gpt-image|chatgpt|openai media service|google|imagen|flux/.test(agentStr)) {
      base.modelSpecificity = 'family-only';
    }

    // 4. Verify Hard File Binding (c2pa.hash.data)
    const hashBox = assertionChildren.find((a) => a.label === 'c2pa.hash.data');
    const hashCbor = hashBox?.children?.find((c) => c.type === 'cbor');
    if (hashCbor) {
      const hObj = decodeCbor(hashCbor.content).value;
      const expectedDigest = mapGet(hObj, 'hash');
      const alg = String(mapGet(hObj, 'alg') ?? 'sha256').replace('-', '').toLowerCase();
      const rawExcl = mapGet(hObj, 'exclusions');
      const exclusions: Array<{ start: number; length: number }> = Array.isArray(rawExcl)
        ? rawExcl.map((e) => ({
            start: Number(mapGet(e, 'start') ?? 0),
            length: Number(mapGet(e, 'length') ?? 0),
          }))
        : extracted.exclusionsDefault;

      if (Buffer.isBuffer(expectedDigest)) {
        const computed = hashFileWithExclusions(fileBuf, exclusions, alg);
        base.fileBindingValid = computed.equals(expectedDigest);
        if (!base.fileBindingValid) {
          base.failureReasons.push('FILE_BINDING_MISMATCH');
          base.detailNotes.push(`文件字节 ${alg.toUpperCase()} 摘要与 c2pa.hash.data 不匹配（像素或结构在签章后被篡改）`);
        }
      }
    }

    // 5. Decode COSE_Sign1 & Verify Signature + X.509 Certificate Chain
    let coseDecoded = decodeCbor(sigCborBox.content).value;
    if (coseDecoded && typeof coseDecoded === 'object' && '__cborTag' in (coseDecoded as CborTagged)) {
      coseDecoded = (coseDecoded as CborTagged).value;
    }
    if (!Array.isArray(coseDecoded) || coseDecoded.length < 4) {
      base.failureReasons.push('CONTAINER_PARSE_ERROR');
      return base;
    }

    const protectedBytes = coseDecoded[0] as Buffer;
    const unprotectedMap = coseDecoded[1];
    const sigBytes = coseDecoded[3] as Buffer;
    if (!Buffer.isBuffer(protectedBytes) || !Buffer.isBuffer(sigBytes)) {
      base.failureReasons.push('CONTAINER_PARSE_ERROR');
      return base;
    }

    const protMap = decodeCbor(protectedBytes).value;
    const algId = Number(mapGet(protMap, 1));
    const algSpec = parseCoseAlgorithm(algId);
    if (!algSpec) {
      base.coseAlgorithm = `UNKNOWN(${algId})`;
      base.failureReasons.push('UNSUPPORTED_ALGORITHM');
      base.detailNotes.push(`不支持的 COSE 签名算法 ID=${algId}`);
      return base;
    }
    base.coseAlgorithm = algSpec.name;

    // Extract x5chain (COSE header label 33) from protected or unprotected headers
    const rawChain = mapGet(protMap, 33) ?? mapGet(unprotectedMap, 33);
    const certDers: Buffer[] = Buffer.isBuffer(rawChain)
      ? [rawChain]
      : Array.isArray(rawChain)
        ? rawChain.filter((x): x is Buffer => Buffer.isBuffer(x))
        : [];

    const x509Chain: crypto.X509Certificate[] = [];
    for (const der of certDers) {
      try {
        x509Chain.push(new crypto.X509Certificate(der));
      } catch {
        // ignore malformed cert entry
      }
    }

    // Parse RFC 3161 TSTInfo GeneralizedTime + TSA X.509 certificates from sigTst / sigTst2
    const tsaCerts: crypto.X509Certificate[] = [];
    const TST_INFO_OID = Buffer.from('060b2a864886f70d0109100104', 'hex');
    const parseRfc3161Token = (buf: Buffer) => {
      // 1. Extract RFC 3161 TSTInfo GeneralizedTime (tag 0x18) following id-ct-TSTInfo OID
      const oidIdx = buf.indexOf(TST_INFO_OID);
      if (oidIdx >= 0 && !base.tsaTimestampUtc) {
        const winEnd = Math.min(buf.length - 17, oidIdx + 240);
        for (let i = oidIdx + TST_INFO_OID.length; i < winEnd; i++) {
          if (buf[i] === 0x18 && buf[i + 1] >= 15 && buf[i + 1] <= 25) {
            const rawTime = buf.subarray(i + 2, i + 2 + buf[i + 1]).toString('ascii');
            const m = rawTime.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/);
            if (m) {
              base.tsaTimestampUtc = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] || ''}Z`;
              if (referenceTimeMs) {
                const parsed = Date.parse(base.tsaTimestampUtc);
                if (Number.isFinite(parsed)) {
                  base.tsaFreshnessSec = Math.round((parsed - referenceTimeMs) / 1000);
                }
              }
              break;
            }
          }
        }
      }
      // 2. Extract embedded TSA X.509 certificate chain
      for (let i = 0; i < buf.length - 4; i++) {
        if (buf[i] === 0x30 && buf[i + 1] === 0x82) {
          const derLen = buf.readUInt16BE(i + 2) + 4;
          if (derLen > 200 && derLen < 4000 && i + derLen <= buf.length) {
            try {
              tsaCerts.push(new crypto.X509Certificate(buf.subarray(i, i + derLen)));
              i += derLen - 1;
            } catch {
              // continue
            }
          }
        }
      }
    };
    const sigTst = mapGet(unprotectedMap, 'sigTst') ?? mapGet(unprotectedMap, 'sigTst2');
    if (sigTst) {
      const tstTokens = mapGet(sigTst, 'tstTokens');
      if (Array.isArray(tstTokens)) {
        for (const tok of tstTokens) {
          const val = mapGet(tok, 'val');
          if (Buffer.isBuffer(val)) parseRfc3161Token(val);
        }
      }
    }

    base.certificates = x509Chain.map((c) => ({
      subject: c.subject.replace(/\n/g, ', '),
      issuer: c.issuer.replace(/\n/g, ', '),
      validFrom: c.validFrom,
      validTo: c.validTo,
      keyType: c.publicKey.asymmetricKeyType ?? 'unknown',
      spkiSha256: spkiFingerprint(c),
    }));

    if (x509Chain.length === 0) {
      base.failureReasons.push('CERT_CHAIN_BROKEN');
      return base;
    }

    // Verify COSE_Sign1 detached signature over Sig_structure = ["Signature1", protectedBytes, b"", claimCborBytes]
    const leaf = x509Chain[0];
    const sigStructure = encodeCborItem(['Signature1', protectedBytes, Buffer.alloc(0), claimCborBox.content]);
    const verifyKey: crypto.VerifyKeyObjectInput = {
      key: leaf.publicKey,
      ...(algSpec.padding !== undefined ? { padding: algSpec.padding, saltLength: algSpec.saltLength } : {}),
      ...(algSpec.dsaEncoding ? { dsaEncoding: algSpec.dsaEncoding } : {}),
    };
    base.signatureCryptographicallyValid = crypto.verify(algSpec.nodeAlg, sigStructure, verifyKey, sigBytes);
    if (!base.signatureCryptographicallyValid) {
      base.failureReasons.push('SIGNATURE_INVALID');
      base.detailNotes.push(`COSE_Sign1 (${algSpec.name}) 密码学签名验证失败`);
    }

    // Verify certificate chain parent signatures
    let chainValid = true;
    for (let i = 0; i < x509Chain.length - 1; i++) {
      if (!x509Chain[i].verify(x509Chain[i + 1].publicKey)) {
        chainValid = false;
        break;
      }
    }
    base.certChainCryptographicallyValid = chainValid;
    if (!chainValid) {
      base.failureReasons.push('CERT_CHAIN_BROKEN');
      base.detailNotes.push('X.509 签发证书链父子公钥核验断裂');
    }

    // Separate Signer Trust-List check (direct SPKI or cryptographic parent verification against official C2PA Root CA!)
    const { signers: signerAnchors, tsas: tsaAnchors } = getCompiledAnchors();
    const matchedSignerAnchor = chainValid ? matchChainAgainstAnchors(x509Chain, signerAnchors) : null;
    if (matchedSignerAnchor && chainValid) {
      base.signerTrustedRoot = true;
      base.trustedVendor = normalizeLeafVendor(leaf, matchedSignerAnchor.vendor);
    } else {
      base.failureReasons.push('UNKNOWN_TRUST_ROOT');
      base.detailNotes.push(`签名证书链未命中内置受信列表 (${trustList.version})，签发主体=${leaf.subject.replace(/\n/g, ', ')}`);
    }

    // Separate TSA X.509 chain verification + TSA Trust-List check
    if (tsaCerts.length > 0) {
      let tsaOk = true;
      for (let i = 0; i < tsaCerts.length - 1; i++) {
        if (!tsaCerts[i].verify(tsaCerts[i + 1].publicKey)) {
          tsaOk = false;
          break;
        }
      }
      base.tsaChainValid = tsaOk;
      const matchedTsaAnchor = tsaOk ? matchChainAgainstAnchors(tsaCerts, tsaAnchors) : null;
      base.tsaTrustedRoot = tsaOk && Boolean(matchedTsaAnchor);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    base.failureReasons.push(msg.includes('LIMIT') ? 'LIMIT_EXCEEDED' : 'CONTAINER_PARSE_ERROR');
    base.detailNotes.push(`C2PA 解析异常: ${msg}`);
  }

  return base;
}
