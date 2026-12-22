import crypto from 'node:crypto';
import type {
  AssetC2paSummary,
  EndpointSpec,
  EvidenceRecord,
  ImageAssetMeta,
  ImageAuditOptions,
  ImageAuditResult,
  ImageBlindCandidateSpec,
  ImageBlindResult,
  ImageBlindSlot,
  ImageCheckReport,
} from '../types';
import { AuditHub } from '../core/job-hub';
import { ImageVault } from '../core/image-vault';
import { validateEndpointUrl } from '../core/net-guard';
import { SeededRng } from '../core/stats';
import {
  EIGHT_COLOR_PALETTE,
  evaluateEditMaskFidelity,
  evaluateQuadrantTiles,
  inspectImageBinary,
  type BinaryInspectionReport,
  type ColorSwatch,
} from './binary-inspector';
import { verifyC2paManifest, type C2paVerificationReport } from './c2pa-verifier';
import { createImageDriver, encodeRgbaPngBuffer } from './image-drivers';
import { synthesizeImageVerdict } from './image-verdict';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function summarizeC2pa(c2pa: C2paVerificationReport): AssetC2paSummary {
  const tampered =
    c2pa.failureReasons.includes('SIGNATURE_INVALID') ||
    c2pa.failureReasons.includes('FILE_BINDING_MISMATCH') ||
    c2pa.failureReasons.includes('ASSERTION_HASH_MISMATCH') ||
    c2pa.failureReasons.includes('CERT_CHAIN_BROKEN');

  const integrityStatus: AssetC2paSummary['integrityStatus'] = !c2pa.hasContainer
    ? 'unsigned'
    : tampered
      ? 'tampered'
      : c2pa.signatureCryptographicallyValid && c2pa.fileBindingValid
        ? 'valid'
        : 'error';

  return {
    hasContainer: c2pa.hasContainer,
    trustedVendor: c2pa.trustedVendor,
    signerTrustedRoot: c2pa.signerTrustedRoot,
    tsaTrustedRoot: c2pa.tsaTrustedRoot,
    integrityStatus,
    coseAlgorithm: c2pa.coseAlgorithm,
    softwareAgent: c2pa.softwareAgent,
    assertedActionTimeUtc: c2pa.assertedActionTimeUtc,
    tsaTimestampUtc: c2pa.tsaTimestampUtc,
    modelSpecificity: c2pa.modelSpecificity,
    failureReasons: c2pa.failureReasons,
  };
}

function buildC2paCheckReport(
  c2pa: C2paVerificationReport,
  bin: BinaryInspectionReport,
  isOffline: boolean,
  durationMs: number,
  roleLabel?: string,
): ImageCheckReport {
  const titlePrefix = roleLabel ? `[${roleLabel}] ` : '';
  const evidence: EvidenceRecord[] = [];
  const tampered =
    c2pa.failureReasons.includes('SIGNATURE_INVALID') ||
    c2pa.failureReasons.includes('FILE_BINDING_MISMATCH') ||
    c2pa.failureReasons.includes('ASSERTION_HASH_MISMATCH') ||
    c2pa.failureReasons.includes('CERT_CHAIN_BROKEN');

  if (!c2pa.hasContainer) {
    evidence.push({
      label: 'C2PA 凭证缺失（证据不足，不直接判定伪造）',
      detail: '文件中未发现 PNG caBX / JPEG APP11 / WebP C2PA 加密容器（开源模型或经 CDN 重压渠道可能不带 C2PA）',
      severity: 'warn',
    });
    return {
      slug: 'c2pa-crypto',
      title: `${titlePrefix}C2PA 密码学签章与防篡改`,
      axis: 'provenance',
      outcome: 'warn',
      score: null,
      durationMs,
      summary: '无内嵌 C2PA 凭证（证据不足，来源无法通过密码学独立证实）',
      evidence,
      metrics: {
        hasContainer: false,
        trustListVersion: c2pa.trustListVersion,
        verifiedAtUtc: c2pa.verifiedAtUtc,
        revocationStatus: c2pa.revocationStatus,
        failureReasons: c2pa.failureReasons,
      },
    };
  }

  evidence.push({
    label: '活动清单与签名算法',
    detail: `Manifest=${c2pa.activeManifestLabel || '-'} · 算法=${c2pa.coseAlgorithm || '-'} · COSE 验签=${c2pa.signatureCryptographicallyValid ? '通过' : '失败'} · 断言引用哈希=${c2pa.assertionHashesValid ? '通过' : '失败'}`,
    severity: c2pa.signatureCryptographicallyValid && c2pa.assertionHashesValid ? 'ok' : 'bad',
  });
  evidence.push({
    label: '文件像素绑定 (c2pa.hash.data)',
    detail: c2pa.fileBindingValid
      ? `SHA-256 排除哈希与 ${bin.fileBytes.toLocaleString()} 字节原图完全吻合（签章后零像素篡改）`
      : '文件 SHA-256 摘要不匹配：像素或文件结构在签章后被改动',
    severity: c2pa.fileBindingValid ? 'ok' : 'bad',
  });
  evidence.push({
    label: '受信根与证书链（Signer 与 TSA 分离）',
    detail: `签名链=${c2pa.certChainCryptographicallyValid ? '通过' : '断裂'} · 签名信任根=${c2pa.signerTrustedRoot ? `命中 ${c2pa.trustedVendor}` : '未命中内置列表'} · TSA 证书链=${c2pa.tsaChainValid ? '通过' : '无/断裂'} · TSA 信任根=${c2pa.tsaTrustedRoot ? '命中' : '未命中/无'} · 列表=${c2pa.trustListVersion} · 撤销=离线未查`,
    severity: c2pa.signerTrustedRoot ? 'ok' : c2pa.certChainCryptographicallyValid ? 'warn' : 'bad',
  });

  // Strictly separate self-asserted action time vs RFC 3161 TSA timestamp per C2PA 2.2 spec
  if (c2pa.tsaTimestampUtc) {
    const tsaFresh = !isOffline && c2pa.tsaFreshnessSec !== null ? Math.abs(c2pa.tsaFreshnessSec) <= 300 : null;
    evidence.push({
      label: 'RFC 3161 可信时间戳 (sigTst)',
      detail: `TSA UTC=${c2pa.tsaTimestampUtc}${tsaFresh !== null ? ` · 偏移=${c2pa.tsaFreshnessSec}s (${tsaFresh ? '请求窗口内' : '偏离请求窗口'})` : ''} · TSA受信根=${c2pa.tsaTrustedRoot ? '命中' : '未命中'}`,
      severity: c2pa.tsaTrustedRoot && tsaFresh !== false ? 'ok' : 'warn',
    });
  } else {
    evidence.push({
      label: 'RFC 3161 可信时间戳 (sigTst)',
      detail: '未检出独立 TSA 时间戳令牌（不可仅凭声明时间断言签发时刻）',
      severity: 'info',
    });
  }

  if (c2pa.assertedActionTimeUtc) {
    evidence.push({
      label: '普通声明时间 (c2pa.actions.when，非 TSA 背书)',
      detail: `声明 UTC=${c2pa.assertedActionTimeUtc}${!isOffline && c2pa.assertedFreshnessSec !== null ? ` · 偏移=${c2pa.assertedFreshnessSec}s` : ''}`,
      severity: 'info',
    });
  }

  if (c2pa.softwareAgent || c2pa.claimGenerator) {
    evidence.push({
      label: '声明生成主体与子型号边界',
      detail: `Agent=${c2pa.softwareAgent || '-'} · Generator=${c2pa.claimGenerator || '-'} · 动作=[${c2pa.actions.join(', ')}]${c2pa.modelSpecificity === 'family-only' ? '（系列已识别，具体子型号未由凭证证实）' : ''}`,
      severity: 'info',
    });
  }

  let vetoReason: string | undefined;
  if (tampered) {
    vetoReason = c2pa.detailNotes[0] || `C2PA 密码学校验失败 (${c2pa.failureReasons.join(', ')})`;
  }

  const outcome = vetoReason
    ? 'veto'
    : c2pa.failureReasons.includes('UNSUPPORTED_ALGORITHM')
      ? 'unsupported'
      : c2pa.signerTrustedRoot && c2pa.signatureCryptographicallyValid && c2pa.fileBindingValid
        ? 'pass'
        : 'warn';

  const score = vetoReason ? 0 : outcome === 'pass' ? 100 : outcome === 'unsupported' ? null : 62;
  const summary = vetoReason
    ? vetoReason
    : outcome === 'pass'
      ? `${c2pa.trustedVendor} 官方 ${c2pa.coseAlgorithm} 签章 + 文件哈希绑定通过${c2pa.tsaTimestampUtc ? ' · 含 RFC 3161 TSA 时间戳' : ''}（${c2pa.modelSpecificity === 'family-only' ? '系列已识别，子型号未证实' : '精确型号已声明'}）`
      : `C2PA 容器存在但存在未验证项：${c2pa.failureReasons.join(', ')}`;

  return {
    slug: 'c2pa-crypto',
    title: `${titlePrefix}C2PA 密码学签章与防篡改`,
    axis: vetoReason ? 'integrity' : 'provenance',
    outcome,
    score,
    durationMs,
    summary,
    vetoReason,
    evidence,
    metrics: { ...c2pa },
  };
}

function buildAlphaCheckReport(bin: BinaryInspectionReport, requestedTransparent: boolean, durationMs: number): ImageCheckReport {
  const tr = bin.transparency;
  const evidence: EvidenceRecord[] = [];

  if (!tr.supported) {
    evidence.push({
      label: '编码通道状态',
      detail: `当前格式/编码为 ${bin.colorEncoding}，离线透明像素解码器暂不支持该编码`,
      severity: 'info',
    });
    return {
      slug: 'alpha-native',
      title: '原生透明通道与像素校验',
      axis: requestedTransparent ? 'compliance' : 'protocol',
      outcome: 'unsupported',
      score: null,
      durationMs,
      summary: `当前图像编码（${bin.colorEncoding}）不支持原生 PNG Alpha 解码`,
      evidence,
      metrics: { ...tr },
    };
  }

  evidence.push({
    label: '通道编码与透明占比',
    detail: `编码=${tr.encoding} · 纯透明=${tr.transparentPct}% · 半透明=${tr.semiTransparentPct}% · 可见主体=${tr.visibleSubjectPct}% · 外框边缘透明=${tr.perimeterTransparentPct}% · 四角Alpha=[${tr.cornerAlphas.join(',')}]`,
    severity: !tr.isAllTransparent && !tr.isCornersOnlyTransparent && !tr.isOpaqueRgba && !tr.isFakeCheckerboard ? 'ok' : 'warn',
  });

  if (!requestedTransparent) {
    return {
      slug: 'alpha-native',
      title: '原生透明通道与像素校验',
      axis: 'protocol',
      outcome: 'pass',
      score: null,
      durationMs,
      summary: `编码体检：${tr.encoding} · 透明 ${tr.transparentPct}% · 可见主体 ${tr.visibleSubjectPct}%${tr.isFakeCheckerboard ? '（检出疑似假棋盘格底纹）' : ''}`,
      evidence,
      metrics: { ...tr },
    };
  }

  let score = 100;
  let outcome: ImageCheckReport['outcome'] = 'pass';
  let summary = `真透明底通过（${tr.encoding} · 透明 ${tr.transparentPct}% · 可见主体 ${tr.visibleSubjectPct}%）`;

  if (tr.isAllTransparent) {
    score = 0;
    outcome = 'fail';
    summary = `交付失败：整张图像几乎全透明空图（透明 ${tr.transparentPct}%，无可见主体）`;
  } else if (tr.isFakeCheckerboard) {
    score = 0;
    outcome = 'fail';
    summary = '交付失败：未输出真 Alpha 透明通道，而是画了灰白假棋盘格背景';
  } else if (tr.isOpaqueRgba || tr.transparentPct < 1) {
    score = 10;
    outcome = 'fail';
    summary = `交付失败：请求透明底但实吐完全不透明图像（${tr.encoding}，透明 ${tr.transparentPct}%）`;
  } else if (tr.isCornersOnlyTransparent) {
    score = 25;
    outcome = 'fail';
    summary = `交付异常：仅四角极少数像素透明（全图仅 ${tr.transparentPct}%），非完整透明背景`;
  } else if (tr.perimeterTransparentPct < 60) {
    score = 68;
    outcome = 'warn';
    summary = `边缘透明不完整（外框透明 ${tr.perimeterTransparentPct}%，主体 ${tr.visibleSubjectPct}%）`;
  }

  return {
    slug: 'alpha-native',
    title: '原生透明通道与像素校验',
    axis: 'compliance',
    outcome,
    score,
    durationMs,
    summary,
    evidence,
    metrics: { ...tr },
  };
}

function buildBinaryLineageReport(
  bin: BinaryInspectionReport,
  fileSha256: string,
  meta: {
    headers?: Record<string, string>;
    usage?: Record<string, unknown> | null;
    deliveryMode?: string;
    deliveryHost?: string;
    dialect?: string;
  },
  durationMs: number,
): ImageCheckReport {
  const evidence: EvidenceRecord[] = [
    {
      label: '二进制容器与文件指纹',
      detail: `格式=${bin.format.toUpperCase()} · 尺寸=${bin.width}×${bin.height} · 编码=${bin.colorEncoding} · 体积=${(bin.fileBytes / 1024).toFixed(1)} KB · SHA-256=${fileSha256.slice(0, 16)}… · 块序=[${bin.chunkTypes.join(', ')}]`,
      severity: 'info',
    },
  ];

  if (bin.workflowIndicators.length > 0) {
    evidence.push({
      label: '检出工作流元数据键（仅记录键名，不导出原始提示词/工作流）',
      detail: `命中键：${bin.workflowIndicators.join(', ')}（提示：存在自建工作流痕迹，但工作流痕迹本身不等于换模定罪）`,
      severity: 'warn',
    });
  } else if (bin.metadataKeys.length > 0) {
    evidence.push({
      label: '结构化元数据键清单',
      detail: `键名=[${bin.metadataKeys.join(', ')}]（未发现 ComfyUI/SD 工作流痕迹）`,
      severity: 'ok',
    });
  }

  let score: number | null = 92;
  if (meta.usage) {
    const outDetails = (meta.usage.output_tokens_details as Record<string, unknown>) ?? {};
    const hasImgTok = typeof outDetails.image_tokens === 'number' && outDetails.image_tokens > 0;
    evidence.push({
      label: 'API 用量与交付载体',
      detail: `交付=${meta.deliveryMode || '-'}${meta.deliveryHost ? ` (${meta.deliveryHost})` : ''} · image_tokens=${outDetails.image_tokens ?? '未提供'}`,
      severity: hasImgTok ? 'ok' : 'info',
    });
  } else if (meta.dialect) {
    score = 76;
    evidence.push({
      label: '协议用量字段缺失',
      detail: `上游未返回标准 usage / output_tokens_details 字段（交付=${meta.deliveryMode || '-'}）`,
      severity: 'warn',
    });
  } else {
    score = null;
  }

  if (meta.headers && Object.keys(meta.headers).length > 0) {
    evidence.push({
      label: 'HTTP 响应头指纹',
      detail: Object.entries(meta.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join(' | '),
      severity: 'info',
    });
  }

  if (bin.workflowIndicators.length > 0 && score !== null) {
    score = Math.max(45, score - 25);
  }

  return {
    slug: 'binary-lineage',
    title: '二进制封装胎记与协议结构',
    axis: 'protocol',
    outcome: bin.workflowIndicators.length > 0 ? 'warn' : 'pass',
    score,
    durationMs,
    summary: `${bin.format.toUpperCase()} ${bin.width}×${bin.height} (${bin.colorEncoding})${bin.workflowIndicators.length > 0 ? ` · 含元数据键 ${bin.workflowIndicators.join(',')}` : ' · 封装干净'}`,
    evidence,
    metrics: {
      format: bin.format,
      width: bin.width,
      height: bin.height,
      fileBytes: bin.fileBytes,
      fileSha256,
      colorEncoding: bin.colorEncoding,
      chunkTypes: bin.chunkTypes,
      metadataKeys: bin.metadataKeys,
      workflowIndicators: bin.workflowIndicators,
      deliveryMode: meta.deliveryMode ?? 'offline',
      deliveryHost: meta.deliveryHost ?? null,
    },
  };
}

// P0-1 Fix: Native 1024x1024 edit fixture matching standard OpenAI /v1/images/edits 1024x1024 output!
function buildEditTestFixture(seed: number, dim = 1024): {
  canvasPng: Buffer;
  maskPng: Buffer;
  maskBox: { x0: number; y0: number; x1: number; y1: number };
  targetSwatch: ColorSwatch;
  dim: number;
} {
  const rng = new SeededRng(seed ^ 0x454449);
  const targetSwatch = rng.pick(EIGHT_COLOR_PALETTE);
  const w = dim;
  const h = dim;
  const x0 = Math.floor(w * 0.33);
  const y0 = Math.floor(h * 0.33);
  const x1 = Math.floor(w * 0.67);
  const y1 = Math.floor(h * 0.67);
  const maskBox = { x0, y0, x1, y1 };

  const canvas = new Uint8Array(w * h * 4);
  const mask = new Uint8Array(w * h * 4);
  const step = Math.max(32, Math.floor(w / 16));

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const gridY = y % step < 3;
    const inY = y >= y0 && y < y1;
    for (let x = 0; x < w; x++) {
      const i = (rowOff + x) * 4;
      const inBox = inY && x >= x0 && x < x1;
      if (inBox) {
        canvas[i] = 128;
        canvas[i + 1] = 128;
        canvas[i + 2] = 128;
        canvas[i + 3] = 255;
        mask[i + 3] = 0; // Editable masked center
      } else {
        const grid = gridY || x % step < 3;
        canvas[i] = grid ? 210 : 244;
        canvas[i + 1] = grid ? 218 : 247;
        canvas[i + 2] = grid ? 232 : 252;
        canvas[i + 3] = 255;
        mask[i + 3] = 255; // Protected outer reference grid
      }
    }
  }

  return {
    canvasPng: encodeRgbaPngBuffer(w, h, canvas),
    maskPng: encodeRgbaPngBuffer(w, h, mask),
    maskBox,
    targetSwatch,
    dim,
  };
}

/**
 * Pure 100% offline local binary inspection (0 outbound network calls!).
 */
export function inspectLocalImageBytes(rawBuf: Buffer, filename: string, vault: ImageVault): ImageAuditResult {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const fileSha256 = sha256Hex(rawBuf);
  const bin = inspectImageBinary(rawBuf, true);

  if (!bin.ok) {
    const errCheck: ImageCheckReport = {
      slug: 'binary-lineage',
      title: '二进制封装胎记与协议结构',
      axis: 'integrity',
      outcome: 'fail',
      score: null,
      durationMs: Math.round(performance.now() - startedMs),
      summary: `${bin.errorCode}: ${bin.errorMessage}`,
      evidence: [{ label: bin.errorCode || 'PARSE_ERROR', detail: bin.errorMessage || '图像结构异常', severity: 'bad' }],
      metrics: { errorCode: bin.errorCode, fileBytes: rawBuf.length, fileSha256 },
    };
    return {
      mode: 'image',
      jobId: 'offline',
      startedAt,
      finishedAt: new Date().toISOString(),
      seed: 0,
      targetMeta: {
        label: filename,
        host: 'local-offline',
        model: 'offline-file',
        dialect: 'openai-images',
        isPrivateNetwork: true,
      },
      accounting: {
        checksRun: 1,
        uniqueImagesGenerated: 0,
        upstreamRequestsMade: 0,
        abortedEarly: false,
        billingUncertain: false,
      },
      verdict: {
        trustGrade: 'UNVERIFIED',
        provenanceStatus: 'not-applicable',
        provenanceLabel: bin.errorCode === 'LIMIT_EXCEEDED' ? '超出安全解码上限（非伪造判定）' : '文件结构损坏或格式不受支持',
        modelSpecificityNote: bin.errorMessage || '',
        integrityStatus: 'error',
        complianceScore: null,
        protocolScore: null,
        hardVetoes: [],
        advisories: [`【${bin.errorCode}】${bin.errorMessage}`],
        headline: bin.errorMessage || '无法解析本地图像文件',
        samplingScopeNote: '离线静态核验（0 次外网请求）',
      },
      checks: [errCheck],
      assets: [],
      durationMs: Math.round(performance.now() - startedMs),
    };
  }

  const c2pa = verifyC2paManifest(rawBuf);
  const elapsed = Math.round(performance.now() - startedMs);
  const checks: ImageCheckReport[] = [
    buildC2paCheckReport(c2pa, bin, true, elapsed),
    buildAlphaCheckReport(bin, false, elapsed),
    buildBinaryLineageReport(bin, fileSha256, {}, elapsed),
  ];

  const mime = bin.format === 'png' ? 'image/png' : bin.format === 'jpeg' ? 'image/jpeg' : 'image/webp';
  const entry = vault.put(null, rawBuf, mime, filename);
  const asset: ImageAssetMeta = {
    imageId: entry.id,
    role: 'offline',
    filename,
    mimeType: mime,
    fileBytes: rawBuf.length,
    fileSha256,
    width: bin.width,
    height: bin.height,
    format: bin.format,
    colorEncoding: bin.colorEncoding,
    c2paSummary: summarizeC2pa(c2pa),
  };

  const verdict = synthesizeImageVerdict({
    checks,
    c2pa,
    declaredModel: filename,
    isOffline: true,
    uniqueImages: 1,
  });

  return {
    mode: 'image',
    jobId: 'offline',
    startedAt,
    finishedAt: new Date().toISOString(),
    seed: 0,
    targetMeta: {
      label: filename,
      host: 'local-offline',
      model: c2pa.softwareAgent || c2pa.claimGenerator || 'offline-file',
      dialect: 'openai-images',
      isPrivateNetwork: true,
    },
    accounting: {
      checksRun: checks.length,
      uniqueImagesGenerated: 0,
      upstreamRequestsMade: 0,
      abortedEarly: false,
      billingUncertain: false,
    },
    verdict,
    checks,
    assets: [asset],
    durationMs: Math.round(performance.now() - startedMs),
  };
}

export async function runImageAuditPipeline(
  hub: AuditHub,
  vault: ImageVault,
  input: {
    jobId: string;
    spec: EndpointSpec;
    options: ImageAuditOptions;
    seed: number;
    timeoutMs?: number;
  },
  signal: AbortSignal,
): Promise<ImageAuditResult> {
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const secrets = [input.spec.apiKey];
  const validated = validateEndpointUrl(input.spec.baseUrl);
  const cleanSpec: EndpointSpec = { ...input.spec, baseUrl: validated.normalized };
  const { driver, dialect } = createImageDriver(cleanSpec, input.options.dialect);
  const maxPaidRequests = Math.max(1, Math.min(5, input.options.maxPaidRequests ?? 3));

  hub.onAbort(input.jobId, () => {
    vault.purgeJob(input.jobId);
  });

  const checks: ImageCheckReport[] = [];
  const assets: ImageAssetMeta[] = [];
  let upstreamRequestsMade = 0;
  let uniqueImagesGenerated = 0;
  let billingUncertain = false;

  const customPrompt = (input.options.customPrompt || '').trim();
  const isCustomWorkMode = customPrompt.length > 0;
  const size = input.options.size || '1024x1024';
  const reqQuality = input.options.quality || 'low';
  const reqBackground = input.options.background ?? (isCustomWorkMode ? 'opaque' : 'transparent');

  const totalSteps = isCustomWorkMode
    ? 3
    : 4 + (input.options.includeQualityLadder ? 1 : 0) + (input.options.includeEditMask ? 1 : 0);

  hub.emit(
    input.jobId,
    'started',
    {
      mode: 'image',
      customWorkMode: isCustomWorkMode,
      totalChecks: totalSteps,
      target: {
        label: cleanSpec.label || validated.host,
        host: validated.host,
        model: cleanSpec.model,
        dialect,
        isPrivateNetwork: validated.isPrivateNetwork,
      },
    },
    secrets,
  );

  // Pick 4 ordered distinct colors from 8-color palette => 1,680 permutations (when in probe mode)
  const rng = new SeededRng(input.seed ^ 0x494d47);
  const picked = rng.shuffle(EIGHT_COLOR_PALETTE).slice(0, 4);
  const quadSpec = {
    topLeft: picked[0],
    topRight: picked[1],
    bottomLeft: picked[2],
    bottomRight: picked[3],
  };

  // Anti-route-sniffing: natural varied design phrasing for the 2x2 separated color-tile prompt
  const naturalLeadIns = [
    'Design a minimalist UI palette swatch set on a completely transparent empty background (no backdrop, no frame, no shadows, no text).',
    'Create a clean product packaging sticker sheet of four flat color tiles floating on a fully transparent empty background (no backdrop, no shadows, no labels).',
    'Render a flat 2D brand color-card specimen with four separated solid opaque squares on a completely transparent canvas (no border, no text, no drop shadow).',
  ];
  const probePrompt = [
    rng.pick(naturalLeadIns),
    'Arrange the four solid opaque colored squares in a clean 2x2 layout with wide transparent spacing:',
    `- Top-left: pure solid ${quadSpec.topLeft.enName} (${quadSpec.topLeft.zhName})`,
    `- Top-right: pure solid ${quadSpec.topRight.enName} (${quadSpec.topRight.zhName})`,
    `- Bottom-left: pure solid ${quadSpec.bottomLeft.enName} (${quadSpec.bottomLeft.zhName})`,
    `- Bottom-right: pure solid ${quadSpec.bottomRight.enName} (${quadSpec.bottomRight.zhName})`,
  ].join('\n');

  const activePrompt = isCustomWorkMode ? customPrompt : probePrompt;

  if (signal.aborted) throw new Error('任务已中止');
  hub.emit(
    input.jobId,
    'step',
    {
      index: 0,
      total: totalSteps,
      slug: 'c2pa-crypto',
      title: isCustomWorkMode ? '执行真实干活出图并同步 C2PA 验真' : '请求极省主样本（同步核验 I1/I2/I3/I5）',
    },
    secrets,
  );

  const reqStartMs = Date.now();
  upstreamRequestsMade++;
  const primaryRes = await driver.generate({
    prompt: activePrompt,
    size,
    quality: reqQuality,
    background: reqBackground,
    outputFormat: 'png',
    timeoutMs: input.timeoutMs ?? 90_000,
    signal,
    simHint: {
      mode: 'tiles',
      quadrants: {
        topLeft: quadSpec.topLeft.id,
        topRight: quadSpec.topRight.id,
        bottomLeft: quadSpec.bottomLeft.id,
        bottomRight: quadSpec.bottomRight.id,
      },
    },
  });
  if (primaryRes.billingUncertain) billingUncertain = true;

  if (!primaryRes.ok || !primaryRes.imageBuffer) {
    const failReport: ImageCheckReport = {
      slug: 'binary-lineage',
      title: '出图接口连通与原图获取',
      axis: 'protocol',
      outcome: 'fail',
      score: 0,
      durationMs: primaryRes.latencyMs,
      summary: `出图请求失败 (HTTP ${primaryRes.httpStatus}): ${primaryRes.errorMessage || '未返回图片'}`,
      evidence: [{ label: '请求异常', detail: primaryRes.errorMessage || `HTTP ${primaryRes.httpStatus}`, severity: 'bad' }],
      metrics: { httpStatus: primaryRes.httpStatus, billingUncertain },
    };
    checks.push(failReport);
    return {
      mode: 'image',
      jobId: input.jobId,
      startedAt,
      finishedAt: new Date().toISOString(),
      seed: input.seed,
      targetMeta: {
        label: cleanSpec.label || validated.host,
        host: validated.host,
        model: cleanSpec.model,
        dialect,
        isPrivateNetwork: validated.isPrivateNetwork,
      },
      accounting: {
        checksRun: 1,
        uniqueImagesGenerated: 0,
        upstreamRequestsMade,
        abortedEarly: signal.aborted,
        billingUncertain,
      },
      verdict: synthesizeImageVerdict({ checks, c2pa: null, declaredModel: cleanSpec.model, isOffline: false, uniqueImages: 0 }),
      checks,
      assets,
      durationMs: Math.round(performance.now() - startedMs),
    };
  }

  uniqueImagesGenerated++;
  const primaryBuf = primaryRes.imageBuffer;
  const primarySha = sha256Hex(primaryBuf);
  const bin = inspectImageBinary(primaryBuf, true);
  const c2pa = verifyC2paManifest(primaryBuf, reqStartMs);
  const vaultPrimary = vault.put(
    input.jobId,
    primaryBuf,
    primaryRes.mimeType,
    isCustomWorkMode ? `prism-work-${input.seed}.png` : `prism-primary-${input.seed}.png`,
  );
  assets.push({
    imageId: vaultPrimary.id,
    role: isCustomWorkMode ? 'custom-work' : 'primary',
    filename: vaultPrimary.filename,
    mimeType: primaryRes.mimeType,
    fileBytes: primaryBuf.length,
    fileSha256: primarySha,
    width: bin.width,
    height: bin.height,
    format: bin.format,
    colorEncoding: bin.colorEncoding,
    c2paSummary: summarizeC2pa(c2pa),
    latencyMs: primaryRes.latencyMs,
    unitPrice: input.options.unitPrice,
  });

  // I1: C2PA Crypto (with separate declared action time vs RFC 3161 TSA timestamp!)
  const c2paCheck = buildC2paCheckReport(c2pa, bin, false, primaryRes.latencyMs);
  checks.push(c2paCheck);
  hub.emit(input.jobId, 'check_done', { index: 0, total: totalSteps, check: c2paCheck }, secrets);

  // I2: Native Alpha Transparency
  const alphaCheck = buildAlphaCheckReport(bin, reqBackground === 'transparent' && dialect === 'openai-images', 2);
  checks.push(alphaCheck);
  hub.emit(input.jobId, 'check_done', { index: 1, total: totalSteps, check: alphaCheck }, secrets);

  // I3: Quadrant Challenge (only in probe mode; skipped in custom real-work prompt mode!)
  if (!isCustomWorkMode) {
    let quadCheck: ImageCheckReport;
    if (!bin.decoded) {
      quadCheck = {
        slug: 'quadrant-layout',
        title: '1,680 组合四象限色片挑战',
        axis: 'compliance',
        outcome: 'unsupported',
        score: null,
        durationMs: 1,
        summary: `当前编码 (${bin.colorEncoding}) 不支持像素采样判卷`,
        evidence: [{ label: '解码不支持', detail: `无法解码 ${bin.format} 像素`, severity: 'info' }],
        metrics: {},
      };
    } else {
      const qRes = evaluateQuadrantTiles(bin.decoded, {
        topLeft: quadSpec.topLeft.id,
        topRight: quadSpec.topRight.id,
        bottomLeft: quadSpec.bottomLeft.id,
        bottomRight: quadSpec.bottomRight.id,
      });
      const hits = qRes.filter((r) => r.matched).length;
      const indet = qRes.filter((r) => r.detected === 'indeterminate').length;
      const score = indet === 4 ? null : Math.round((hits / 4) * 100);
      quadCheck = {
        slug: 'quadrant-layout',
        title: '1,680 组合四象限色片挑战',
        axis: 'compliance',
        outcome: indet === 4 ? 'indeterminate' : hits === 4 ? 'pass' : hits >= 3 ? 'warn' : 'fail',
        score,
        durationMs: 5,
        summary:
          indet === 4
            ? '四象限高饱和可见像素不足，标记为不可判'
            : `8 选 4 排列命中 ${hits}/4（仅作本次请求实时响应/新鲜度证据，非密码学型号绑定）`,
        evidence: qRes.map((r) => ({
          label: `象限 ${r.quadrant}`,
          detail: `期望=${r.expected} · 检出=${r.detected} · 高饱和可见占比=${r.saturatedCoveragePct}%`,
          severity: r.matched ? 'ok' : r.detected === 'indeterminate' ? 'warn' : 'bad',
        })),
        metrics: { permutationSpace: 1680, hits, results: qRes },
      };
    }
    checks.push(quadCheck);
    hub.emit(input.jobId, 'check_done', { index: 2, total: totalSteps, check: quadCheck }, secrets);
  }

  // I5: Binary Lineage & Protocol Metadata
  const lineageCheck = buildBinaryLineageReport(
    bin,
    primarySha,
    {
      headers: primaryRes.headers,
      usage: primaryRes.usage,
      deliveryMode: primaryRes.deliveryMode,
      deliveryHost: primaryRes.deliveryHost,
      dialect,
    },
    1,
  );
  checks.push(lineageCheck);
  hub.emit(input.jobId, 'check_done', { index: isCustomWorkMode ? 2 : 3, total: totalSteps, check: lineageCheck }, secrets);

  // ---------------- Optional I4: Single-Variable Quality Parameter Response (P0-2 + P0-3 Fixes!) ----------------
  if (!isCustomWorkMode && input.options.includeQualityLadder && !signal.aborted && upstreamRequestsMade < maxPaidRequests && dialect === 'openai-images') {
    hub.emit(input.jobId, 'step', { index: 4, total: totalSteps, slug: 'quality-ladder', title: '单变量参数响应观测 (low vs high + 独立验签)' }, secrets);
    const highReqStartMs = Date.now();
    upstreamRequestsMade++;
    const highRes = await driver.generate({
      prompt: activePrompt,
      size,
      quality: 'high',
      background: reqBackground,
      outputFormat: 'png',
      timeoutMs: input.timeoutMs ?? 120_000,
      signal,
      simHint: {
        mode: 'tiles',
        quadrants: {
          topLeft: quadSpec.topLeft.id,
          topRight: quadSpec.topRight.id,
          bottomLeft: quadSpec.bottomLeft.id,
          bottomRight: quadSpec.bottomRight.id,
        },
      },
    });
    if (highRes.billingUncertain) billingUncertain = true;

    if (highRes.ok && highRes.imageBuffer) {
      uniqueImagesGenerated++;
      const highSha = sha256Hex(highRes.imageBuffer);
      const highBin = inspectImageBinary(highRes.imageBuffer, false);
      // P0-2 Fix: Independently verify C2PA on high-quality image!
      const highC2pa = verifyC2paManifest(highRes.imageBuffer, highReqStartMs);
      const highC2paCheck = buildC2paCheckReport(highC2pa, highBin, false, 1, 'I4 high 档');
      if (highC2paCheck.outcome === 'veto') {
        checks.push(highC2paCheck);
      }

      const vHigh = vault.put(input.jobId, highRes.imageBuffer, highRes.mimeType, `prism-high-${input.seed}.png`);
      assets.push({
        imageId: vHigh.id,
        role: 'high-quality',
        filename: vHigh.filename,
        mimeType: highRes.mimeType,
        fileBytes: highRes.imageBuffer.length,
        fileSha256: highSha,
        width: highBin.width,
        height: highBin.height,
        format: highBin.format,
        colorEncoding: highBin.colorEncoding,
        c2paSummary: summarizeC2pa(highC2pa),
        latencyMs: highRes.latencyMs,
      });

      const lowImgTok = Number(((primaryRes.usage?.output_tokens_details as Record<string, unknown>)?.image_tokens) ?? 0);
      const highImgTok = Number(((highRes.usage?.output_tokens_details as Record<string, unknown>)?.image_tokens) ?? 0);
      const tokRatio = lowImgTok > 0 && highImgTok > 0 ? Number((highImgTok / lowImgTok).toFixed(2)) : null;
      const latRatio = primaryRes.latencyMs > 0 ? Number((highRes.latencyMs / primaryRes.latencyMs).toFixed(2)) : null;
      const identicalBytes = highSha === primarySha;

      // P0-3 Fix: Never award a passing quality score solely from latency or token ratio!
      const qCheck: ImageCheckReport = {
        slug: 'quality-ladder',
        title: '单变量参数响应观测 (low vs high)',
        axis: 'protocol',
        outcome: identicalBytes ? 'fail' : 'warn',
        score: identicalBytes ? 0 : null,
        durationMs: highRes.latencyMs,
        summary: identicalBytes
          ? '异常：high 档与 low 档返回了逐字节完全相同的重复原图（SHA-256 一致）'
          : `参数响应观测（不作为画质达标判定）：耗时 ${primaryRes.latencyMs}ms → ${highRes.latencyMs}ms (${latRatio ?? '-'}×) · image_tokens ${lowImgTok || '-'} → ${highImgTok || '-'} · high 独立 C2PA=${highC2paCheck.outcome.toUpperCase()}`,
        evidence: [
          {
            label: '单变量参数与独立 C2PA 对照（仅 quality 变化）',
            detail: `low=${bin.width}×${bin.height} (${(primaryBuf.length / 1024).toFixed(1)}KB, ${primaryRes.latencyMs}ms, ${lowImgTok || '-'} tok) vs high=${highBin.width}×${highBin.height} (${(highRes.imageBuffer.length / 1024).toFixed(1)}KB, ${highRes.latencyMs}ms, ${highImgTok || '-'} tok) · high C2PA=${highC2pa.trustedVendor || highC2pa.failureReasons.join(',') || '未命中'}`,
            severity: identicalBytes ? 'bad' : 'info',
          },
        ],
        metrics: {
          lowLatencyMs: primaryRes.latencyMs,
          highLatencyMs: highRes.latencyMs,
          lowImgTok,
          highImgTok,
          tokRatio,
          latRatio,
          identicalBytes,
          highC2paSummary: summarizeC2pa(highC2pa),
        },
      };
      checks.push(qCheck);
      hub.emit(input.jobId, 'check_done', { index: 4, total: totalSteps, check: qCheck }, secrets);
    }
  }

  // ---------------- Optional I6: Native 1024x1024 Masked Edit Fidelity + Independent C2PA (P0-1 + P0-2!) ----------------
  if (!isCustomWorkMode && input.options.includeEditMask && !signal.aborted && upstreamRequestsMade < maxPaidRequests && driver.edit) {
    hub.emit(input.jobId, 'step', { index: totalSteps - 1, total: totalSteps, slug: 'edit-mask-fidelity', title: '1024×1024 局部重绘掩码保真与独立验签' }, secrets);
    // P0-1 Fix: Generate native 1024x1024 canvas & mask matching 1024x1024 edit output!
    const editDim = cleanSpec.baseUrl.startsWith('sim://') ? 256 : 1024;
    const fix = buildEditTestFixture(input.seed, editDim);
    const editReqStartMs = Date.now();
    upstreamRequestsMade++;
    const editRes = await driver.edit({
      imagePng: fix.canvasPng,
      maskPng: fix.maskPng,
      prompt: `Fill ONLY the masked center square with a solid flat ${fix.targetSwatch.enName} (${fix.targetSwatch.zhName}) square. Keep the outer grid completely untouched.`,
      size: `${editDim}x${editDim}`,
      outputFormat: 'png',
      timeoutMs: input.timeoutMs ?? 120_000,
      signal,
      simHint: { centerColor: fix.targetSwatch.id, maskBox: fix.maskBox },
    });
    if (editRes.billingUncertain) billingUncertain = true;

    let editCheck: ImageCheckReport;
    if (!editRes.ok || !editRes.imageBuffer) {
      editCheck = {
        slug: 'edit-mask-fidelity',
        title: '局部重绘掩码保真与独立验签',
        axis: 'compliance',
        outcome: 'unsupported',
        score: null,
        durationMs: editRes.latencyMs,
        summary: `/v1/images/edits 调用失败或端点不支持 (HTTP ${editRes.httpStatus})`,
        evidence: [{ label: '编辑接口不可用', detail: editRes.errorMessage || `HTTP ${editRes.httpStatus}`, severity: 'warn' }],
        metrics: { httpStatus: editRes.httpStatus },
      };
    } else {
      uniqueImagesGenerated++;
      const editSha = sha256Hex(editRes.imageBuffer);
      const inDecoded = inspectImageBinary(fix.canvasPng, true).decoded!;
      const outBin = inspectImageBinary(editRes.imageBuffer, true);
      // P0-2 Fix: Independently verify C2PA on edit output!
      const editC2pa = verifyC2paManifest(editRes.imageBuffer, editReqStartMs);
      const editC2paCheck = buildC2paCheckReport(editC2pa, outBin, false, 1, 'I6 局部编辑');
      if (editC2paCheck.outcome === 'veto') {
        checks.push(editC2paCheck);
      }

      const vOut = vault.put(input.jobId, editRes.imageBuffer, editRes.mimeType, `prism-edit-${input.seed}.png`);
      assets.push({
        imageId: vOut.id,
        role: 'edit-output',
        filename: vOut.filename,
        mimeType: editRes.mimeType,
        fileBytes: editRes.imageBuffer.length,
        fileSha256: editSha,
        width: outBin.width,
        height: outBin.height,
        format: outBin.format,
        colorEncoding: outBin.colorEncoding,
        c2paSummary: summarizeC2pa(editC2pa),
        latencyMs: editRes.latencyMs,
      });

      if (!outBin.decoded) {
        editCheck = {
          slug: 'edit-mask-fidelity',
          title: '局部重绘掩码保真与独立验签',
          axis: 'compliance',
          outcome: 'unsupported',
          score: null,
          durationMs: editRes.latencyMs,
          summary: `编辑返回编码 (${outBin.colorEncoding}) 不支持像素比对`,
          evidence: [],
          metrics: { editC2paSummary: summarizeC2pa(editC2pa) },
        };
      } else {
        const fid = evaluateEditMaskFidelity(inDecoded, outBin.decoded, fix.maskBox, fix.targetSwatch.id);
        let outcome: ImageCheckReport['outcome'] = 'pass';
        let score: number | null = 95;
        let summary: string;

        if (!fid.dimensionsMatch) {
          outcome = 'warn';
          score = null;
          summary = `输出尺寸 (${fid.outputSize}) 与输入 (${fid.inputSize}) 不一致，拒绝强行缩放评分`;
        } else if (fid.unmodifiedPassThrough) {
          outcome = 'fail';
          score = 0;
          summary = '判定未编辑：输出图与原图几乎完全一致（原样回传输入，中心掩码区无有效变化）';
        } else {
          const outerGood = fid.exactOuterMatch || (fid.outerPsnrDb !== null && fid.outerPsnrDb >= 28);
          score = (fid.centerTargetMatched ? 55 : 15) + (outerGood ? 45 : 15);
          outcome = score >= 85 ? 'pass' : score >= 55 ? 'warn' : 'fail';
          summary = `中心目标=${fid.centerTargetMatched ? `命中(${fid.centerDetectedColor})` : `未命中(${fid.centerDetectedColor})`} · 掩码外=${fid.exactOuterMatch ? 'exactMatch(0误差)' : `${fid.outerPsnrDb}dB`} · 编辑图独立C2PA=${editC2paCheck.outcome.toUpperCase()}`;
        }

        editCheck = {
          slug: 'edit-mask-fidelity',
          title: '局部重绘掩码保真与独立验签',
          axis: 'compliance',
          outcome,
          score,
          durationMs: editRes.latencyMs,
          summary,
          evidence: [
            {
              label: '局部编辑三元核验与独立 C2PA',
              detail: `输入/输出=${fid.inputSize}→${fid.outputSize} · 中心变化=${fid.centerChangedPct}% (目标=${fix.targetSwatch.id}, 检出=${fid.centerDetectedColor}) · 外侧=${fid.exactOuterMatch ? 'exactMatch' : `${fid.outerPsnrDb ?? '-'}dB`} · 过渡带差=${fid.transitionBandMeanDiff ?? '-'} · 独立C2PA=${editC2pa.trustedVendor || editC2pa.failureReasons.join(',') || '未命中'}`,
              severity: outcome === 'pass' ? 'ok' : outcome === 'warn' ? 'warn' : 'bad',
            },
          ],
          metrics: { ...fid, editC2paSummary: summarizeC2pa(editC2pa) },
        };
      }
    }
    checks.push(editCheck);
    hub.emit(input.jobId, 'check_done', { index: totalSteps - 1, total: totalSteps, check: editCheck }, secrets);
  }

  const verdict = synthesizeImageVerdict({
    checks,
    c2pa,
    declaredModel: cleanSpec.model,
    isOffline: false,
    uniqueImages: uniqueImagesGenerated,
  });

  return {
    mode: 'image',
    jobId: input.jobId,
    startedAt,
    finishedAt: new Date().toISOString(),
    seed: input.seed,
    targetMeta: {
      label: cleanSpec.label || validated.host,
      host: validated.host,
      model: cleanSpec.model,
      dialect,
      isPrivateNetwork: validated.isPrivateNetwork,
    },
    accounting: {
      checksRun: checks.length,
      uniqueImagesGenerated,
      upstreamRequestsMade,
      abortedEarly: signal.aborted,
      billingUncertain,
    },
    verdict,
    checks,
    assets,
    durationMs: Math.round(performance.now() - startedMs),
  };
}

/**
 * Multi-channel / multi-tier anonymous blind comparison (Plan D core).
 * Runs the same real-work prompt across 2-3 arbitrary channels/qualities in parallel,
 * independently verifies C2PA + SHA-256 on every returned image, and shuffles slots into A/B/C.
 */
export async function runImageBlindPipeline(
  hub: AuditHub,
  vault: ImageVault,
  input: {
    jobId: string;
    candidates: ImageBlindCandidateSpec[];
    prompt: string;
    size: string;
    seed: number;
    timeoutMs?: number;
  },
  signal: AbortSignal,
): Promise<ImageBlindResult> {
  if (input.candidates.length < 2 || input.candidates.length > 3) {
    throw new Error('匿名盲测需要配置 2 至 3 个对比渠道或档位');
  }
  const startedAt = new Date().toISOString();
  const startedMs = performance.now();
  const secrets = input.candidates.map((c) => c.apiKey).filter(Boolean);

  hub.onAbort(input.jobId, () => {
    vault.purgeJob(input.jobId);
  });

  hub.emit(
    input.jobId,
    'started',
    { mode: 'image-blind', totalChecks: input.candidates.length, size: input.size },
    secrets,
  );

  let uniqueImagesGenerated = 0;
  let upstreamRequestsMade = 0;
  let billingUncertain = false;

  const rawSlots = await Promise.all(
    input.candidates.map(async (cand, idx) => {
      const validated = validateEndpointUrl(cand.baseUrl);
      const spec: EndpointSpec = {
        label: cand.label,
        baseUrl: validated.normalized,
        apiKey: cand.apiKey,
        model: cand.model,
      };
      const { driver, dialect } = createImageDriver(spec, cand.dialect);
      const quality = cand.quality || 'low';
      const reqStartMs = Date.now();
      upstreamRequestsMade++;

      hub.emit(
        input.jobId,
        'progress',
        { index: idx, detail: `匿名盲测并发生成中 (${idx + 1}/${input.candidates.length})...` },
        secrets,
      );

      const res = await driver.generate({
        prompt: input.prompt,
        size: input.size,
        quality,
        background: 'opaque',
        outputFormat: 'png',
        timeoutMs: input.timeoutMs ?? 90_000,
        signal,
      });
      if (res.billingUncertain) billingUncertain = true;

      if (!res.ok || !res.imageBuffer) {
        return {
          ok: false,
          errorMessage: res.errorMessage || `HTTP ${res.httpStatus}`,
          asset: null,
          reveal: {
            label: cand.label || validated.host,
            host: validated.host,
            model: cand.model,
            dialect,
            quality,
            unitPrice: cand.unitPrice,
            latencyMs: res.latencyMs,
            c2paStatus: 'error' as const,
            trustedVendor: null,
            modelSpecificityNote: '请求失败',
            tsaTimestampUtc: null,
            assertedActionTimeUtc: null,
          },
        };
      }

      uniqueImagesGenerated++;
      const buf = res.imageBuffer;
      const sha = sha256Hex(buf);
      const bin = inspectImageBinary(buf, false);
      const c2pa = verifyC2paManifest(buf, reqStartMs);
      const summary = summarizeC2pa(c2pa);
      const entry = vault.put(input.jobId, buf, res.mimeType, `prism-blind-${idx + 1}-${input.seed}.png`);

      const asset: ImageAssetMeta = {
        imageId: entry.id,
        role: 'blind',
        filename: entry.filename,
        mimeType: res.mimeType,
        fileBytes: buf.length,
        fileSha256: sha,
        width: bin.width,
        height: bin.height,
        format: bin.format,
        colorEncoding: bin.colorEncoding,
        c2paSummary: summary,
        latencyMs: res.latencyMs,
        unitPrice: cand.unitPrice,
      };

      const c2paStatus: ImageBlindSlot['reveal']['c2paStatus'] =
        summary.integrityStatus === 'tampered'
          ? 'tampered'
          : !summary.hasContainer
            ? 'no-credentials'
            : summary.signerTrustedRoot
              ? 'trusted-family'
              : summary.integrityStatus === 'valid'
                ? 'untrusted-root'
                : 'error';

      return {
        ok: true,
        asset,
        reveal: {
          label: cand.label || validated.host,
          host: validated.host,
          model: cand.model,
          dialect,
          quality,
          unitPrice: cand.unitPrice,
          latencyMs: res.latencyMs,
          c2paStatus,
          trustedVendor: summary.trustedVendor,
          modelSpecificityNote:
            summary.modelSpecificity === 'exact-model'
              ? `${summary.softwareAgent}`
              : summary.trustedVendor
                ? `系列已识别（${summary.softwareAgent || summary.trustedVendor}），子型号未证实`
                : '无官方子型号凭证',
          tsaTimestampUtc: summary.tsaTimestampUtc,
          assertedActionTimeUtc: summary.assertedActionTimeUtc,
        },
      };
    }),
  );

  // Shuffle into anonymous slots A / B / C so human grading is 100% blind!
  const rng = new SeededRng(input.seed ^ 0x424c49);
  const shuffled = rng.shuffle(rawSlots);
  const slotLabels = ['A', 'B', 'C'];
  const slots: ImageBlindSlot[] = shuffled.map((item, idx) => ({
    slotCode: slotLabels[idx] || String(idx + 1),
    ...item,
  }));

  return {
    mode: 'image-blind',
    jobId: input.jobId,
    startedAt,
    finishedAt: new Date().toISOString(),
    seed: input.seed,
    prompt: input.prompt,
    size: input.size,
    accounting: {
      candidatesRequested: input.candidates.length,
      uniqueImagesGenerated,
      upstreamRequestsMade,
      billingUncertain,
    },
    slots,
    durationMs: Math.round(performance.now() - startedMs),
  };
}
