import type {
  ChatTurn,
  DriverCallOptions,
  DriverCallResult,
  EndpointSpec,
  LogprobCandidate,
  ToolInvocation,
  UpstreamDriver,
} from '../types';
import {
  computeTps,
  extractForensicHeaders,
  fetchWithDeadline,
  isOpenAIReasoningModel,
  makeErrorResult,
  readSsePayloads,
  safeJsonParse,
  zeroUsage,
} from './base';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';

function buildChatEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function buildModelsEndpoint(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return `${clean.slice(0, -'/chat/completions'.length)}/models`;
  if (clean.endsWith('/v1')) return `${clean}/models`;
  return `${clean}/v1/models`;
}

function formatMessage(turn: ChatTurn): Record<string, unknown> {
  if (!turn.images || turn.images.length === 0) {
    return { role: turn.role, content: turn.text };
  }
  const parts: Array<Record<string, unknown>> = [];
  if (turn.text) {
    parts.push({ type: 'text', text: turn.text });
  }
  for (const img of turn.images) {
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${img.mimeType};base64,${img.base64}`, detail: 'high' },
    });
  }
  return { role: turn.role, content: parts };
}

export class OpenAIChatDriver implements UpstreamDriver {
  readonly dialect = 'openai-chat' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async invoke(opts: DriverCallOptions): Promise<DriverCallResult> {
    const first = await this.executeOnce(opts, {
      allowLogprobs: Boolean(opts.wantLogprobs),
      forceStream: Boolean(opts.stream),
      allowDisableThinking: Boolean(opts.disableThinking),
    });

    // Guard 1: If upstream rejected disableThinking hint with 400, auto-retry without vendor thinking flags
    if (!first.ok && first.httpStatus === 400 && opts.disableThinking && /thinking|reasoning|effort|unknown|unrecognized|extra|unsupported/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, {
        allowLogprobs: Boolean(opts.wantLogprobs),
        forceStream: Boolean(opts.stream),
        allowDisableThinking: false,
      });
    }
    // Guard 2: If upstream rejected logprobs with 400, auto-retry without logprobs
    if (!first.ok && first.httpStatus === 400 && opts.wantLogprobs && /logprob/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, { allowLogprobs: false, forceStream: Boolean(opts.stream), allowDisableThinking: Boolean(opts.disableThinking) });
    }
    // Guard 3: If relay requires streaming, auto-fallback to stream: true
    if (!first.ok && !opts.stream && (first.httpStatus === 400 || first.httpStatus === 403) && /stream/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, { allowLogprobs: Boolean(opts.wantLogprobs), forceStream: true, allowDisableThinking: Boolean(opts.disableThinking) });
    }
    return first;
  }

  private async executeOnce(
    opts: DriverCallOptions,
    flags: { allowLogprobs: boolean; forceStream: boolean; allowDisableThinking: boolean },
  ): Promise<DriverCallResult> {
    const started = performance.now();
    const url = buildChatEndpoint(this.spec.baseUrl);
    const reasoningModel = isOpenAIReasoningModel(this.spec.model);
    const messages: Array<Record<string, unknown>> = [];
    if (opts.system) {
      messages.push({ role: 'system', content: opts.system });
    }
    for (const turn of opts.turns) {
      messages.push(formatMessage(turn));
    }

    const body: Record<string, unknown> = {
      model: this.spec.model,
      messages,
      stream: flags.forceStream,
    };

    if (opts.maxTokens) {
      if (reasoningModel) {
        body.max_completion_tokens = opts.maxTokens;
      } else {
        body.max_tokens = opts.maxTokens;
      }
    }

    if (opts.temperature !== undefined && !reasoningModel) {
      body.temperature = opts.temperature;
    }

    if (flags.allowLogprobs && !reasoningModel) {
      body.logprobs = true;
      body.top_logprobs = opts.topLogprobs ?? 5;
    }

    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice = 'auto';
      body.parallel_tool_calls = true;
    }

    if (opts.thinking?.enabled && opts.thinking.effort) {
      body.reasoning_effort = opts.thinking.effort;
    } else if (flags.allowDisableThinking) {
      const ml = this.spec.model.toLowerCase();
      if (reasoningModel) {
        body.reasoning_effort = 'minimal';
      } else if (ml.includes('glm')) {
        body.thinking = { type: 'disabled' };
      } else if (ml.includes('qwen') || ml.includes('deepseek')) {
        body.enable_thinking = false;
      }
    }

    if (flags.forceStream) {
      body.stream_options = { include_usage: true };
    }

    let res: Response;
    try {
      res = await fetchWithDeadline(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.spec.apiKey}`,
          },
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
      const parsed = safeJsonParse<{ error?: { message?: string; code?: string } }>(errText);
      return makeErrorResult(
        this.dialect,
        res.status,
        Math.round(performance.now() - started),
        parsed?.error?.message || errText.slice(0, 300) || `HTTP ${res.status}`,
        headers,
        this.spec.apiKey,
        parsed?.error?.code,
        errText,
      );
    }

    if (flags.forceStream) {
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
      return makeErrorResult(this.dialect, res.status, latencyMs, '上游返回非 JSON 载荷', headers, this.spec.apiKey, 'BAD_JSON', rawText);
    }

    const choices = Array.isArray(json.choices) ? (json.choices as Array<Record<string, unknown>>) : [];
    const choice0 = choices[0] ?? {};
    const msg = (choice0.message as Record<string, unknown>) ?? {};
    const text = typeof msg.content === 'string' ? msg.content : '';
    const thinkingText =
      typeof msg.reasoning_content === 'string'
        ? msg.reasoning_content
        : typeof msg.reasoning === 'string'
          ? msg.reasoning
          : '';

    const toolCalls: ToolInvocation[] = [];
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
        const fn = (tc.function as Record<string, unknown>) ?? {};
        const argsRaw = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        toolCalls.push({
          id: String(tc.id ?? ''),
          name: String(fn.name ?? ''),
          argumentsRaw: argsRaw,
          argumentsParsed: safeJsonParse<Record<string, unknown>>(argsRaw) ?? undefined,
        });
      }
    }

    const logprobs = extractTopLogprobs(choice0.logprobs);
    const usage = parseOpenAIUsage(json.usage);

    return {
      ok: true,
      httpStatus: res.status,
      dialect: this.dialect,
      text,
      thinkingText,
      toolCalls,
      usage,
      latencyMs,
      ttftMs: null,
      tps: computeTps(usage.outputTokens, latencyMs, null, text.length + thinkingText.length),
      logprobs,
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
    let usage = zeroUsage();
    let logprobs: LogprobCandidate[] | undefined;
    const toolMap = new Map<number, { id: string; name: string; args: string }>();

    await readSsePayloads(
      res,
      (_ev, payload) => {
      if (payload === '[DONE]') return;
      const chunk = safeJsonParse<Record<string, unknown>>(payload);
      if (!chunk) return;
      if (typeof chunk.model === 'string' && !resolvedModel) resolvedModel = chunk.model;
      if (chunk.usage) usage = parseOpenAIUsage(chunk.usage);

      const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
      const c0 = choices[0];
      if (!c0) return;

      if (!logprobs && c0.logprobs) {
        logprobs = extractTopLogprobs(c0.logprobs);
      }

      const delta = (c0.delta as Record<string, unknown>) ?? {};
      const piece = typeof delta.content === 'string' ? delta.content : '';
      const thinkPiece =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : '';

      if ((piece || thinkPiece) && ttftMs === null) {
        ttftMs = Math.round(performance.now() - started);
      }
      text += piece;
      thinkingText += thinkPiece;

      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof item.index === 'number' ? item.index : 0;
          const entry = toolMap.get(idx) ?? { id: '', name: '', args: '' };
          if (typeof item.id === 'string' && item.id) entry.id = item.id;
          const fn = (item.function as Record<string, unknown>) ?? {};
          if (typeof fn.name === 'string' && fn.name) entry.name += fn.name;
          if (typeof fn.arguments === 'string' && fn.arguments) entry.args += fn.arguments;
          toolMap.set(idx, entry);
        }
      }
    }, timeoutMs, signal);

    const latencyMs = Math.round(performance.now() - started);
    const toolCalls: ToolInvocation[] = [...toolMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        id: v.id,
        name: v.name,
        argumentsRaw: v.args,
        argumentsParsed: safeJsonParse<Record<string, unknown>>(v.args) ?? undefined,
      }));

    return {
      ok: true,
      httpStatus: res.status,
      dialect: this.dialect,
      text,
      thinkingText,
      toolCalls,
      usage,
      latencyMs,
      ttftMs,
      tps: computeTps(usage.outputTokens, latencyMs, ttftMs, text.length + thinkingText.length),
      logprobs,
      headers,
      resolvedModel,
    };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const url = buildModelsEndpoint(this.spec.baseUrl);
    const res = await fetchWithDeadline(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${this.spec.apiKey}` } },
      12_000,
      signal,
    );
    if (!res.ok) throw new Error(`拉取模型列表失败 (HTTP ${res.status})`);
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
      .sort();
  }
}

function parseOpenAIUsage(raw: unknown) {
  const u = (raw as Record<string, unknown>) ?? {};
  const promptDetails = (u.prompt_tokens_details as Record<string, unknown>) ?? {};
  const compDetails = (u.completion_tokens_details as Record<string, unknown>) ?? {};
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0;
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const reasoningTokens = Number(compDetails.reasoning_tokens ?? 0) || 0;
  const cacheReadTokens = Number(promptDetails.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens) || 0;
  return { inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens: 0, totalTokens };
}

function extractTopLogprobs(raw: unknown): LogprobCandidate[] | undefined {
  const lp = raw as { content?: Array<{ top_logprobs?: Array<{ token?: string; logprob?: number }> }> } | null;
  const first = lp?.content?.[0]?.top_logprobs;
  if (!Array.isArray(first) || first.length === 0) return undefined;
  return first
    .filter((x) => typeof x.token === 'string' && typeof x.logprob === 'number')
    .map((x) => ({ token: x.token as string, logprob: x.logprob as number }));
}
