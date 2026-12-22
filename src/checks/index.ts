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
];

export const QUICK_CHECK_SLUGS: readonly CheckSlug[] = [
  'crypto-handshake',
  'optical-captcha',
  'codec-ratio',
  'logic-forge',
  'audit-review',
  'temporal-horizon',
];

export const DEEP_CHECK_SLUGS: readonly CheckSlug[] = ALL_CHECKS.map((c) => c.slug);

export const CHECK_MAP: Record<CheckSlug, ForensicCheck> = Object.fromEntries(
  ALL_CHECKS.map((c) => [c.slug, c]),
) as Record<CheckSlug, ForensicCheck>;
