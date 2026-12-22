import type { ImageCheckReport, ImageVerdictBundle, TrustGrade } from '../types';
import type { C2paVerificationReport } from './c2pa-verifier';

function averageScored(checks: ImageCheckReport[], axis: ImageCheckReport['axis']): number | null {
  const scored = checks.filter((c) => c.axis === axis && typeof c.score === 'number');
  if (scored.length === 0) return null;
  const sum = scored.reduce((acc, c) => acc + (c.score as number), 0);
  return Math.round(sum / scored.length);
}

/**
 * Dedicated independent verdict engine for Image Forensics.
 * Strictly separates: (1) provenance/signer, (2) cryptographic & file binding integrity,
 * (3) per-request task compliance, and (4) protocol/metadata telemetry.
 * Skipped / unsupported / indeterminate checks are NEVER padded or imputed.
 */
export function synthesizeImageVerdict(params: {
  checks: ImageCheckReport[];
  c2pa: C2paVerificationReport | null;
  declaredModel: string;
  isOffline: boolean;
  uniqueImages: number;
}): ImageVerdictBundle {
  const { checks, c2pa, declaredModel, isOffline, uniqueImages } = params;
  const hardVetoes = checks
    .filter((c) => c.outcome === 'veto')
    .map((c) => ({
      slug: c.slug,
      title: c.title,
      reason: c.vetoReason || c.summary,
    }));

  const advisories: string[] = [];
  for (const c of checks) {
    if (c.outcome === 'veto') advisories.push(`【密码学篡改否决】${c.title}：${c.vetoReason || c.summary}`);
    else if (c.outcome === 'fail') advisories.push(`【异常】${c.title}：${c.summary}`);
    else if (c.outcome === 'warn' || c.outcome === 'indeterminate') advisories.push(`【提示】${c.title}：${c.summary}`);
  }

  let integrityStatus: ImageVerdictBundle['integrityStatus'] = 'unsigned';
  let provenanceStatus: ImageVerdictBundle['provenanceStatus'] = 'no-credentials';
  let provenanceLabel = '无内嵌 C2PA 凭证（来源无法通过密码学证实）';
  let modelSpecificityNote = isOffline
    ? '离线文件仅校验内嵌凭证与像素结构，“是否由某次请求实时生成”不适用'
    : '无密码学子型号声明，仅靠渠道自报字段无法绑定精确型号';

  if (c2pa) {
    const tampered =
      c2pa.failureReasons.includes('SIGNATURE_INVALID') ||
      c2pa.failureReasons.includes('FILE_BINDING_MISMATCH') ||
      c2pa.failureReasons.includes('ASSERTION_HASH_MISMATCH') ||
      c2pa.failureReasons.includes('CERT_CHAIN_BROKEN');

    if (!c2pa.hasContainer) {
      integrityStatus = 'unsigned';
      provenanceStatus = 'no-credentials';
    } else if (tampered) {
      integrityStatus = 'tampered';
      provenanceStatus = 'tampered';
      provenanceLabel = '凭证完整性断裂（签名或像素哈希不匹配）';
      modelSpecificityNote = '文件已被篡改或拼接伪造，凭证归属无效';
    } else if (c2pa.failureReasons.includes('CONTAINER_PARSE_ERROR') || c2pa.failureReasons.includes('UNSUPPORTED_ALGORITHM')) {
      integrityStatus = 'error';
      provenanceStatus = 'untrusted-root';
      provenanceLabel = `存在 C2PA 容器但未能完成验证（${c2pa.failureReasons.join(', ')}）`;
    } else if (c2pa.signatureCryptographicallyValid && c2pa.fileBindingValid) {
      integrityStatus = 'valid';
      if (c2pa.signerTrustedRoot && c2pa.trustedVendor) {
        provenanceStatus = 'trusted-family';
        provenanceLabel = `已验证 ${c2pa.trustedVendor} 官方签发链（${c2pa.coseAlgorithm} · 信任列表 ${c2pa.trustListVersion}）`;
        modelSpecificityNote =
          c2pa.modelSpecificity === 'exact-model'
            ? `凭证声明模型：${c2pa.softwareAgent || c2pa.claimGenerator}`
            : `系列已识别（${c2pa.softwareAgent || c2pa.trustedVendor}），具体子型号未由凭证独立证实`;
      } else {
        provenanceStatus = 'untrusted-root';
        provenanceLabel = 'COSE 签名与文件哈希完整，但证书链未命中内置受信列表';
        modelSpecificityNote = `签发声明=${c2pa.softwareAgent || c2pa.claimGenerator || '未声明'}（未知信任根）`;
      }
    }
  }

  const complianceScore = averageScored(checks, 'compliance');
  const protocolScore = averageScored(checks, 'protocol');

  let trustGrade: TrustGrade | 'UNVERIFIED';
  if (hardVetoes.length > 0 || integrityStatus === 'tampered') {
    trustGrade = 'F';
  } else if (provenanceStatus === 'trusted-family') {
    if (isOffline) {
      trustGrade = 'S';
    } else if (complianceScore === null) {
      trustGrade = 'A';
    } else if (complianceScore >= 85) {
      trustGrade = 'S';
    } else if (complianceScore >= 65) {
      trustGrade = 'A';
    } else {
      trustGrade = 'B';
    }
  } else if (provenanceStatus === 'untrusted-root') {
    trustGrade = complianceScore !== null && complianceScore < 50 ? 'C' : 'B';
  } else {
    // No C2PA credentials: never fabricate an 'S', and never falsely condemn to 'F' solely for lacking C2PA
    if (isOffline) {
      trustGrade = 'UNVERIFIED';
    } else if (complianceScore !== null && complianceScore >= 80) {
      trustGrade = 'B';
    } else if (complianceScore !== null && complianceScore >= 50) {
      trustGrade = 'C';
    } else {
      trustGrade = 'UNVERIFIED';
    }
  }

  let headline: string;
  if (hardVetoes.length > 0) {
    headline = `触发密码学篡改一票否决（${hardVetoes[0].reason}）`;
  } else if (isOffline) {
    headline =
      provenanceStatus === 'trusted-family'
        ? `离线验真通过：${provenanceLabel}（${modelSpecificityNote}）`
        : provenanceStatus === 'no-credentials'
          ? '离线体检完成：文件未携带 C2PA 加密凭证，已输出编码与透明通道结构报告'
          : `离线体检完成：${provenanceLabel}`;
  } else if (provenanceStatus === 'trusted-family') {
    headline = `单次交付来源核验 ${trustGrade} 级：${c2pa?.trustedVendor} 签章与像素哈希完整，本次任务履约 ${complianceScore ?? '--'} 分`;
  } else {
    headline = `单次交付评级 ${trustGrade}：未检出受信官方 C2PA 签章（${declaredModel}），本次任务履约 ${complianceScore ?? '--'} 分`;
  }

  const samplingScopeNote = isOffline
    ? '离线静态核验（0 次外网请求），未执行在线 OCSP/CRL 证书撤销查询。'
    : `本次结论仅针对当前抽样的 ${uniqueImages} 张独立原图，不对整个渠道做长期背书（若混池抽中异常概率为 10%，单次漏检率约 90%）。`;

  return {
    trustGrade,
    provenanceStatus,
    provenanceLabel,
    modelSpecificityNote,
    integrityStatus,
    complianceScore,
    protocolScore,
    hardVetoes,
    advisories,
    headline,
    samplingScopeNote,
  };
}
