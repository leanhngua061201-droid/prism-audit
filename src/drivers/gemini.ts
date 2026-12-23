import type {
  ChatTurn,
  DriverCallOptions,
  DriverCallResult,
  EndpointSpec,
  SignatureArtifact,
  ToolInvocation,
  UpstreamDriver,
} from '../types';
import {
  computeTps,
  extractForensicHeaders,
  fetchWithDeadline,
  makeErrorResult,
  readSsePayloads,
  safeJsonParse,
  zeroUsage,
} from './base';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';

function buildGeminiUrl(baseUrl: string, model: string, stream: boolean): string {
  const clean = baseUrl.replace(/\/+$/, '');
  const cleanModel = model.replace(/^models\//, '');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  if (clean.includes('/v1beta')) {
    return `${clean}/models/${encodeURIComponent(cleanModel)}:${action}`;
  }
  return `${clean}/v1beta/models/${encodeURIComponent(cleanModel)}:${action}`;
}

function buildGeminiHeaders(baseUrl: string, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
  };
  // Never send Authorization: Bearer to official Google endpoints or AIza keys (triggers Google OAuth 401)
  const isOfficialGoogle = /googleapis\.com/i.test(baseUrl) || apiKey.startsWith('AIza');
  if (!isOfficialGoogle) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function formatGeminiTurn(turn: ChatTurn): Record<string, unknown> {
  const role = turn.role === 'assistant' ? 'model' : 'user';
  if (turn.rawBlocks && turn.rawBlocks.length > 0) {
    const parts: unknown[] = [...turn.rawBlocks];
    if (turn.text) parts.push({ text: turn.text });
    return { role, parts };
  }
  const parts: Array<Record<string, unknown>> = [];
  if (turn.text) parts.push({ text: turn.text });
  if (turn.images) {
    for (const img of turn.images) {
      parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
    }
  }
  return { role, parts };
}

export class GeminiDriver implements UpstreamDriver {
  readonly dialect = 'gemini' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async invoke(opts: DriverCallOptions): Promise<DriverCallResult> {
    const first = await this.executeOnce(opts, Boolean(opts.thinking?.enabled), Boolean(opts.disableThinking));
    if (!first.ok && first.httpStatus === 400 && (opts.thinking?.enabled || opts.disableThinking) && /thinking/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, false, false);
    }
    return first;
  }

  private async executeOnce(opts: DriverCallOptions, allowThinking: boolean, allowDisableThinking: boolean): Promise<DriverCallResult> {
    const started = performance.now();
    const url = buildGeminiUrl(this.spec.baseUrl, this.spec.model, Boolean(opts.stream));
    const generationConfig: Record<string, unknown> = {};
    if (opts.maxTokens) generationConfig.maxOutputTokens = opts.maxTokens;
    if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
    if (allowThinking && opts.thinking?.enabled) {
      const budget = opts.thinking.budgetTokens ?? (opts.thinking.effort === 'high' ? 4096 : opts.thinking.effort === 'low' ? 512 : 2048);
      generationConfig.thinkingConfig = {
        thinkingBudget: budget,
        includeThoughts: true,
      };
    } else if (allowDisableThinking) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const body: Record<string, unknown> = {
      contents: opts.turns.filter((t) => t.role !== 'system').map(formatGeminiTurn),
      generationConfig,
    };
    if (opts.system) {
      body.systemInstruction = { parts: [{ text: opts.system }] };
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: opts.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }

    let res: Response;
    try {
      res = await fetchWithDeadline(
        url,
        {
          method: 'POST',
          headers: buildGeminiHeaders(this.spec.baseUrl, this.spec.apiKey),
          body: JSON.stringify(body),
        },
        opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        opts.signal,
      );
    } catch (err) {
      return makeErrorResult(
        this.dialect,
        0,
        Math.round(performance.now() - started),
        err instanceof Error ? err.message : String(err),
        {},
        this.spec.apiKey,
        'NETWORK_ERROR',
      );
    }

    const headers = extractForensicHeaders(res.headers);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const parsed = safeJsonParse<{ error?: { message?: string; status?: string } }>(errText);
      return makeErrorResult(
        this.dialect,
        res.status,
        Math.round(performance.now() - started),
        parsed?.error?.message || errText.slice(0, 300) || `HTTP ${res.status}`,
        headers,
        this.spec.apiKey,
        parsed?.error?.status,
        errText,
      );
    }

    if (opts.stream) {
      try {
        return await this.consumeStream(res, started, headers, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal);
      } catch (err) {
        return makeErrorResult(
          this.dialect,
          0,
          Math.round(performance.now() - started),
          err instanceof Error ? err.message : String(err),
          headers,
          this.spec.apiKey,
          'STREAM_TIMEOUT',
        );
      }
    }

    const rawText = await res.text();
    const latencyMs = Math.round(performance.now() - started);
    const json = safeJsonParse<Record<string, unknown>>(rawText);
    if (!json) {
      return makeErrorResult(this.dialect, res.status, latencyMs, 'Gemini 上游返回非 JSON', headers, this.spec.apiKey, 'BAD_JSON', rawText);
    }

    const parsed = parseGeminiResponseBody(json);
    return {
      ok: true,
      httpStatus: res.status,
      dialect: this.dialect,
      text: parsed.text,
      thinkingText: parsed.thinkingText,
      signature: parsed.signature,
      toolCalls: parsed.toolCalls,
      usage: parsed.usage,
      latencyMs,
      ttftMs: null,
      tps: computeTps(parsed.usage.outputTokens, latencyMs, null, parsed.text.length + parsed.thinkingText.length),
      headers,
      resolvedModel: typeof json.modelVersion === 'string' ? json.modelVersion : undefined,
    };
  }

  private async consumeStream(
    res: Response,
    started: number,
    headers: Record<string, string>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<DriverCallResult> {
    let text = '';
    let thinkingText = '';
    let ttftMs: number | null = null;
    let signature: SignatureArtifact | undefined;
    let usage = zeroUsage();
    const toolCalls: ToolInvocation[] = [];
    let resolvedModel: string | undefined;

    await readSsePayloads(
      res,
      (_ev, payload) => {
      const chunk = safeJsonParse<Record<string, unknown>>(payload);
      if (!chunk) return;
      if (typeof chunk.modelVersion === 'string' && !resolvedModel) resolvedModel = chunk.modelVersion;
      const part = parseGeminiResponseBody(chunk);
      if ((part.text || part.thinkingText) && ttftMs === null) {
        ttftMs = Math.round(performance.now() - started);
      }
      text += part.text;
      thinkingText += part.thinkingText;
      if (part.signature) signature = part.signature;
      if (part.toolCalls.length > 0) toolCalls.push(...part.toolCalls);
      if (part.usage.totalTokens > 0) usage = part.usage;
    }, timeoutMs, signal);

    const latencyMs = Math.round(performance.now() - started);
    return {
      ok: true,
      httpStatus: res.status,
      dialect: this.dialect,
      text,
      thinkingText,
      signature,
      toolCalls,
      usage,
      latencyMs,
      ttftMs,
      tps: computeTps(usage.outputTokens, latencyMs, ttftMs, text.length + thinkingText.length),
      headers,
      resolvedModel,
    };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const clean = this.spec.baseUrl.replace(/\/+$/, '');
    const url = clean.includes('/v1beta') ? `${clean}/models` : `${clean}/v1beta/models`;
    const res = await fetchWithDeadline(
      url,
      { method: 'GET', headers: buildGeminiHeaders(this.spec.baseUrl, this.spec.apiKey) },
      12_000,
      signal,
    );
    if (!res.ok) throw new Error(`拉取 Gemini 模型列表失败 (HTTP ${res.status})`);
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    return (data.models ?? [])
      .map((m) => (m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
  }
}

function parseGeminiResponseBody(json: Record<string, unknown>) {
  let text = '';
  let thinkingText = '';
  let signature: SignatureArtifact | undefined;
  const toolCalls: ToolInvocation[] = [];

  const candidates = Array.isArray(json.candidates) ? (json.candidates as Array<Record<string, unknown>>) : [];
  const content = (candidates[0]?.content as Record<string, unknown>) ?? {};
  const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];

  for (const p of parts) {
    if (p.thought === true && typeof p.text === 'string') {
      thinkingText += p.text;
    } else if (typeof p.text === 'string') {
      text += p.text;
    }
    if (typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0) {
      signature = {
        kind: 'gemini-thought-sig',
        rawValue: p.thoughtSignature,
        rawBlock: p,
      };
    }
    if (p.functionCall && typeof p.functionCall === 'object') {
      const fc = p.functionCall as Record<string, unknown>;
      const argsObj = (fc.args as Record<string, unknown>) ?? {};
      toolCalls.push({
        id: `gm_${toolCalls.length + 1}`,
        name: String(fc.name ?? ''),
        argumentsRaw: JSON.stringify(argsObj),
        argumentsParsed: argsObj,
      });
    }
  }

  const um = (json.usageMetadata as Record<string, unknown>) ?? {};
  const inputTokens = Number(um.promptTokenCount ?? 0) || 0;
  const outputTokens = Number(um.candidatesTokenCount ?? 0) || 0;
  const reasoningTokens = Number(um.thoughtsTokenCount ?? 0) || 0;
  const cacheReadTokens = Number(um.cachedContentTokenCount ?? 0) || 0;
  const totalTokens = Number(um.totalTokenCount ?? inputTokens + outputTokens + reasoningTokens) || 0;

  return {
    text,
    thinkingText,
    signature,
    toolCalls,
    usage: { inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens: 0, totalTokens },
  };
}
