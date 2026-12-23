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
  safeJsonParse,
  zeroUsage,
} from './base';
import { DEFAULT_TIMEOUT_MS } from '../core/settings';

function buildResponsesUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/responses')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/responses`;
  return `${clean}/v1/responses`;
}

function formatInputItems(turns: ChatTurn[]): unknown[] {
  const items: unknown[] = [];
  for (const t of turns) {
    if (t.rawBlocks && t.rawBlocks.length > 0) {
      items.push(...t.rawBlocks);
    }
    if (t.role === 'assistant' && !t.text && t.rawBlocks && t.rawBlocks.length > 0) {
      continue;
    }
    if (t.images && t.images.length > 0) {
      const content: Array<Record<string, unknown>> = [];
      if (t.text) content.push({ type: 'input_text', text: t.text });
      for (const img of t.images) {
        content.push({ type: 'input_image', image_url: `data:${img.mimeType};base64,${img.base64}` });
      }
      items.push({ role: t.role, content });
    } else if (t.text) {
      items.push({ role: t.role, content: t.text });
    }
  }
  return items;
}

export class OpenAIResponsesDriver implements UpstreamDriver {
  readonly dialect = 'openai-responses' as const;
  readonly spec: EndpointSpec;

  constructor(spec: EndpointSpec) {
    this.spec = spec;
  }

  async invoke(opts: DriverCallOptions): Promise<DriverCallResult> {
    const first = await this.executeOnce(opts, Boolean(opts.thinking?.includeEncrypted), Boolean(opts.disableThinking));
    if (!first.ok && first.httpStatus === 400 && opts.disableThinking && /reasoning|effort|minimal/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, Boolean(opts.thinking?.includeEncrypted), false);
    }
    // Auto-retry without include: ['reasoning.encrypted_content'] if upstream rejects the include field
    if (!first.ok && first.httpStatus === 400 && opts.thinking?.includeEncrypted && /include|encrypted/i.test(first.errorMessage || first.rawExcerpt || '')) {
      return this.executeOnce(opts, false, Boolean(opts.disableThinking));
    }
    return first;
  }

  private async executeOnce(opts: DriverCallOptions, allowEncryptedInclude: boolean, allowDisableThinking: boolean): Promise<DriverCallResult> {
    const started = performance.now();
    const url = buildResponsesUrl(this.spec.baseUrl);
    const body: Record<string, unknown> = {
      model: this.spec.model,
      input: formatInputItems(opts.turns),
    };
    if (opts.system) body.instructions = opts.system;
    if (opts.maxTokens) body.max_output_tokens = opts.maxTokens;
    if (opts.thinking?.enabled) {
      body.reasoning = { effort: opts.thinking.effort ?? 'medium' };
      if (allowEncryptedInclude) {
        body.include = ['reasoning.encrypted_content'];
      }
    } else if (allowDisableThinking) {
      body.reasoning = { effort: 'minimal' };
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      body.parallel_tool_calls = true;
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
    const rawText = await res.text().catch(() => '');
    const latencyMs = Math.round(performance.now() - started);

    if (!res.ok) {
      const parsed = safeJsonParse<{ error?: { message?: string; code?: string } }>(rawText);
      return makeErrorResult(
        this.dialect,
        res.status,
        latencyMs,
        parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`,
        headers,
        this.spec.apiKey,
        parsed?.error?.code,
        rawText,
      );
    }

    const json = safeJsonParse<Record<string, unknown>>(rawText);
    if (!json) {
      return makeErrorResult(this.dialect, res.status, latencyMs, 'Responses 上游返回非 JSON', headers, this.spec.apiKey, 'BAD_JSON', rawText);
    }

    let text = typeof json.output_text === 'string' ? json.output_text : '';
    let thinkingText = '';
    let signature: SignatureArtifact | undefined;
    const toolCalls: ToolInvocation[] = [];

    const outputs = Array.isArray(json.output) ? (json.output as Array<Record<string, unknown>>) : [];
    for (const item of outputs) {
      if (item.type === 'reasoning') {
        if (Array.isArray(item.summary)) {
          for (const s of item.summary as Array<Record<string, unknown>>) {
            if (typeof s.text === 'string') thinkingText += s.text;
          }
        }
        if (typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0) {
          signature = {
            kind: 'openai-encrypted',
            rawValue: item.encrypted_content,
            rawBlock: item,
          };
        }
      } else if (item.type === 'function_call') {
        const argsRaw = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        toolCalls.push({
          id: String(item.call_id ?? item.id ?? ''),
          name: String(item.name ?? ''),
          argumentsRaw: argsRaw,
          argumentsParsed: safeJsonParse<Record<string, unknown>>(argsRaw) ?? undefined,
        });
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as Array<Record<string, unknown>>) {
          if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string' && !text) {
            text += part.text;
          }
        }
      }
    }

    const u = (json.usage as Record<string, unknown>) ?? {};
    const inDetails = (u.input_tokens_details as Record<string, unknown>) ?? {};
    const outDetails = (u.output_tokens_details as Record<string, unknown>) ?? {};
    const usage = {
      ...zeroUsage(),
      inputTokens: Number(u.input_tokens ?? 0) || 0,
      outputTokens: Number(u.output_tokens ?? 0) || 0,
      reasoningTokens: Number(outDetails.reasoning_tokens ?? 0) || 0,
      cacheReadTokens: Number(inDetails.cached_tokens ?? 0) || 0,
      totalTokens: Number(u.total_tokens ?? 0) || 0,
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
      tps: computeTps(usage.outputTokens, latencyMs, null, text.length + thinkingText.length),
      headers,
      resolvedModel: typeof json.model === 'string' ? json.model : undefined,
    };
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const clean = this.spec.baseUrl.replace(/\/+$/, '').replace(/\/responses$/, '');
    const url = clean.endsWith('/v1') ? `${clean}/models` : `${clean}/v1/models`;
    const res = await fetchWithDeadline(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${this.spec.apiKey}` } },
      12_000,
      signal,
    );
    if (!res.ok) throw new Error(`拉取模型列表失败 (HTTP ${res.status})`);
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x)).sort();
  }
}
