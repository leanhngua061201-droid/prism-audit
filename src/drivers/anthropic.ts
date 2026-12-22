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

function buildMessagesUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages') || clean.endsWith('/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function formatAnthropicTurn(turn: ChatTurn): Record<string, unknown> {
  if (turn.rawBlocks && turn.rawBlocks.length > 0) {
    const blocks: unknown[] = [...turn.rawBlocks];
    if (turn.text) blocks.push({ type: 'text', text: turn.text });
    return { role: turn.role, content: blocks };
  }
  const hasImages = Boolean(turn.images && turn.images.length > 0);
  if (!hasImages && !turn.cacheControl) {
    return { role: turn.role, content: turn.text };
  }
  const blocks: Array<Record<string, unknown>> = [];
  if (turn.images) {
    for (const img of turn.images) {
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
      });
    }
  }
  if (turn.text) {
    const textBlock: Record<string, unknown> = { type: 'text', text: turn.text };
    if (turn.cacheControl) {
      textBlock.cache_control = { type: 'ephemeral' };
    }
    blocks.push(textBlock);
  }
  return { role: turn.role, content: blocks };
}

export class AnthropicDriver implements UpstreamDriver {
  readonly dialect = 'anthropic' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async invoke(opts: DriverCallOptions): Promise<DriverCallResult> {
    const started = performance.now();
    const url = buildMessagesUrl(this.spec.baseUrl);
    const thinkingOn = Boolean(opts.thinking?.enabled);
    const budget = opts.thinking?.budgetTokens ?? (opts.thinking?.effort === 'high' ? 4096 : opts.thinking?.effort === 'low' ? 1024 : 2048);
    const desiredMax = opts.maxTokens ?? 1024;
    const maxTokens = thinkingOn ? Math.max(desiredMax, budget + 1024) : desiredMax;

    const body: Record<string, unknown> = {
      model: this.spec.model,
      max_tokens: maxTokens,
      messages: opts.turns.filter((t) => t.role !== 'system').map(formatAnthropicTurn),
      stream: Boolean(opts.stream),
    };

    if (opts.system) {
      if (opts.systemCacheControl) {
        body.system = [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }];
      } else {
        body.system = opts.system;
      }
    }

    if (thinkingOn) {
      body.thinking = { type: 'enabled', budget_tokens: budget };
    } else if (opts.temperature !== undefined) {
      body.temperature = opts.temperature;
    }

    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': this.spec.apiKey,
      'anthropic-version': '2023-06-01',
    };

    let res: Response;
    try {
      res = await fetchWithDeadline(
        url,
        { method: 'POST', headers: reqHeaders, body: JSON.stringify(body) },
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
      const parsed = safeJsonParse<{ error?: { message?: string; type?: string } }>(errText);
      return makeErrorResult(
        this.dialect,
        res.status,
        Math.round(performance.now() - started),
        parsed?.error?.message || errText.slice(0, 300) || `HTTP ${res.status}`,
        headers,
        this.spec.apiKey,
        parsed?.error?.type,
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
      return makeErrorResult(this.dialect, res.status, latencyMs, 'Anthropic 上游返回非 JSON', headers, this.spec.apiKey, 'BAD_JSON', rawText);
    }

    let text = '';
    let thinkingText = '';
    let signature: SignatureArtifact | undefined;
    const toolCalls: ToolInvocation[] = [];

    const blocks = Array.isArray(json.content) ? (json.content as Array<Record<string, unknown>>) : [];
    for (const blk of blocks) {
      if (blk.type === 'text' && typeof blk.text === 'string') {
        text += blk.text;
      } else if (blk.type === 'thinking') {
        if (typeof blk.thinking === 'string') thinkingText += blk.thinking;
        if (typeof blk.signature === 'string' && blk.signature.length > 0) {
          signature = {
            kind: 'anthropic-signature',
            rawValue: blk.signature,
            rawBlock: blk,
          };
        }
      } else if (blk.type === 'tool_use') {
        const inputObj = (blk.input as Record<string, unknown>) ?? {};
        toolCalls.push({
          id: String(blk.id ?? ''),
          name: String(blk.name ?? ''),
          argumentsRaw: JSON.stringify(inputObj),
          argumentsParsed: inputObj,
        });
      }
    }

    const u = (json.usage as Record<string, unknown>) ?? {};
    const inputTokens = Number(u.input_tokens ?? 0) || 0;
    const outputTokens = Number(u.output_tokens ?? 0) || 0;
    const cacheReadTokens = Number(u.cache_read_input_tokens ?? 0) || 0;
    const cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0) || 0;
    const usage = {
      ...zeroUsage(),
      inputTokens: inputTokens + cacheReadTokens + cacheWriteTokens,
      outputTokens,
      reasoningTokens: thinkingText ? Math.round(thinkingText.length / 3.8) : 0,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
    };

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
      ttftMs: null,
      tps: computeTps(outputTokens, latencyMs, null, text.length + thinkingText.length),
      headers,
      resolvedModel: typeof json.model === 'string' ? json.model : undefined,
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
    let resolvedModel: string | undefined;
    const usage = zeroUsage();
    let signature: SignatureArtifact | undefined;

    await readSsePayloads(
      res,
      (_ev, payload) => {
      const obj = safeJsonParse<Record<string, unknown>>(payload);
      if (!obj) return;
      if (obj.type === 'message_start') {
        const msg = (obj.message as Record<string, unknown>) ?? {};
        if (typeof msg.model === 'string') resolvedModel = msg.model;
        const u = (msg.usage as Record<string, unknown>) ?? {};
        usage.cacheReadTokens = Number(u.cache_read_input_tokens ?? 0) || 0;
        usage.cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0) || 0;
        usage.inputTokens = (Number(u.input_tokens ?? 0) || 0) + usage.cacheReadTokens + usage.cacheWriteTokens;
      } else if (obj.type === 'content_block_delta') {
        const delta = (obj.delta as Record<string, unknown>) ?? {};
        if (delta.type === 'text_delta' && typeof delta.text === 'string') {
          if (ttftMs === null && delta.text) ttftMs = Math.round(performance.now() - started);
          text += delta.text;
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
          if (ttftMs === null && delta.thinking) ttftMs = Math.round(performance.now() - started);
          thinkingText += delta.thinking;
        } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
          signature = {
            kind: 'anthropic-signature',
            rawValue: (signature?.rawValue ?? '') + delta.signature,
            rawBlock: { type: 'thinking', thinking: thinkingText, signature: (signature?.rawValue ?? '') + delta.signature },
          };
        }
      } else if (obj.type === 'message_delta') {
        const u = (obj.usage as Record<string, unknown>) ?? {};
        if (u.output_tokens) usage.outputTokens = Number(u.output_tokens) || 0;
      }
    }, timeoutMs, signal);

    usage.totalTokens = usage.inputTokens + usage.outputTokens;
    const latencyMs = Math.round(performance.now() - started);
    return {
      ok: true,
      httpStatus: res.status,
      dialect: this.dialect,
      text,
      thinkingText,
      signature,
      toolCalls: [],
      usage,
      latencyMs,
      ttftMs,
      tps: computeTps(usage.outputTokens, latencyMs, ttftMs, text.length + thinkingText.length),
      headers,
      resolvedModel,
    };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const clean = this.spec.baseUrl.replace(/\/+$/, '').replace(/\/v1\/messages$/, '').replace(/\/messages$/, '');
    const url = clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
    const res = await fetchWithDeadline(
      url,
      {
        method: 'GET',
        headers: {
          'x-api-key': this.spec.apiKey,
          'anthropic-version': '2023-06-01',
        },
      },
      12_000,
      signal,
    );
    if (!res.ok) throw new Error(`拉取 Anthropic 模型列表失败 (HTTP ${res.status})`);
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x)).sort();
  }
}
