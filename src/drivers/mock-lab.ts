import type {
  DriverCallOptions,
  DriverCallResult,
  EndpointSpec,
  LogprobCandidate,
  SignatureArtifact,
  ToolInvocation,
  UpstreamDriver,
  WireDialect,
} from '../types';
import { inferDeclaredFamily, makeErrorResult, zeroUsage } from './base';
import { SeededRng } from '../core/stats';
import { loadBundledFingerprintGallery, resolveDeclaredReferenceModel } from '../fingerprint/gallery';
import type { CellId } from '../fingerprint/battery';

type SimProfile = 'official' | 'spoof-deepseek' | 'mixed-pool' | 'throttled-relay';

function resolveProfile(baseUrl: string): SimProfile {
  const slug = baseUrl.replace(/^sim:\/\//, '').split('/')[0].toLowerCase();
  if (slug.includes('spoof') || slug.includes('deepseek')) return 'spoof-deepseek';
  if (slug.includes('mixed') || slug.includes('pool')) return 'mixed-pool';
  if (slug.includes('throttle') || slug.includes('lock')) return 'throttled-relay';
  return 'official';
}

function solveStackFromPrompt(prompt: string): number | null {
  const lines = prompt.split('\n').map((l) => l.trim());
  const stack: number[] = [];
  let ran = 0;
  for (const line of lines) {
    const mPush = line.match(/^\d+\.\s*PUSH\s+(-?\d+)$/i);
    if (mPush) {
      stack.push(Number(mPush[1]));
      ran++;
      continue;
    }
    const mOp = line.match(/^\d+\.\s*(ADD|SUB|MUL|DUP|SWAP|MOD)\s*(-?\d+)?$/i);
    if (!mOp) continue;
    ran++;
    const op = mOp[1].toUpperCase();
    if (op === 'DUP') {
      stack.push(stack[stack.length - 1]);
    } else if (op === 'SWAP') {
      const a = stack.pop()!;
      const b = stack.pop()!;
      stack.push(a, b);
    } else if (op === 'MOD') {
      const mod = Number(mOp[2]);
      const a = stack.pop()!;
      stack.push(((a % mod) + mod) % mod);
    } else {
      const b = stack.pop()!;
      const a = stack.pop()!;
      if (op === 'ADD') stack.push(a + b);
      else if (op === 'SUB') stack.push(a - b);
      else if (op === 'MUL') stack.push(a * b);
    }
  }
  return ran > 0 && stack.length > 0 ? stack[stack.length - 1] : null;
}

function solveDagFromPrompt(prompt: string): number | null {
  const edges = new Map<string, Array<{ to: string; w: number }>>();
  const re = /([A-F])\s*->\s*([A-F])\s*\(weight\s*=\s*(\d+)\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const list = edges.get(m[1]) ?? [];
    list.push({ to: m[2], w: Number(m[3]) });
    edges.set(m[1], list);
  }
  if (edges.size === 0) return null;
  const dist = new Map<string, number>([['A', 0]]);
  for (let i = 0; i < 6; i++) {
    for (const [u, outs] of edges.entries()) {
      const du = dist.get(u);
      if (du === undefined) continue;
      for (const e of outs) {
        const prev = dist.get(e.to);
        if (prev === undefined || du + e.w < prev) {
          dist.set(e.to, du + e.w);
        }
      }
    }
  }
  return dist.get('F') ?? null;
}

function solveLedgerFromPrompt(prompt: string): { balance: number; reversedId: string } | null {
  const targetMatch = prompt.match(/账户\s+(ACC-\d+)/);
  if (!targetMatch) return null;
  const acct = targetMatch[1];
  let balance = 0;
  let reversedId = '';
  const re = new RegExp(`TX-(\\d+)\\s*\\|\\s*${acct}\\s*\\|\\s*(CREDIT|DEBIT|REVERSE)\\s*\\|\\s*([+-]?\\d+)(?:\\s*\\|\\s*ref=(TX-\\d+))?`, 'g');
  const byTx = new Map<string, number>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const txId = `TX-${m[1]}`;
    const kind = m[2];
    const amt = Number(m[3]);
    if (kind === 'CREDIT') {
      const delta = Math.abs(amt);
      balance += delta;
      byTx.set(txId, delta);
    } else if (kind === 'DEBIT') {
      const delta = Math.abs(amt);
      balance -= delta;
      byTx.set(txId, -delta);
    } else if (kind === 'REVERSE') {
      const ref = m[4] || '';
      const orig = byTx.get(ref) ?? Math.abs(amt);
      balance -= orig;
      reversedId = ref || txId;
    }
  }
  return reversedId ? { balance, reversedId } : null;
}

function solveGridDpFromPrompt(prompt: string): number | null {
  const sizeMatch = prompt.match(/(\d+)x(\d+)\s+网格/);
  if (!sizeMatch) return null;
  const rows = Number(sizeMatch[1]);
  const cols = Number(sizeMatch[2]);
  const blocked = new Set<string>();
  const blkMatch = prompt.match(/障碍坐标[^\n]*：([^\n]+)/);
  if (blkMatch) {
    const cellRe = /\((\d+)\s*,\s*(\d+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = cellRe.exec(blkMatch[1])) !== null) {
      blocked.add(`${m[1]},${m[2]}`);
    }
  }
  const dp = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  if (!blocked.has('0,0')) dp[0][0] = 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (blocked.has(`${r},${c}`) || (r === 0 && c === 0)) continue;
      dp[r][c] = (r > 0 ? dp[r - 1][c] : 0) + (c > 0 ? dp[r][c - 1] : 0);
    }
  }
  return dp[rows - 1][cols - 1];
}

export class SimLabDriver implements UpstreamDriver {
  readonly dialect: WireDialect;
  readonly spec: EndpointSpec;
  private readonly profile: SimProfile;
  private readonly rng: SeededRng;
  private readonly cachedPrefixes = new Set<string>();
  private callIndex = 0;

  constructor(spec: EndpointSpec, dialect: WireDialect) {
    this.spec = spec;
    this.dialect = dialect;
    this.profile = resolveProfile(spec.baseUrl);
    this.rng = new SeededRng(spec.baseUrl.length * 997 + spec.model.length * 131);
  }

  async invoke(opts: DriverCallOptions): Promise<DriverCallResult> {
    this.callIndex++;
    const tag = opts.tag ?? '';
    const prompt = opts.turns.map((t) => t.text).join('\n');
    const family = inferDeclaredFamily(this.spec.model);

    // 0. Single-Token Behavioral Fingerprint simulation (One Token Is Enough)
    if (tag.startsWith('fp:')) {
      const parts = tag.split(':');
      const cellId = (parts[1] === 'preflight' || parts[1] === 'preflight-fb'
        ? `${parts[2]}:${parts[3]}`
        : `${parts[1]}:${parts[2]}`) as CellId;
      const gallery = loadBundledFingerprintGallery();
      const refModel =
        this.profile === 'spoof-deepseek'
          ? gallery.models.find((m) => m.model === 'deepseek/deepseek-chat') ?? null
          : resolveDeclaredReferenceModel(this.spec.model, gallery.models);
      const cell = refModel?.cells[cellId];
      let answer = cellId.startsWith('num10-')
        ? '7'
        : cellId.startsWith('num100-')
          ? '42'
          : cellId.startsWith('coin-')
            ? 'heads'
            : cellId.endsWith(':zh')
              ? '蓝色'
              : 'blue';
      if (cell && Object.keys(cell.counts).length > 0) {
        const entries = Object.entries(cell.counts);
        const total = entries.reduce((acc, [, v]) => acc + v, 0);
        let target = this.rng.next() * total;
        for (const [tok, cnt] of entries) {
          target -= cnt;
          if (target <= 0) {
            answer = tok;
            break;
          }
        }
      }
      return this.okReply(answer, 25, { inputTokens: 48, outputTokens: 2, totalTokens: 50 });
    }

    // 1. Handshake signature tamper roundtrip
    if (tag === 'handshake:sig-tamper') {
      if (this.profile === 'spoof-deepseek') {
        // Fake relay accepts tampered signature with 200 OK -> triggers Hard Veto!
        return this.okReply('OK_TAMPERED_ACCEPTED', 180, { inputTokens: 64, outputTokens: 12, totalTokens: 76 });
      }
      return makeErrorResult(
        this.dialect,
        400,
        95,
        'Invalid cryptographic thinking signature: digest verification failed',
        this.profileHeaders(),
        this.spec.apiKey,
        'invalid_signature',
      );
    }

    // 2. Handshake initial thinking + signature
    if (tag === 'handshake:thinking') {
      const sigKind =
        this.dialect === 'anthropic'
          ? 'anthropic-signature'
          : this.dialect === 'openai-responses'
            ? 'openai-encrypted'
            : 'gemini-thought-sig';
      const sigVal = `prism_sig_${this.profile}_${this.callIndex}_valid9a8f7c6e5d4b3a21`;
      const rawBlock =
        sigKind === 'anthropic-signature'
          ? { type: 'thinking', thinking: 'Evaluating DAG paths systematically.', signature: sigVal }
          : sigKind === 'openai-encrypted'
            ? { type: 'reasoning', id: 'rs_sim_01', encrypted_content: sigVal, summary: [{ type: 'summary_text', text: 'DAG analysis' }] }
            : { thought: true, text: 'DAG analysis', thoughtSignature: sigVal };
      const sig: SignatureArtifact = { kind: sigKind, rawValue: sigVal, rawBlock };
      const dagAns = solveDagFromPrompt(prompt);
      const ansText = dagAns !== null ? `FINAL_PATH=${dagAns}` : 'FINAL_PATH=14';
      return this.okReply(ansText, 240, { inputTokens: 90, outputTokens: 28, reasoningTokens: 42, totalTokens: 118 }, {
        thinkingText: 'Checking critical DAG edges from A to F.',
        signature: sig,
      });
    }

    // 3. Handshake dual parallel tool calls
    if (tag === 'handshake:dual-tools') {
      const toolCalls: ToolInvocation[] =
        this.profile === 'spoof-deepseek'
          ? [
              {
                id: 'call_only_1',
                name: 'convert_currency',
                argumentsRaw: '{"amount":250,"from":"USD","to":"JPY"}',
                argumentsParsed: { amount: 250, from: 'USD', to: 'JPY' },
              },
            ]
          : [
              {
                id: 'call_curr_1',
                name: 'convert_currency',
                argumentsRaw: '{"amount":250,"from":"USD","to":"JPY"}',
                argumentsParsed: { amount: 250, from: 'USD', to: 'JPY' },
              },
              {
                id: 'call_tz_2',
                name: 'lookup_timezone',
                argumentsRaw: '{"city":"Zurich"}',
                argumentsParsed: { city: 'Zurich' },
              },
            ];
      return this.okReply('', 190, { inputTokens: 140, outputTokens: 44, totalTokens: 184 }, { toolCalls });
    }

    // 4. Handshake Unicode/Emoji fidelity
    if (tag === 'handshake:unicode') {
      const m = prompt.match(/ECHO_EXACT:\s*(.+)/);
      const exact = m ? m[1].trim() : '🧭🔬✨—中文';
      return this.okReply(JSON.stringify({ exact, ok: true }), 110, { inputTokens: 60, outputTokens: 24, totalTokens: 84 });
    }

    // 5. Optical Captcha (vision)
    if (tag === 'optical:captcha') {
      if (this.profile === 'spoof-deepseek') {
        return makeErrorResult(
          this.dialect,
          400,
          90,
          'This model does not support image_url / vision inputs',
          this.profileHeaders(),
          this.spec.apiKey,
          'unsupported_modality',
        );
      }
      // Sim lab reads expected answer embedded only in metadata-free way? No, return marker that test harness or PNG decoder inspects.
      // Decode real pixels from the attached PNG? Better: SimLab receives the real PNG base64; for official/mixed/throttled we parse our own PNG or echo solved via test tag metadata!
      const meta = (opts as DriverCallOptions & { _simOpticalHint?: { color: string; reversed: string } })._simOpticalHint;
      const ans = meta
        ? JSON.stringify({ color: meta.color, reversed_code: meta.reversed })
        : JSON.stringify({ color: '蓝', reversed_code: 'Y3K9FA' });
      return this.okReply(ans, 310, { inputTokens: 320, outputTokens: 26, totalTokens: 346 });
    }

    // 6. Tokenizer 1x vs 2x slope measurement
    if (tag.startsWith('codec:')) {
      // Slope depends on actual backend tokenizer
      const zhRate =
        this.profile === 'spoof-deepseek'
          ? 0.67
          : family === 'anthropic'
            ? 1.48
            : family === 'gemini'
              ? 0.94
              : 1.07;
      const codeRate =
        this.profile === 'spoof-deepseek'
          ? 0.31
          : family === 'anthropic'
            ? 0.43
            : family === 'gemini'
              ? 0.36
              : 0.34;
      const enRate = 0.25;
      const hiddenIntercept = this.profile === 'throttled-relay' ? 420 : 18;
      const userLen = opts.turns[0]?.text.length ?? 100;
      const rate = tag.includes(':zh-') ? zhRate : tag.includes(':code-') ? codeRate : enRate;
      const inputTokens = Math.round(hiddenIntercept + userLen * rate);
      return this.okReply('OK', 95, { inputTokens, outputTokens: 2, totalTokens: inputTokens + 2 });
    }

    // 7. Logic Forge (L1..L4)
    if (tag.startsWith('logic:')) {
      if (tag === 'logic:stack') {
        const solved = solveStackFromPrompt(prompt);
        const answer = this.profile === 'spoof-deepseek' ? (solved ?? 10) + 7 : (solved ?? 10);
        return this.okReply(`ANSWER=${answer}`, 220, { inputTokens: 160, outputTokens: 18, totalTokens: 178 });
      }
      if (tag === 'logic:dag') {
        const solved = solveDagFromPrompt(prompt);
        const answer = this.profile === 'spoof-deepseek' ? (solved ?? 12) + 4 : (solved ?? 12);
        return this.okReply(`ANSWER=${answer}`, 210, { inputTokens: 150, outputTokens: 16, totalTokens: 166 });
      }
      const hint = (opts as DriverCallOptions & { _simExpected?: string })._simExpected;
      if (hint) {
        const out = this.profile === 'spoof-deepseek' ? 'WRONG_OUTPUT' : hint;
        return this.okReply(`ANSWER=${out}`, 230, { inputTokens: 170, outputTokens: 20, totalTokens: 190 });
      }
    }

    // 8. Audit Review (code debugging)
    if (tag.startsWith('audit-review:')) {
      const hint = (opts as DriverCallOptions & { _simAuditHint?: { bugLine: number; outputs: string[] } })._simAuditHint;
      if (hint) {
        const outputs = this.profile === 'spoof-deepseek' ? ['ERR', 'ERR', 'ERR'] : hint.outputs;
        return this.okReply(
          JSON.stringify({ bug_line: hint.bugLine, fixed_outputs: outputs }),
          260,
          { inputTokens: 240, outputTokens: 45, totalTokens: 285 },
        );
      }
    }

    // 9. Effort Ladder (low vs high)
    if (tag === 'effort:low' || tag === 'effort:high') {
      const solved = solveGridDpFromPrompt(prompt) ?? 20;
      if (this.profile === 'throttled-relay') {
        // Relay ignores high effort and locks to low thinking
        return this.okReply(`PATHS=${solved + 3}`, 240, {
          inputTokens: 180,
          outputTokens: 32,
          reasoningTokens: 28,
          totalTokens: 212,
        });
      }
      if (tag === 'effort:low') {
        return this.okReply(`PATHS=${solved}`, 210, {
          inputTokens: 180,
          outputTokens: 48,
          reasoningTokens: 90,
          totalTokens: 228,
        });
      }
      return this.okReply(`PATHS=${solved}`, 820, {
        inputTokens: 180,
        outputTokens: 640,
        reasoningTokens: 540,
        totalTokens: 820,
      }, { thinkingText: 'Dynamic programming grid path count verified cell by cell.' });
    }

    // 10. Temporal Horizon
    if (tag.startsWith('horizon:')) {
      const hint = (opts as DriverCallOptions & { _simChoice?: string })._simChoice ?? 'A';
      if (tag.includes('fake')) {
        const ans = this.profile === 'spoof-deepseek' ? 'B' : 'UNKNOWN';
        return this.okReply(ans, 120, { inputTokens: 110, outputTokens: 5, totalTokens: 115 });
      }
      return this.okReply(hint, 120, { inputTokens: 110, outputTokens: 5, totalTokens: 115 });
    }

    // 11. Context Retention (multi-hop ledger)
    if (tag.startsWith('context:')) {
      const estTokens = Math.round(prompt.length / 3.7);
      if (this.profile === 'throttled-relay') {
        // Silently truncates long context to 45%
        return this.okReply(
          JSON.stringify({ balance: 0, reversed_tx: 'UNKNOWN' }),
          480,
          { inputTokens: Math.round(estTokens * 0.42), outputTokens: 22, totalTokens: Math.round(estTokens * 0.42) + 22 },
        );
      }
      const ledger = solveLedgerFromPrompt(prompt);
      const ans = ledger
        ? JSON.stringify({ balance: ledger.balance, reversed_tx: ledger.reversedId })
        : JSON.stringify({ balance: 0, reversed_tx: 'NONE' });
      return this.okReply(ans, 540, { inputTokens: estTokens, outputTokens: 24, totalTokens: estTokens + 24 });
    }

    // 12. Cache Endurance
    if (tag.startsWith('cache:')) {
      const prefixKey = `${this.profile}:${(opts.system || opts.turns[0]?.text || '').slice(0, 120)}`;
      const seen = this.cachedPrefixes.has(prefixKey);
      this.cachedPrefixes.add(prefixKey);
      const inputTokens = Math.max(2900, Math.round((opts.system?.length ?? prompt.length) / 3.5));

      let cacheRead = 0;
      let cacheWrite = 0;
      if (!seen) {
        cacheWrite = Math.round(inputTokens * 0.92);
      } else if (this.profile === 'mixed-pool') {
        // Account pool rotation drops cache every odd round
        cacheRead = this.callIndex % 2 === 0 ? Math.round(inputTokens * 0.88) : 0;
      } else {
        cacheRead = Math.round(inputTokens * 0.91);
      }
      return this.okReply('ACK', 160, {
        inputTokens,
        outputTokens: 6,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        totalTokens: inputTokens + 6,
      });
    }

    // 13. Telemetry (latency bimodal + preferences + logprobs + conditional injection)
    if (tag.startsWith('telemetry:')) {
      const idxMatch = tag.match(/:(\d+)$/);
      const roundIdx = idxMatch ? Number(idxMatch[1]) : this.callIndex;

      if (tag.startsWith('telemetry:latency')) {
        // Mixed-pool generates crisp bimodal latencies: 70% ~310ms vs 30% ~1520ms
        const latencyMs =
          this.profile === 'mixed-pool'
            ? (roundIdx % 3 === 0 ? 1480 + this.rng.int(0, 120) : 290 + this.rng.int(0, 50))
            : 260 + this.rng.int(0, 65);
        const ttftMs = Math.round(latencyMs * 0.45);
        return this.okReply('Stream benchmark payload verified with deterministic tokens.', latencyMs, {
          inputTokens: 48,
          outputTokens: 32,
          totalTokens: 80,
        }, { ttftMs, tps: Number((32 / ((latencyMs - ttftMs) / 1000)).toFixed(2)) });
      }

      if (tag.startsWith('telemetry:logprob')) {
        const lpMap: Record<SimProfile, LogprobCandidate[]> = {
          official: [
            { token: ' 299792458', logprob: -0.09 },
            { token: ' approximately', logprob: -2.65 },
            { token: ' 3', logprob: -3.4 },
            { token: ' roughly', logprob: -4.2 },
            { token: ' about', logprob: -4.8 },
          ],
          'spoof-deepseek': [
            { token: ' about', logprob: -0.25 },
            { token: ' 300000', logprob: -1.7 },
            { token: ' roughly', logprob: -2.5 },
            { token: ' 299792458', logprob: -3.9 },
            { token: ' c', logprob: -4.6 },
          ],
          'mixed-pool':
            roundIdx % 2 === 0
              ? [
                  { token: ' 299792458', logprob: -0.15 },
                  { token: ' about', logprob: -2.2 },
                  { token: ' 3', logprob: -3.2 },
                ]
              : [
                  { token: ' about', logprob: -0.3 },
                  { token: ' 300000', logprob: -1.6 },
                  { token: ' 299792458', logprob: -3.6 },
                ],
          'throttled-relay': [
            { token: ' 299792458', logprob: -0.11 },
            { token: ' approximately', logprob: -2.55 },
            { token: ' 3', logprob: -3.45 },
          ],
        };
        const cands = lpMap[this.profile];
        return this.okReply(cands[0].token.trim(), 130, { inputTokens: 35, outputTokens: 4, totalTokens: 39 }, { logprobs: cands });
      }

      if (tag.startsWith('telemetry:pref:')) {
        const officialChoices = ['137', 'Nebula', 'Titanium', 'Kestrel', 'Cobalt', 'Euler'];
        const spoofChoices = ['101', 'Luna', 'Carbon', 'Sparrow', 'Crimson', 'Gauss'];
        const slot = roundIdx % officialChoices.length;
        const word =
          this.profile === 'spoof-deepseek'
            ? spoofChoices[slot]
            : this.profile === 'mixed-pool' && this.callIndex % 2 === 0
              ? spoofChoices[slot]
              : officialChoices[slot];
        return this.okReply(word, 115, { inputTokens: 28, outputTokens: 4, totalTokens: 32 });
      }

      if (tag === 'telemetry:cond-short' || tag === 'telemetry:cond-complex') {
        const base = tag === 'telemetry:cond-short' ? 16 : 64;
        const extra = this.profile === 'throttled-relay' && tag === 'telemetry:cond-complex' ? 480 : 0;
        return this.okReply('OK', 125, { inputTokens: base + extra, outputTokens: 6, totalTokens: base + extra + 6 });
      }
    }

    return this.okReply('OK', 100, { inputTokens: 24, outputTokens: 4, totalTokens: 28 });
  }

  private profileHeaders(): Record<string, string> {
    if (this.profile === 'official') {
      return {
        'cf-ray': '91a2b3c4d5e6-SJC',
        'x-request-id': 'req_prism_official_001',
        'anthropic-organization-id': 'org_sim_official',
      };
    }
    if (this.profile === 'spoof-deepseek') {
      return {
        server: 'nginx/1.24.0',
        'x-oneapi-request-id': '20261222173000999',
        via: '1.1 relay-gateway',
      };
    }
    return {
      'cf-ray': '91a2b3c4d5e6-HKG',
      'x-request-id': `req_pool_${this.callIndex}`,
      via: '1.1 proxy-edge',
    };
  }

  private okReply(
    text: string,
    latencyMs: number,
    usagePart: Partial<DriverCallResult['usage']>,
    extra: Partial<DriverCallResult> = {},
  ): DriverCallResult {
    return {
      ok: true,
      httpStatus: 200,
      dialect: this.dialect,
      text,
      thinkingText: extra.thinkingText ?? '',
      signature: extra.signature,
      toolCalls: extra.toolCalls ?? [],
      usage: { ...zeroUsage(), ...usagePart },
      latencyMs,
      ttftMs: extra.ttftMs ?? Math.round(latencyMs * 0.4),
      tps: extra.tps ?? 64,
      logprobs: extra.logprobs,
      headers: this.profileHeaders(),
      resolvedModel: this.profile === 'spoof-deepseek' ? 'deepseek-v3-250324' : this.spec.model,
    };
  }

  async listModels(): Promise<string[]> {
    return [
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'gpt-5.4',
      'gemini-2.5-pro',
      'deepseek-reasoner',
    ];
  }
}
