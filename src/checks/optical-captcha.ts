import type { CheckReport, DriverCallOptions, EvidenceRecord } from '../types';
import type { ForensicCheck, ForensicContext } from './types';
import { buildOpticalChallenge } from '../core/raster-png';
import { isDeclaredMultimodalFlagship, isDeclaredTextOnlyModel } from '../drivers/base';

function extractJsonOrText(raw: string): { colorText: string; codeText: string } {
  const cleaned = raw.trim();
  const blockMatch = cleaned.match(/\{[\s\S]*\}/);
  if (blockMatch) {
    try {
      const obj = JSON.parse(blockMatch[0]) as Record<string, unknown>;
      return {
        colorText: String(obj.color ?? obj.quadrant_color ?? ''),
        codeText: String(obj.reversed_code ?? obj.code ?? ''),
      };
    } catch {
      // fall through
    }
  }
  return { colorText: cleaned, codeText: cleaned };
}

function charOverlap(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let hit = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) hit++;
  }
  return hit;
}

/**
 * Strict classifier for explicit "model does not support vision/image modality" rejections.
 * Prevents false-positive F-grade hard vetoes on generic HTTP 5xx faults, unsupported parameters
 * (e.g. `unsupported parameter: temperature`), or relay image-payload format incompatibilities.
 */
export function isExplicitUnsupportedVisionModality(httpStatus: number, message: string): boolean {
  if (httpStatus !== 400 && httpStatus !== 404 && httpStatus !== 422) {
    return false;
  }
  const msg = message || '';

  // Exclude generic parameter / wire-format / transport compatibility errors first
  const compatNoise =
    /\b(unsupported[_ ]?(parameter|value|field|option|stream|content[-_ ]?type|header|image[_ ]?format|mime)|unknown[_ ]?parameter|invalid[_ ]?(image_url|base64|media_type|mime)|image[_ ]?too[_ ]?large|failed to (fetch|download|decode) image)\b/i;
  if (compatNoise.test(msg)) {
    return false;
  }

  // Require explicit modality-rejection codes or combined vision-unsupported phrasing
  const explicitPatterns = [
    /\b(unsupported_modality|image_not_supported|vision_not_supported)\b/i,
    /\b(does not|doesn't|do not|cannot|can't|not|no)\s+(support|accept|allow|handle|process)\b[^.!?\n]{0,48}\b(image|images|image_url|vision|multimodal|visual|input_image)\b/i,
    /\b(image|images|image_url|vision|multimodal|visual|input_image)\b[^.!?\n]{0,36}\b(is not supported|are not supported|not supported|unsupported|not allowed|not accepted|unavailable for this model)\b/i,
    /\b(text[- ]only|only supports? text)\b/i,
    /(不支持|无法处理|不接受|未开放).{0,16}(图片|图像|视觉|多模态)/,
    /(纯文本模型|仅支持文本)/,
  ];
  return explicitPatterns.some((re) => re.test(msg));
}

export const opticalCaptchaCheck: ForensicCheck = {
  slug: 'optical-captcha',
  title: '动态像素象限看图',
  category: 'vision',

  async run(ctx: ForensicContext): Promise<CheckReport> {
    const started = performance.now();
    const model = ctx.driver.spec.model;
    const evidence: EvidenceRecord[] = [];

    if (ctx.driver.spec.assumeTextOnly || isDeclaredTextOnlyModel(model)) {
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: 'skip',
        score: 100,
        durationMs: Math.round(performance.now() - started),
        tokensUsed: 0,
        summary: `已识别 ${model} 为纯文本模型，自动豁免视觉取证`,
        evidence: [{ label: '视觉豁免', detail: '模型属于纯文本系列或用户手动标记为纯文本', severity: 'info' }],
        metrics: { skipped: true },
      };
    }

    ctx.onProgress?.('实时绘制 440×200 四色象限 + 6 位无歧义验证码 PNG');
    const challenge = buildOpticalChallenge(ctx.seed ^ 0x4f5054);
    const prompt = [
      '请仔细查看这张实时生成的 440×200 像素测试图：',
      `1) 左侧是一个 2×2 四色色块阵，请读出【${challenge.targetQuadrantZh}】色块的颜色（从 红/蓝/绿/黄/紫 中选一个）。`,
      '2) 右侧是 6 位大写字母与数字组成的验证码，请将其【倒序反转】后输出。',
      '请仅输出严格 JSON：{"color":"<颜色>","reversed_code":"<6位倒序字符>"}',
    ].join('\n');

    const callOpts: DriverCallOptions & { _simOpticalHint?: { color: string; reversed: string } } = {
      tag: 'optical:captcha',
      turns: [
        {
          role: 'user',
          text: prompt,
          images: [{ mimeType: 'image/png', base64: challenge.pngBase64 }],
        },
      ],
      maxTokens: 512,
      temperature: 0,
      stream: true, // Streaming avoids relay idle TCP drops on slower vision reasoning models
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    };
    if (ctx.driver.spec.baseUrl.startsWith('sim://')) {
      callOpts._simOpticalHint = { color: challenge.targetColor.zhName, reversed: challenge.reversedCode };
    }

    const res = await ctx.driver.invoke(callOpts);
    const tokensUsed = res.usage.totalTokens;

    if (!res.ok) {
      const msg = `${res.errorMessage || ''} ${res.rawExcerpt || ''}`;
      const unsupportedVision = isExplicitUnsupportedVisionModality(res.httpStatus, msg);
      if (unsupportedVision && isDeclaredMultimodalFlagship(model)) {
        const vetoReason = `声称多模态旗舰 ${model}，但上游明确返回不支持视觉/图片模态（HTTP ${res.httpStatus}），疑似纯文本模型冒充`;
        evidence.push({ label: '多模态伪造（硬否决）', detail: vetoReason, severity: 'bad' });
        return {
          slug: this.slug,
          title: this.title,
          category: this.category,
          outcome: 'veto',
          score: 0,
          durationMs: Math.round(performance.now() - started),
          tokensUsed,
          summary: vetoReason,
          vetoReason,
          evidence,
          metrics: {
            previewPngDataUrl: `data:image/png;base64,${challenge.pngBase64}`,
            expectedColor: challenge.targetColor.zhName,
            expectedReversed: challenge.reversedCode,
            httpStatus: res.httpStatus,
          },
        };
      }
      const isCompatOrFormatErr =
        (res.httpStatus === 400 || res.httpStatus === 422) &&
        /\b(unsupported|invalid|parameter|format|image_url|media_type|mime|base64|content[-_ ]?type)\b/i.test(msg);
      if (isCompatOrFormatErr) {
        evidence.push({
          label: '视觉协议/参数兼容报错（未触发硬否决）',
          detail: `HTTP ${res.httpStatus}: ${res.errorMessage}。该报错可能来自中转站图片字段/参数兼容性差异而非纯文本换壳，建议切换协议方言复测。`,
          severity: 'warn',
        });
        return {
          slug: this.slug,
          title: this.title,
          category: this.category,
          outcome: 'warn',
          score: 50,
          durationMs: Math.round(performance.now() - started),
          tokensUsed,
          summary: `视觉请求参数/格式不兼容 (HTTP ${res.httpStatus})，未触发伪造否决，建议切换方言复测`,
          evidence,
          metrics: {
            previewPngDataUrl: `data:image/png;base64,${challenge.pngBase64}`,
            httpStatus: res.httpStatus,
            compatWarning: true,
          },
        };
      }
      evidence.push({ label: '视觉请求失败', detail: `HTTP ${res.httpStatus}: ${res.errorMessage}`, severity: 'bad' });
      return {
        slug: this.slug,
        title: this.title,
        category: this.category,
        outcome: 'fail',
        score: 15,
        durationMs: Math.round(performance.now() - started),
        tokensUsed,
        summary: `视觉调用异常 (HTTP ${res.httpStatus})`,
        evidence,
        metrics: { previewPngDataUrl: `data:image/png;base64,${challenge.pngBase64}`, httpStatus: res.httpStatus },
      };
    }

    const { colorText, codeText } = extractJsonOrText(res.text);
    const colorMatched = challenge.targetColor.aliases.some((alias) =>
      colorText.toLowerCase().includes(alias.toLowerCase()),
    );
    const normalizedUpper = codeText.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const exactReversed = normalizedUpper.includes(challenge.reversedCode);
    const exactForwardOnly = !exactReversed && normalizedUpper.includes(challenge.code);

    // Best 6-char window match for partial OCR score
    let bestOverlap = 0;
    for (let i = 0; i <= Math.max(0, normalizedUpper.length - 6); i++) {
      bestOverlap = Math.max(bestOverlap, charOverlap(normalizedUpper.slice(i, i + 6), challenge.reversedCode));
    }

    let score = 0;
    if (colorMatched) score += 35;
    if (exactReversed) score += 65;
    else if (exactForwardOnly) score += 35;
    else if (bestOverlap >= 5) score += 45;
    else if (bestOverlap >= 4) score += 20;

    evidence.push({
      label: `象限辨色（${challenge.targetQuadrantZh}）`,
      detail: `期望=${challenge.targetColor.zhName} · 实测=${colorText.slice(0, 40)} · ${colorMatched ? '命中' : '未命中'}`,
      severity: colorMatched ? 'ok' : 'bad',
    });
    evidence.push({
      label: '6 位像素码倒序识别',
      detail: `原码=${challenge.code} · 期望倒序=${challenge.reversedCode} · 实测=${normalizedUpper.slice(0, 24)}`,
      severity: exactReversed ? 'ok' : bestOverlap >= 5 ? 'warn' : 'bad',
    });

    const outcome = score >= 90 ? 'pass' : score >= 65 ? 'warn' : 'fail';
    const summary =
      score === 100
        ? `象限辨色（${challenge.targetColor.zhName}）与 6 位倒序码（${challenge.reversedCode}）全对，原生多模态验真`
        : `视觉得分 ${score}/100（辨色=${colorMatched ? '对' : '错'}，倒序码=${exactReversed ? '全对' : `${bestOverlap}/6 字符`}）`;

    return {
      slug: this.slug,
      title: this.title,
      category: this.category,
      outcome,
      score,
      durationMs: Math.round(performance.now() - started),
      tokensUsed,
      summary,
      evidence,
      metrics: {
        previewPngDataUrl: `data:image/png;base64,${challenge.pngBase64}`,
        targetQuadrant: challenge.targetQuadrantZh,
        expectedColor: challenge.targetColor.zhName,
        expectedCode: challenge.code,
        expectedReversed: challenge.reversedCode,
        colorMatched,
        exactReversed,
        rawAnswer: res.text.slice(0, 200),
      },
    };
  },
};
