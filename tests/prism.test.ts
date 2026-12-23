import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createGatewayServer } from '../src/http/gateway';
import { buildOpticalChallenge } from '../src/core/raster-png';
import { detectBimodalLatencies, hellingerSimilarity, jensenShannonDivergence } from '../src/core/stats';
import { scrubSecrets, validateEndpointUrl } from '../src/core/net-guard';
import { computeCrc32, inspectImageBinary } from '../src/image/binary-inspector';
import { verifyC2paManifest } from '../src/image/c2pa-verifier';
import { synthesizeImageVerdict } from '../src/image/image-verdict';
import { synthesizeVerdict } from '../src/core/verdict';
import { isExplicitUnsupportedVisionModality } from '../src/checks/optical-captcha';
import { buildCellSpec, canonicalizeCellId, normalizeSingleTokenAnswer } from '../src/fingerprint/battery';
import { loadBundledFingerprintGallery, resolveDeclaredReferenceModel } from '../src/fingerprint/gallery';
import { DEEP_CHECK_SLUGS } from '../src/checks';
import { encodeRgbaPngBuffer, encodeRgbPngBuffer } from '../src/image/image-drivers';
import type { ArenaCompareResult, ImageAuditResult, ImageBlindResult, ProbeOnlyResult, SingleAuditResult } from '../src/types';

process.env.PRISM_SIM_LAB = '1';

async function waitForAuditCompletion<T>(
  baseUrl: string,
  jobId: string,
  token: string,
): Promise<{ events: Array<{ seq: number; type: string }>; result: T; rawSse: string }> {
  const res = await fetch(`${baseUrl}/v1/audits/${jobId}/events`, {
    headers: { 'X-Prism-Token': token },
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const events: Array<{ seq: number; type: string; data: Record<string, unknown> }> = [];
  for (const block of raw.split('\n\n')) {
    const dataLine = block.split('\n').find((l) => l.startsWith('data:'));
    if (!dataLine) continue;
    events.push(JSON.parse(dataLine.slice(5).trim()));
  }
  const doneEv = events.find((e) => e.type === 'completed');
  assert.ok(doneEv, `Expected completed event, got: ${events.map((e) => e.type).join(',')}`);
  return { events, result: doneEv.data.result as T, rawSse: raw };
}

test('1. Optical PNG renderer produces valid PNG with unambiguous glyphs only', () => {
  const ch = buildOpticalChallenge(20261222);
  const buf = Buffer.from(ch.pngBase64, 'base64');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(ch.code.length, 6);
  assert.equal(ch.reversedCode, ch.code.split('').reverse().join(''));
  assert.equal(/[0O1IL2Z5S8B]/.test(ch.code), false);
});

test('2. Statistical detectors catch bimodal pools and compute Hellinger/JSD accurately', () => {
  const bimodal = detectBimodalLatencies([290, 310, 305, 320, 1480, 1540, 1510, 295]);
  assert.equal(bimodal.isBimodal, true);
  assert.ok(bimodal.gapRatio >= 4);

  const unimodal = detectBimodalLatencies([290, 305, 310, 298, 315, 302, 295, 308]);
  assert.equal(unimodal.isBimodal, false);

  const p = { a: 0.8, b: 0.2 };
  const q = { a: 0.78, b: 0.22 };
  const r = { c: 0.9, d: 0.1 };
  assert.ok(hellingerSimilarity(p, q) > 0.95);
  assert.ok(hellingerSimilarity(p, r) < 0.05);
  assert.ok(jensenShannonDivergence(p, q) < 0.01);
  assert.ok(jensenShannonDivergence(p, r) > 0.95);
});

test('3. URL guard blocks cloud metadata SSRF and scrubs API keys cleanly', () => {
  assert.throws(() => validateEndpointUrl('http://169.254.169.254/latest/meta-data/'), /云元数据/);
  assert.throws(() => validateEndpointUrl('ftp://example.com'), /协议/);
  const lan = validateEndpointUrl('http://192.168.1.50:3000/v1/');
  assert.equal(lan.isPrivateNetwork, true);
  assert.equal(lan.normalized, 'http://192.168.1.50:3000/v1');

  const scrubbed = scrubSecrets('Auth failed for sk-secret1234567890 and AIzaSyTestKey123456789012345', ['sk-secret1234567890']);
  assert.equal(scrubbed.includes('sk-secret1234567890'), false);
  assert.equal(scrubbed.includes('AIzaSyTestKey'), false);
});

test('4. Full gateway security + 4 adversarial simulation channels + EventSource replay + zero key leak', async () => {
  const token = crypto.randomBytes(16).toString('hex');
  const gw = await createGatewayServer({
    host: '127.0.0.1',
    port: 0,
    sessionToken: token,
    webRoot: path.resolve(process.cwd(), 'web'),
  });
  const baseUrl = `http://127.0.0.1:${gw.port}`;

  try {
    // 4a. Ping & Meta
    const ping = await fetch(`${baseUrl}/v1/sys/ping`).then((r) => r.json() as Promise<{ ok: boolean; app: string }>);
    assert.equal(ping.ok, true);
    assert.equal(ping.app, 'prism-audit');

    // 4b. CSRF / X-Prism-Token enforcement
    const unauth = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'single' }),
    });
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Prism-Token': token,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ mode: 'single' }),
    });
    assert.equal(badOrigin.status, 403);

    // 4c. Official full-strength deep audit -> Grade S + High Usability + Zero Key Leak
    const secretKey = 'sk-prism-ultra-secret-canary-99887766';
    const startOfficial = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'single',
        depth: 'deep',
        seed: 4242,
        target: {
          label: '官方直连',
          baseUrl: 'sim://official',
          apiKey: secretKey,
          model: 'claude-sonnet-4-6',
          dialect: 'anthropic',
        },
        contextLengths: [32000],
      }),
    });
    assert.equal(startOfficial.status, 202);
    const { jobId: offId } = (await startOfficial.json()) as { jobId: string };
    // Unauthenticated SSE access must be rejected with 401
    const unauthSse = await fetch(`${baseUrl}/v1/audits/${offId}/events`);
    assert.equal(unauthSse.status, 401);
    const offDone = await waitForAuditCompletion<SingleAuditResult>(baseUrl, offId, token);

    assert.equal(offDone.result.verdict.trustGrade, 'S');
    assert.ok(offDone.result.verdict.usabilityScore >= 85);
    assert.equal(offDone.result.checks.length, 10);
    // Verify zero key leak across serialized result and baseline snapshot
    assert.equal(JSON.stringify(offDone.result).includes(secretKey), false);
    assert.equal('baseUrl' in offDone.result.baselineFingerprint, false);
    assert.equal('apiKey' in offDone.result.baselineFingerprint, false);

    // 4d. Spoof DeepSeek claiming Claude -> Hard Veto Grade F!
    const startSpoof = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'single',
        depth: 'quick',
        seed: 4242,
        target: {
          label: '黑中转套壳',
          baseUrl: 'sim://spoof-deepseek',
          apiKey: 'sk-spoof-key-11223344',
          model: 'claude-sonnet-4-6',
          dialect: 'anthropic',
        },
      }),
    });
    const { jobId: spoofId } = (await startSpoof.json()) as { jobId: string };
    const spoofDone = await waitForAuditCompletion<SingleAuditResult>(baseUrl, spoofId, token);
    assert.equal(spoofDone.result.verdict.trustGrade, 'F');
    assert.ok(spoofDone.result.verdict.hardVetoes.length >= 2, 'Expected multiple hard vetoes (sig tamper + vision + tokenizer)');

    // 4e. Throttled Relay (authentic shell, locked low effort + truncated 32K context) -> Good trust, Low usability!
    const startThrottled = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'single',
        depth: 'deep',
        seed: 4242,
        target: {
          label: '锁档截断中转',
          baseUrl: 'sim://throttled-relay',
          apiKey: 'sk-throttle-11223344',
          model: 'claude-sonnet-4-6',
          dialect: 'anthropic',
        },
        contextLengths: [32000],
      }),
    });
    const { jobId: thId } = (await startThrottled.json()) as { jobId: string };
    const thDone = await waitForAuditCompletion<SingleAuditResult>(baseUrl, thId, token);
    assert.ok(thDone.result.verdict.trustGrade === 'S' || thDone.result.verdict.trustGrade === 'A' || thDone.result.verdict.trustGrade === 'B');
    const effCheck = thDone.result.checks.find((c) => c.slug === 'effort-ladder');
    const ctxCheck = thDone.result.checks.find((c) => c.slug === 'context-retention');
    assert.equal(effCheck?.metrics.lockedEffort, true);
    assert.equal(ctxCheck?.metrics.truncatedAny, true);
    assert.ok(thDone.result.verdict.usabilityScore < 72, `Expected low usability score, got ${thDone.result.verdict.usabilityScore}`);

    // 4f. Mixed Pool single-probe verification (cache jitter + bimodal latency)
    const startMixedCache = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'probe',
        probeSlug: 'cache-endurance',
        cacheRounds: 6,
        target: {
          baseUrl: 'sim://mixed-pool',
          apiKey: 'sk-mixed-11223344',
          model: 'claude-sonnet-4-6',
          dialect: 'anthropic',
        },
      }),
    });
    const { jobId: mcId } = (await startMixedCache.json()) as { jobId: string };
    const mcDone = await waitForAuditCompletion<ProbeOnlyResult>(baseUrl, mcId, token);
    assert.equal(mcDone.result.check.metrics.poolRotationJitter, true);

    // 4g. Multi-site Arena & Hellinger DNA Matrix (official vs official = homologous, official vs spoof = heterologous)
    const startArena = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'arena',
        seed: 7777,
        candidates: [
          { label: '官方通道1', baseUrl: 'sim://official', apiKey: 'sk-a11111111', model: 'gpt-5.4', dialect: 'openai-chat' },
          { label: '官方通道2', baseUrl: 'sim://official', apiKey: 'sk-a22222222', model: 'gpt-5.4', dialect: 'openai-chat' },
          { label: '换核黑中转', baseUrl: 'sim://spoof-deepseek', apiKey: 'sk-b33333333', model: 'gpt-5.4', dialect: 'openai-chat' },
        ],
      }),
    });
    assert.equal(startArena.status, 202);
    const { jobId: arenaId } = (await startArena.json()) as { jobId: string };
    const arenaDone = await waitForAuditCompletion<ArenaCompareResult>(baseUrl, arenaId, token);
    assert.equal(arenaDone.result.candidates.length, 3);
    assert.equal(arenaDone.result.similarityMatrix.length, 3);

    const samePair = arenaDone.result.similarityMatrix.find((p) => p.leftIndex === 0 && p.rightIndex === 1);
    const diffPair = arenaDone.result.similarityMatrix.find((p) => p.leftIndex === 0 && p.rightIndex === 2);
    assert.equal(samePair?.verdict, 'homologous');
    assert.equal(diffPair?.verdict, 'heterologous');

    // 4h. Static index.html serves injected session token
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html.includes(token));
    assert.ok(html.includes('棱镜验真'));
  } finally {
    await gw.close();
  }
});

function buildIndexedTrnsPng(w: number, h: number): Buffer {
  // Valid PNG-3 indexed colorType=3 with PLTE (2 colors) + tRNS (index 0 transparent, index 1 opaque)
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(computeCrc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 3; // Indexed
  const plte = Buffer.from([0, 0, 0, 28, 92, 232]); // 0=transparent, 1=cobalt
  const trns = Buffer.from([0, 255]);
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const inCenter = x >= w / 4 && x < (w * 3) / 4 && y >= h / 4 && y < (h * 3) / 4;
      raw[y * (w + 1) + 1 + x] = inCenter ? 1 : 0;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('PLTE', plte),
    chunk('tRNS', trns),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('5. PNG-3 transparency edge cases: blank RGBA, corners-only, legal PLTE+tRNS, fake checkerboard', () => {
  const w = 64;
  const h = 64;

  // 5a. All-transparent blank image
  const blank = encodeRgbaPngBuffer(w, h, new Uint8Array(w * h * 4));
  const rBlank = inspectImageBinary(blank, true);
  assert.equal(rBlank.ok, true);
  assert.equal(rBlank.transparency.isAllTransparent, true);

  // 5b. Corners-only transparent (4 single corner pixels transparent, rest opaque)
  const cornersOnly = new Uint8Array(w * h * 4).fill(255);
  cornersOnly[3] = 0;
  cornersOnly[(w - 1) * 4 + 3] = 0;
  cornersOnly[((h - 1) * w) * 4 + 3] = 0;
  cornersOnly[(h * w - 1) * 4 + 3] = 0;
  const rCorners = inspectImageBinary(encodeRgbaPngBuffer(w, h, cornersOnly), true);
  assert.equal(rCorners.transparency.isCornersOnlyTransparent, true);

  // 5c. Legal indexed palette PLTE + tRNS transparency
  const trnsPng = buildIndexedTrnsPng(w, h);
  const rTrns = inspectImageBinary(trnsPng, true);
  assert.equal(rTrns.ok, true);
  assert.equal(rTrns.transparency.supported, true);
  assert.ok(rTrns.transparency.transparentPct >= 70 && rTrns.transparency.transparentPct <= 80);
  assert.equal(rTrns.transparency.isAllTransparent, false);

  // 5d. Fake gray/white checkerboard painted on opaque RGB
  const chkRgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = ((x >> 3) + (y >> 3)) & 1 ? 250 : 204;
      const i = (y * w + x) * 3;
      chkRgb[i] = v;
      chkRgb[i + 1] = v;
      chkRgb[i + 2] = v;
    }
  }
  const rChk = inspectImageBinary(encodeRgbPngBuffer(w, h, chkRgb), true);
  assert.equal(rChk.transparency.isFakeCheckerboard, true);
});

test('6. C2PA 2.2 multi-segment JPEG verification, tamper/signature/alg guards & optional vendor PNG regression', () => {
  const jpgSamplePath = path.resolve(process.cwd(), 'tests', 'fixtures', 'c2pa_test_ca.jpg');
  assert.equal(fs.existsSync(jpgSamplePath), true, 'Missing bundled open-source fixture tests/fixtures/c2pa_test_ca.jpg');
  const jpgRaw = fs.readFileSync(jpgSamplePath);

  // 6a. Multi-segment JPEG XT APP11 official c2pa-rs public fixture:
  //     COSE PS256 + assertion hashes + file SHA-256 + RFC 3161 TSA pass; test self-signed CA -> UNKNOWN_TRUST_ROOT
  const jpgBin = inspectImageBinary(jpgRaw, false);
  assert.equal(jpgBin.ok, true);
  assert.equal(jpgBin.format, 'jpeg');
  assert.equal(jpgBin.hasC2paContainer, true);
  const jpgC2pa = verifyC2paManifest(jpgRaw);
  assert.equal(jpgC2pa.hasContainer, true);
  assert.equal(jpgC2pa.coseAlgorithm, 'PS256');
  assert.equal(jpgC2pa.signatureCryptographicallyValid, true);
  assert.equal(jpgC2pa.assertionHashesValid, true);
  assert.equal(jpgC2pa.fileBindingValid, true);
  assert.equal(jpgC2pa.tsaTimestampUtc, '2024-08-06T21:53:37Z');
  assert.equal(jpgC2pa.signerTrustedRoot, false);
  assert.ok(jpgC2pa.failureReasons.includes('UNKNOWN_TRUST_ROOT'));

  // 6b. Structurally valid JPEG with 1 altered entropy byte after SOS -> FILE_BINDING_MISMATCH (signature remains valid)
  const tamperedJpg = Buffer.from(jpgRaw);
  const scanProbeOff = tamperedJpg.length - 512;
  tamperedJpg[scanProbeOff] ^= 0x01;
  assert.equal(inspectImageBinary(tamperedJpg, false).ok, true);
  const c2paTampered = verifyC2paManifest(tamperedJpg);
  assert.equal(c2paTampered.signatureCryptographicallyValid, true);
  assert.equal(c2paTampered.fileBindingValid, false);
  assert.ok(c2paTampered.failureReasons.includes('FILE_BINDING_MISMATCH'));

  // 6c. SIGNATURE_INVALID (flip 1 byte inside COSE_Sign1 signature payload while keeping file hash valid)
  const badSigJpg = Buffer.from(jpgRaw);
  const sigBoxOff = badSigJpg.indexOf(Buffer.from('c2pa.signature'));
  assert.ok(sigBoxOff > 0);
  const algOff = badSigJpg.indexOf(Buffer.from([0x01, 0x38, 0x24]), sigBoxOff);
  assert.ok(algOff > sigBoxOff);
  const sigBstrOff = badSigJpg.indexOf(Buffer.from([0xf6, 0x59]), algOff);
  assert.ok(sigBstrOff > algOff);
  badSigJpg[sigBstrOff + 8] ^= 0xff;
  const c2paBadSig = verifyC2paManifest(badSigJpg);
  assert.equal(c2paBadSig.fileBindingValid, true);
  assert.equal(c2paBadSig.signatureCryptographicallyValid, false);
  assert.ok(c2paBadSig.failureReasons.includes('SIGNATURE_INVALID'));

  // 6d. UNSUPPORTED_ALGORITHM (mutate protected COSE alg -37 [0x38 0x24] to unknown -99 [0x38 0x62])
  const badAlgJpg = Buffer.from(jpgRaw);
  badAlgJpg[algOff + 2] = 0x62;
  const c2paBadAlg = verifyC2paManifest(badAlgJpg);
  assert.ok(c2paBadAlg.failureReasons.includes('UNSUPPORTED_ALGORITHM'));

  // 6e. Corrupted structure (truncated JPEG missing EOI & damaged PNG CRC) -> CORRUPTED_STRUCTURE
  const truncatedJpg = jpgRaw.subarray(0, 64);
  const binTrunc = inspectImageBinary(truncatedJpg, false);
  assert.equal(binTrunc.ok, false);
  assert.equal(binTrunc.errorCode, 'CORRUPTED_STRUCTURE');

  const syntheticPng = encodeRgbaPngBuffer(8, 8, new Uint8Array(8 * 8 * 4).fill(255));
  const brokenPng = Buffer.from(syntheticPng);
  brokenPng[brokenPng.length - 16] ^= 0xff;
  const binBadPng = inspectImageBinary(brokenPng, false);
  assert.equal(binBadPng.ok, false);
  assert.equal(binBadPng.errorCode, 'CORRUPTED_STRUCTURE');

  // 6f. Fresh valid family-only C2PA + 0/4 quadrant mismatch -> provenance passes, compliance=0, grade B (no false F or sub-model claim)
  const trustedFamilyC2pa = {
    ...jpgC2pa,
    signerTrustedRoot: true,
    tsaTrustedRoot: true,
    certChainCryptographicallyValid: true,
    trustedVendor: 'OpenAI',
    modelSpecificity: 'family-only' as const,
    failureReasons: [],
  };
  const mismatchVerdict = synthesizeImageVerdict({
    checks: [
      { slug: 'c2pa-crypto', title: 'C2PA', axis: 'provenance', outcome: 'pass', score: 100, durationMs: 1, summary: 'ok', evidence: [], metrics: {} },
      { slug: 'quadrant-layout', title: '色片', axis: 'compliance', outcome: 'fail', score: 0, durationMs: 1, summary: '0/4 mismatch', evidence: [], metrics: {} },
    ],
    c2pa: trustedFamilyC2pa,
    declaredModel: 'gpt-image-1',
    isOffline: false,
    uniqueImages: 1,
  });
  assert.equal(mismatchVerdict.provenanceStatus, 'trusted-family');
  assert.equal(mismatchVerdict.complianceScore, 0);
  assert.equal(mismatchVerdict.trustGrade, 'B');
  assert.ok(mismatchVerdict.modelSpecificityNote.includes('未由凭证独立证实'));

  // 6g. Optional local vendor PNG fixture suite (set PRISM_C2PA_FIXTURES_DIR to run additional real-world PNG fixtures)
  const localFixturesDir = process.env.PRISM_C2PA_FIXTURES_DIR;
  if (localFixturesDir) {
    const pngPath = path.join(localFixturesDir, 'openai_c2pa_sample.png');
    if (fs.existsSync(pngPath)) {
      const raw = fs.readFileSync(pngPath);
      const binOk = inspectImageBinary(raw, true);
      assert.equal(binOk.ok, true);
      assert.equal(binOk.pngCrcValid, true);
      const c2paOk = verifyC2paManifest(raw);
      assert.equal(c2paOk.signatureCryptographicallyValid, true);
      assert.equal(c2paOk.assertionHashesValid, true);
      assert.equal(c2paOk.fileBindingValid, true);
      assert.equal(c2paOk.signerTrustedRoot, true);
      assert.equal(c2paOk.tsaTrustedRoot, true);
      assert.equal(c2paOk.trustedVendor, 'OpenAI');
      assert.equal(c2paOk.modelSpecificity, 'family-only');
      assert.ok(c2paOk.assertedActionTimeUtc && c2paOk.tsaTimestampUtc);
      assert.notEqual(c2paOk.assertedActionTimeUtc, c2paOk.tsaTimestampUtc);

      // Re-encode valid-CRC tampered PNG and check FILE_BINDING_MISMATCH
      assert.ok(binOk.decoded && binOk.c2paOffset !== undefined);
      const modifiedRgba = new Uint8Array(binOk.decoded.rgba);
      modifiedRgba[0] ^= 0x01;
      const cabxLen = raw.readUInt32BE(binOk.c2paOffset);
      const cabxData = raw.subarray(binOk.c2paOffset + 8, binOk.c2paOffset + 8 + cabxLen);
      const tamperedValidPng = encodeRgbaPngBuffer(binOk.width, binOk.height, modifiedRgba, [{ type: 'caBX', data: cabxData }]);
      const c2paPngTampered = verifyC2paManifest(tamperedValidPng);
      assert.equal(c2paPngTampered.fileBindingValid, false);
      assert.ok(c2paPngTampered.failureReasons.includes('FILE_BINDING_MISMATCH'));

      // Recompute caBX CRC after flipping signature tail -> SIGNATURE_INVALID
      const badPngSig = Buffer.from(raw);
      badPngSig[binOk.c2paOffset + 8 + cabxLen - 16] ^= 0xff;
      const newCrc = computeCrc32(badPngSig.subarray(binOk.c2paOffset + 4, binOk.c2paOffset + 8 + cabxLen));
      badPngSig.writeUInt32BE(newCrc, binOk.c2paOffset + 8 + cabxLen);
      assert.ok(verifyC2paManifest(badPngSig).failureReasons.includes('SIGNATURE_INVALID'));
    }
  }
});

test('7. Image Forensics gateway: thrift 1-image, quality ladder, edit pass-through, offline raw binary & vault auth', async () => {
  const token = crypto.randomBytes(16).toString('hex');
  const gw = await createGatewayServer({
    host: '127.0.0.1',
    port: 0,
    sessionToken: token,
    webRoot: path.resolve(process.cwd(), 'web'),
  });
  const baseUrl = `http://127.0.0.1:${gw.port}`;

  try {
    // 7a. Official sim with I4 quality ladder + I6 edit mask
    const startImg = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'image',
        seed: 9001,
        target: { label: '官方绘图', baseUrl: 'sim://official', apiKey: 'sk-img-secret-778899', model: 'gpt-image-1' },
        imageOptions: { includeQualityLadder: true, includeEditMask: true, maxPaidRequests: 3 },
      }),
    });
    assert.equal(startImg.status, 202);
    const { jobId: imgJobId } = (await startImg.json()) as { jobId: string };
    const imgDone = await waitForAuditCompletion<ImageAuditResult>(baseUrl, imgJobId, token);

    assert.equal(imgDone.result.accounting.uniqueImagesGenerated, 3);
    assert.equal(imgDone.result.accounting.upstreamRequestsMade, 3);
    // SSE stream must NOT embed huge base64 images or leak API key
    assert.equal(imgDone.rawSse.includes('data:image/png;base64,'), false);
    assert.equal(imgDone.rawSse.includes('sk-img-secret-778899'), false);

    const qCheck = imgDone.result.checks.find((c) => c.slug === 'quadrant-layout');
    assert.equal(qCheck?.outcome, 'pass');
    assert.equal(qCheck?.score, 100);

    // P0-3: I4 quality-ladder must NOT award a passing quality score solely from latency/token ratio
    const qualCheck = imgDone.result.checks.find((c) => c.slug === 'quality-ladder');
    assert.equal(qualCheck?.score, null);
    // P0-2: Every generated/edited asset must carry independent fileSha256 and c2paSummary
    assert.equal(imgDone.result.assets.length, 3);
    for (const a of imgDone.result.assets) {
      assert.equal(a.fileSha256.length, 64);
      assert.ok(a.c2paSummary);
    }

    const editCheck = imgDone.result.checks.find((c) => c.slug === 'edit-mask-fidelity');
    assert.equal(editCheck?.outcome, 'pass');
    assert.equal(editCheck?.metrics.exactOuterMatch, true);
    assert.equal(editCheck?.metrics.outerPsnrDb, null); // Never Infinity in JSON!

    // 7d. Custom real-work prompt mode (skips synthetic quadrant probe, keeps full C2PA + SHA-256)
    const startWork = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'image',
        seed: 5511,
        target: { label: '日常干活', baseUrl: 'sim://official', apiKey: 'sk-work-key-9999', model: 'gpt-image-1' },
        imageOptions: { customPrompt: '极简电商咖啡包装海报', quality: 'high', unitPrice: 0.45 },
      }),
    });
    assert.equal(startWork.status, 202);
    const { jobId: workId } = (await startWork.json()) as { jobId: string };
    const workDone = await waitForAuditCompletion<ImageAuditResult>(baseUrl, workId, token);
    assert.equal(workDone.result.assets[0].role, 'custom-work');
    assert.equal(workDone.result.assets[0].unitPrice, 0.45);
    assert.equal(workDone.result.checks.some((c) => c.slug === 'quadrant-layout'), false);

    // 7e. Multi-channel shuffled anonymous blind compare (mode: 'image-blind')
    const startBlind = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'image-blind',
        seed: 8822,
        blindPrompt: '高端科技产品透明玻璃棱镜海报',
        blindSize: '1024x1024',
        blindCandidates: [
          { label: '参照站 A', baseUrl: 'sim://official', apiKey: 'sk-blind-a-111111', model: 'gpt-image-1', quality: 'low', unitPrice: 0.3 },
          { label: '待测站 B', baseUrl: 'sim://spoof-fake-checker', apiKey: 'sk-blind-b-222222', model: 'gpt-image-1', quality: 'high', unitPrice: 0.6 },
        ],
      }),
    });
    assert.equal(startBlind.status, 202);
    const { jobId: blindId } = (await startBlind.json()) as { jobId: string };
    const blindDone = await waitForAuditCompletion<ImageBlindResult>(baseUrl, blindId, token);
    assert.equal(blindDone.result.slots.length, 2);
    assert.deepEqual(blindDone.result.slots.map((s) => s.slotCode), ['A', 'B']);
    assert.equal(blindDone.rawSse.includes('sk-blind-a-111111'), false);
    assert.equal(blindDone.rawSse.includes('sk-blind-b-222222'), false);
    assert.ok(blindDone.result.slots.every((s) => s.ok && s.asset && s.asset.fileSha256.length === 64));

    // Vault preview requires X-Prism-Token and returns exact PNG bytes
    const assetId = imgDone.result.assets[0].imageId;
    const unauthImg = await fetch(`${baseUrl}/v1/images/${assetId}`);
    assert.equal(unauthImg.status, 401);
    const authImg = await fetch(`${baseUrl}/v1/images/${assetId}`, { headers: { 'X-Prism-Token': token } });
    assert.equal(authImg.status, 200);
    const dlBuf = Buffer.from(await authImg.arrayBuffer());
    assert.equal(dlBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    // 7b. Spoof fake checkerboard + unmodified pass-through edit
    const startSpoof = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'image',
        seed: 9001,
        target: { label: '假透明换壳', baseUrl: 'sim://spoof-fake-checker', apiKey: 'sk-spoof-img-1234', model: 'gpt-image-1' },
        imageOptions: { includeEditMask: true, maxPaidRequests: 2 },
      }),
    });
    const { jobId: spoofImgId } = (await startSpoof.json()) as { jobId: string };
    const spoofDone = await waitForAuditCompletion<ImageAuditResult>(baseUrl, spoofImgId, token);
    const alphaSp = spoofDone.result.checks.find((c) => c.slug === 'alpha-native');
    const editSp = spoofDone.result.checks.find((c) => c.slug === 'edit-mask-fidelity');
    assert.equal(alphaSp?.outcome, 'fail');
    assert.equal(alphaSp?.metrics.isFakeCheckerboard, true);
    assert.equal(editSp?.outcome, 'fail');
    assert.equal(editSp?.metrics.unmodifiedPassThrough, true);

    // 7c. Offline raw binary route (0 outbound requests, preserves untouched bytes)
    const trnsBuf = buildIndexedTrnsPng(64, 64);
    const offRes = await fetch(`${baseUrl}/v1/image/inspect-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Prism-Token': token, 'X-Prism-Filename': 'trns-sample.png' },
      body: new Uint8Array(trnsBuf),
    });
    assert.equal(offRes.status, 200);
    const offJson = (await offRes.json()) as { ok: boolean; result: ImageAuditResult };
    assert.equal(offJson.ok, true);
    assert.equal(offJson.result.accounting.upstreamRequestsMade, 0);
    assert.equal(offJson.result.verdict.trustGrade, 'UNVERIFIED');
  } finally {
    await gw.close();
  }
});

test('8. Verdict radar omits unmeasured axes (null, never fake 75) & vision veto rejects compat false positives', () => {
  // 8a. Quick-mode checks (no context-retention / cohort-telemetry / cache-endurance) -> unmeasured radar axes MUST be null
  const quickVerdict = synthesizeVerdict(
    [
      { slug: 'crypto-handshake', title: 't', category: 'protocol', outcome: 'pass', score: 95, durationMs: 1, tokensUsed: 10, summary: 'ok', evidence: [], metrics: {} },
      { slug: 'codec-ratio', title: 't', category: 'tokenizer', outcome: 'pass', score: 92, durationMs: 1, tokensUsed: 10, summary: 'ok', evidence: [], metrics: {} },
      { slug: 'logic-forge', title: 't', category: 'reasoning', outcome: 'pass', score: 90, durationMs: 1, tokensUsed: 10, summary: 'ok', evidence: [], metrics: {} },
    ],
    'claude-sonnet-4-6',
  );
  assert.equal(quickVerdict.radar.protocol, 95);
  assert.equal(quickVerdict.radar.tokenizer, 92);
  assert.equal(quickVerdict.radar.reasoning, 90);
  assert.equal(quickVerdict.radar.effort, null);
  assert.equal(quickVerdict.radar.context, null);
  assert.equal(quickVerdict.radar.telemetry, null);

  // 8b. Vision modality veto classifier: generic compat/5xx errors must NOT trigger F-grade veto
  assert.equal(isExplicitUnsupportedVisionModality(400, 'unsupported parameter: temperature'), false);
  assert.equal(isExplicitUnsupportedVisionModality(400, 'unsupported value for stream_options'), false);
  assert.equal(isExplicitUnsupportedVisionModality(400, 'invalid image_url format: missing data prefix'), false);
  assert.equal(isExplicitUnsupportedVisionModality(400, 'unsupported image format: image/webp'), false);
  assert.equal(isExplicitUnsupportedVisionModality(429, 'rate limit exceeded for image requests'), false);
  assert.equal(isExplicitUnsupportedVisionModality(502, 'upstream media gateway error: image timeout'), false);

  // 8c. Explicit model-lacks-vision-modality rejections on 4xx MUST trigger veto
  assert.equal(isExplicitUnsupportedVisionModality(400, 'This model does not support image_url / vision inputs'), true);
  assert.equal(isExplicitUnsupportedVisionModality(400, 'unsupported_modality: vision input rejected'), true);
  assert.equal(isExplicitUnsupportedVisionModality(422, 'Image inputs are not supported by this model'), true);
  assert.equal(isExplicitUnsupportedVisionModality(400, '该模型为纯文本模型，不支持图片输入'), true);
});

test('9. One-Token Behavioral Fingerprint (arXiv:2607.10252): normalizer, strict aliases, JSD match/spoof/uncataloged', async () => {
  // 9a. Bilingual normalizer + <think> stripping
  assert.equal(normalizeSingleTokenAnswer('四十二', buildCellSpec('num100-random:zh')), '42');
  assert.equal(normalizeSingleTokenAnswer('forty-two', buildCellSpec('num100-random:en')), '42');
  assert.equal(normalizeSingleTokenAnswer('<think>maybe 7</think>\n42.', buildCellSpec('num100-random:en')), '42');
  assert.equal(normalizeSingleTokenAnswer('The color is blue.', buildCellSpec('color-random:en')), 'blue');
  assert.equal(normalizeSingleTokenAnswer('正面！', buildCellSpec('coin-flip:zh')), 'heads');
  assert.equal(normalizeSingleTokenAnswer('蓝色', buildCellSpec('color-random:zh')), '蓝');
  assert.equal(normalizeSingleTokenAnswer('150', buildCellSpec('num100-random:en')), null);

  // 9b. Bidirectional Cell ID normalization
  assert.equal(canonicalizeCellId('random-number-1-100:en'), 'num100-random:en');
  assert.equal(canonicalizeCellId('favorite-number:zh'), 'num-favorite:zh');
  assert.equal(canonicalizeCellId('num10-random:zh'), 'num10-random:zh');

  // 9c. Strict canonical model alias resolution (never collapse mini/opus/sonnet tiers)
  const gallery = loadBundledFingerprintGallery();
  assert.ok(gallery.models.length >= 11, 'Expected bundled CC-BY-4.0 gallery to load >=11 models');
  assert.equal(resolveDeclaredReferenceModel('claude-sonnet-4-5', gallery.models)?.model, 'anthropic/claude-sonnet-4.5');
  assert.equal(resolveDeclaredReferenceModel('glm-4.5', gallery.models)?.model, 'z-ai/glm-4.5');
  assert.equal(resolveDeclaredReferenceModel('kimi-k2', gallery.models)?.model, 'moonshotai/kimi-k2');
  assert.equal(resolveDeclaredReferenceModel('gpt-4o-mini', gallery.models)?.model, 'openai/gpt-4o-mini');
  assert.equal(resolveDeclaredReferenceModel('gpt-4o', gallery.models)?.model, 'openai/gpt-4o');
  assert.equal(resolveDeclaredReferenceModel('claude-opus-4-5', gallery.models), null);
  assert.equal(resolveDeclaredReferenceModel('glm-5.5', gallery.models), null);

  // Must NOT auto-run inside DEEP_CHECK_SLUGS (RPM safety)
  assert.equal(DEEP_CHECK_SLUGS.includes('token-fingerprint'), false);

  // 9d. End-to-end gateway probe: MATCH vs SPOOF MISMATCH (identifies deepseek) vs UNCATALOGED
  const token = crypto.randomBytes(16).toString('hex');
  const gw = await createGatewayServer({
    host: '127.0.0.1',
    port: 0,
    sessionToken: token,
    webRoot: path.resolve(process.cwd(), 'web'),
  });
  const baseUrl = `http://127.0.0.1:${gw.port}`;

  try {
    const meta = (await fetch(`${baseUrl}/v1/sys/meta`).then((r) => r.json())) as {
      fingerprintGallery?: { models?: unknown[] };
    };
    assert.ok((meta.fingerprintGallery?.models?.length ?? 0) >= 11);

    // Genuine Claude Sonnet 4.5 -> MATCH
    const rOk = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'probe',
        probeSlug: 'token-fingerprint',
        fpPreset: 'quick',
        seed: 7701,
        target: { label: '官源', baseUrl: 'sim://official', apiKey: 'sk-fp-ok-1234', model: 'claude-sonnet-4-5' },
      }),
    });
    assert.equal(rOk.status, 202);
    const { jobId: idOk } = (await rOk.json()) as { jobId: string };
    const doneOk = await waitForAuditCompletion<ProbeOnlyResult>(baseUrl, idOk, token);
    assert.equal(doneOk.result.check.outcome, 'pass');
    assert.equal(doneOk.result.check.metrics.verdict, 'MATCH');
    assert.equal((doneOk.result.check.metrics.topMatches as Array<{ model: string }>)[0].model, 'anthropic/claude-sonnet-4.5');

    // DeepSeek masquerading as Claude Sonnet 4.5 -> MISMATCH (NOT hard F-veto), Top-1 = deepseek/deepseek-chat
    const rSpoof = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'probe',
        probeSlug: 'token-fingerprint',
        fpPreset: 'quick',
        seed: 7702,
        target: { label: '套壳', baseUrl: 'sim://spoof-deepseek', apiKey: 'sk-fp-bad-1234', model: 'claude-sonnet-4-5' },
      }),
    });
    assert.equal(rSpoof.status, 202);
    const { jobId: idSpoof } = (await rSpoof.json()) as { jobId: string };
    const doneSpoof = await waitForAuditCompletion<ProbeOnlyResult>(baseUrl, idSpoof, token);
    assert.equal(doneSpoof.result.check.outcome, 'fail'); // Never 'veto'
    assert.equal(doneSpoof.result.check.metrics.verdict, 'MISMATCH');
    assert.equal((doneSpoof.result.check.metrics.topMatches as Array<{ model: string }>)[0].model, 'deepseek/deepseek-chat');

    // Uncataloged 2026 model (glm-5.5) -> UNCATALOGED (never false MISMATCH)
    const rUncat = await fetch(`${baseUrl}/v1/audits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Prism-Token': token },
      body: JSON.stringify({
        mode: 'probe',
        probeSlug: 'token-fingerprint',
        fpPreset: 'quick',
        seed: 7703,
        target: { label: '新模型', baseUrl: 'sim://official', apiKey: 'sk-fp-new-1234', model: 'glm-5.5' },
      }),
    });
    assert.equal(rUncat.status, 202);
    const { jobId: idUncat } = (await rUncat.json()) as { jobId: string };
    const doneUncat = await waitForAuditCompletion<ProbeOnlyResult>(baseUrl, idUncat, token);
    assert.equal(doneUncat.result.check.metrics.verdict, 'UNCATALOGED');
    assert.equal(doneUncat.result.check.outcome, 'warn');
  } finally {
    await gw.close();
  }
});
