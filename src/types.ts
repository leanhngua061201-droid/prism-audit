export type WireDialect = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';

export type ImageDialect = 'openai-images' | 'gemini-image';

export type AuditMode = 'single' | 'arena' | 'probe' | 'image' | 'image-blind';

export type AuditDepth = 'quick' | 'deep';

export type TrustGrade = 'S' | 'A' | 'B' | 'C' | 'F';

export type CheckOutcome = 'pass' | 'warn' | 'fail' | 'veto' | 'skip';

export type CheckCategory =
  | 'protocol'
  | 'vision'
  | 'tokenizer'
  | 'reasoning'
  | 'coding'
  | 'effort'
  | 'horizon'
  | 'context'
  | 'telemetry'
  | 'cache'
  | 'fingerprint';

export type CheckSlug =
  | 'crypto-handshake'
  | 'optical-captcha'
  | 'codec-ratio'
  | 'logic-forge'
  | 'audit-review'
  | 'effort-ladder'
  | 'temporal-horizon'
  | 'context-retention'
  | 'cohort-telemetry'
  | 'cache-endurance'
  | 'token-fingerprint';

export interface EndpointSpec {
  label?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  dialect?: WireDialect | 'auto';
  assumeTextOnly?: boolean;
}

export interface ImageAuditOptions {
  dialect?: ImageDialect | 'auto';
  size?: string;
  quality?: 'low' | 'medium' | 'high';
  background?: 'transparent' | 'opaque';
  customPrompt?: string;
  unitPrice?: number;
  includeQualityLadder?: boolean;
  includeFineTexturePair?: boolean;
  includeEditMask?: boolean;
  maxPaidRequests?: number;
}

export interface ImageBlindCandidateSpec {
  label: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  dialect?: ImageDialect | 'auto';
  quality?: 'low' | 'medium' | 'high';
  unitPrice?: number;
}

export interface AuditRequestPayload {
  mode: AuditMode;
  depth?: AuditDepth;
  target?: EndpointSpec;
  candidates?: EndpointSpec[];
  probeSlug?: CheckSlug;
  imageOptions?: ImageAuditOptions;
  blindCandidates?: ImageBlindCandidateSpec[];
  blindPrompt?: string;
  blindSize?: string;
  contextLengths?: number[];
  cacheRounds?: number;
  dnaRounds?: number;
  fpPreset?: 'quick' | 'standard';
  seed?: number;
  timeoutMs?: number;
}

export interface TokenAccounting {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

export interface ToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolInvocation {
  id: string;
  name: string;
  argumentsRaw: string;
  argumentsParsed?: Record<string, unknown>;
}

export interface ImageAttachment {
  mimeType: 'image/png';
  base64: string;
}

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant';
  text: string;
  images?: ImageAttachment[];
  cacheControl?: boolean;
  rawBlocks?: unknown[];
}

export interface DriverCallOptions {
  turns: ChatTurn[];
  system?: string;
  systemCacheControl?: boolean;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
  tools?: ToolDecl[];
  wantLogprobs?: boolean;
  topLogprobs?: number;
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
    effort?: 'low' | 'medium' | 'high';
    includeEncrypted?: boolean;
  };
  disableThinking?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  tag?: string;
}

export interface LogprobCandidate {
  token: string;
  logprob: number;
}

export interface SignatureArtifact {
  kind: 'anthropic-signature' | 'openai-encrypted' | 'gemini-thought-sig';
  rawValue: string;
  rawBlock?: unknown;
}

export interface DriverCallResult {
  ok: boolean;
  httpStatus: number;
  dialect: WireDialect;
  text: string;
  thinkingText: string;
  signature?: SignatureArtifact;
  toolCalls: ToolInvocation[];
  usage: TokenAccounting;
  latencyMs: number;
  ttftMs: number | null;
  tps: number | null;
  logprobs?: LogprobCandidate[];
  headers: Record<string, string>;
  resolvedModel?: string;
  errorCode?: string;
  errorMessage?: string;
  rawExcerpt?: string;
}

export interface UpstreamDriver {
  readonly dialect: WireDialect;
  readonly spec: EndpointSpec;
  invoke(opts: DriverCallOptions): Promise<DriverCallResult>;
  listModels(signal?: AbortSignal): Promise<string[]>;
}

export interface EvidenceRecord {
  label: string;
  detail: string;
  severity: 'info' | 'ok' | 'warn' | 'bad';
  payload?: Record<string, unknown>;
}

export interface CheckReport {
  slug: CheckSlug;
  title: string;
  category: CheckCategory;
  outcome: CheckOutcome;
  score: number; // 0..100
  durationMs: number;
  tokensUsed: number;
  summary: string;
  vetoReason?: string;
  evidence: EvidenceRecord[];
  metrics: Record<string, unknown>;
}

export interface RadarAxes {
  protocol: number | null;
  tokenizer: number | null;
  reasoning: number | null;
  effort: number | null;
  context: number | null;
  telemetry: number | null;
}

export interface VerdictBundle {
  trustGrade: TrustGrade;
  trustScore: number;
  usabilityScore: number;
  usabilityLabel: string;
  hardVetoes: Array<{ slug: CheckSlug; title: string; reason: string }>;
  advisories: string[];
  radar: RadarAxes;
  inferredOrigin: string;
  headline: string;
}

export interface SingleAuditResult {
  mode: 'single';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  depth: AuditDepth;
  seed: number;
  targetMeta: {
    label: string;
    host: string;
    model: string;
    dialect: WireDialect;
    isPrivateNetwork: boolean;
  };
  verdict: VerdictBundle;
  checks: CheckReport[];
  totalTokens: number;
  durationMs: number;
  baselineFingerprint: BaselineSnapshot;
}

export interface BaselineSnapshot {
  id: string;
  label: string;
  model: string;
  dialect: WireDialect;
  recordedAt: string;
  zhBpc?: number;
  codeBpc?: number;
  ttftMs?: number;
  tps?: number;
  preferenceHistogram?: Record<string, Record<string, number>>;
  trustGrade: TrustGrade;
  usabilityScore: number;
}

export interface PairwiseSimilarity {
  leftIndex: number;
  rightIndex: number;
  leftLabel: string;
  rightLabel: string;
  hellingerSim: number; // 0..100
  jsdDistance: number; // 0..1
  method: 'logprobs' | 'sampling';
  verdict: 'homologous' | 'ambiguous' | 'heterologous';
}

export interface ArenaCandidateSummary {
  index: number;
  label: string;
  host: string;
  model: string;
  dialect: WireDialect;
  trustGrade: TrustGrade;
  trustScore: number;
  usabilityScore: number;
  ttftMs: number | null;
  tps: number | null;
  zhBpc: number | null;
  codeBpc: number | null;
  vetoCount: number;
  checks: CheckReport[];
}

export interface ArenaCompareResult {
  mode: 'arena';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  seed: number;
  candidates: ArenaCandidateSummary[];
  similarityMatrix: PairwiseSimilarity[];
  totalTokens: number;
  durationMs: number;
}

export interface ProbeOnlyResult {
  mode: 'probe';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  seed: number;
  targetMeta: {
    label: string;
    host: string;
    model: string;
    dialect: WireDialect;
    isPrivateNetwork: boolean;
  };
  check: CheckReport;
  totalTokens: number;
  durationMs: number;
}

export type ImageCheckSlug =
  | 'c2pa-crypto'
  | 'alpha-native'
  | 'quadrant-layout'
  | 'quality-ladder'
  | 'binary-lineage'
  | 'edit-mask-fidelity';

export interface ImageCheckReport {
  slug: ImageCheckSlug;
  title: string;
  axis: 'provenance' | 'integrity' | 'compliance' | 'protocol';
  outcome: CheckOutcome | 'unsupported' | 'indeterminate';
  score: number | null; // null when skipped/unsupported/indeterminate (never padded)
  durationMs: number;
  summary: string;
  vetoReason?: string;
  evidence: EvidenceRecord[];
  metrics: Record<string, unknown>;
}

export interface AssetC2paSummary {
  hasContainer: boolean;
  trustedVendor: string | null;
  signerTrustedRoot: boolean;
  tsaTrustedRoot: boolean;
  integrityStatus: 'valid' | 'tampered' | 'unsigned' | 'error';
  coseAlgorithm: string | null;
  softwareAgent: string | null;
  assertedActionTimeUtc: string | null;
  tsaTimestampUtc: string | null;
  modelSpecificity: 'family-only' | 'exact-model' | 'unknown';
  failureReasons: string[];
}

export interface ImageAssetMeta {
  imageId: string;
  role: 'primary' | 'high-quality' | 'edit-input' | 'edit-output' | 'custom-work' | 'blind' | 'offline';
  filename: string;
  mimeType: string;
  fileBytes: number;
  fileSha256: string;
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'webp' | 'unknown';
  colorEncoding: string;
  c2paSummary?: AssetC2paSummary;
  latencyMs?: number;
  unitPrice?: number;
}

export interface ImageVerdictBundle {
  trustGrade: TrustGrade | 'UNVERIFIED';
  provenanceStatus: 'trusted-family' | 'untrusted-root' | 'no-credentials' | 'tampered' | 'not-applicable';
  provenanceLabel: string;
  modelSpecificityNote: string;
  integrityStatus: 'valid' | 'tampered' | 'unsigned' | 'error';
  complianceScore: number | null;
  protocolScore: number | null;
  hardVetoes: Array<{ slug: ImageCheckSlug; title: string; reason: string }>;
  advisories: string[];
  headline: string;
  samplingScopeNote: string;
}

export interface ImageAuditResult {
  mode: 'image';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  seed: number;
  targetMeta: {
    label: string;
    host: string;
    model: string;
    dialect: ImageDialect;
    isPrivateNetwork: boolean;
  };
  accounting: {
    checksRun: number;
    uniqueImagesGenerated: number;
    upstreamRequestsMade: number;
    abortedEarly: boolean;
    billingUncertain: boolean;
  };
  verdict: ImageVerdictBundle;
  checks: ImageCheckReport[];
  assets: ImageAssetMeta[];
  durationMs: number;
}

export interface ImageBlindSlot {
  slotCode: string; // 'A' | 'B' | 'C'
  ok: boolean;
  errorMessage?: string;
  asset: ImageAssetMeta | null;
  reveal: {
    label: string;
    host: string;
    model: string;
    dialect: ImageDialect;
    quality: string;
    unitPrice?: number;
    latencyMs: number;
    c2paStatus: 'trusted-family' | 'untrusted-root' | 'no-credentials' | 'tampered' | 'error';
    trustedVendor: string | null;
    modelSpecificityNote: string;
    tsaTimestampUtc: string | null;
    assertedActionTimeUtc: string | null;
  };
}

export interface ImageBlindResult {
  mode: 'image-blind';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  seed: number;
  prompt: string;
  size: string;
  accounting: {
    candidatesRequested: number;
    uniqueImagesGenerated: number;
    upstreamRequestsMade: number;
    billingUncertain: boolean;
  };
  slots: ImageBlindSlot[];
  durationMs: number;
}

export type FinalAuditResult = SingleAuditResult | ArenaCompareResult | ProbeOnlyResult | ImageAuditResult | ImageBlindResult;

export interface JobEventEnvelope {
  seq: number;
  type: 'started' | 'step' | 'check_done' | 'progress' | 'completed' | 'aborted' | 'error';
  timestamp: string;
  data: Record<string, unknown>;
}
