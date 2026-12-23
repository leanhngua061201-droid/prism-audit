import type { CheckSlug } from '../types';
import type { ForensicCheck } from './types';
import { cryptoHandshakeCheck } from './crypto-handshake';
import { opticalCaptchaCheck } from './optical-captcha';
import { codecRatioCheck } from './codec-ratio';
import { logicForgeCheck } from './logic-forge';
import { auditReviewCheck } from './audit-review';
import { effortLadderCheck } from './effort-ladder';
import { temporalHorizonCheck } from './temporal-horizon';
import { contextRetentionCheck } from './context-retention';
import { cohortTelemetryCheck } from './cohort-telemetry';
import { cacheEnduranceCheck } from './cache-endurance';
import { tokenFingerprintCheck } from './token-fingerprint';

export const ALL_CHECKS: readonly ForensicCheck[] = [
  cryptoHandshakeCheck,
  opticalCaptchaCheck,
  codecRatioCheck,
  logicForgeCheck,
  auditReviewCheck,
  effortLadderCheck,
  temporalHorizonCheck,
  contextRetentionCheck,
  cohortTelemetryCheck,
  cacheEnduranceCheck,
  tokenFingerprintCheck,
];

export const QUICK_CHECK_SLUGS: readonly CheckSlug[] = [
  'crypto-handshake',
  'optical-captcha',
  'codec-ratio',
  'logic-forge',
  'audit-review',
  'temporal-horizon',
];

// Exclude token-fingerprint from automatic deep suite to protect low-RPM relays from 429 bans;
// users trigger it explicitly from Single Probe Lab or the dedicated Fingerprint button.
export const DEEP_CHECK_SLUGS: readonly CheckSlug[] = ALL_CHECKS.filter((c) => c.slug !== 'token-fingerprint').map(
  (c) => c.slug,
);

export const CHECK_MAP: Record<CheckSlug, ForensicCheck> = Object.fromEntries(
  ALL_CHECKS.map((c) => [c.slug, c]),
) as Record<CheckSlug, ForensicCheck>;
