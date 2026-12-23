/**
 * @file src/config/runtime.ts
 * @description Shared runtime environment parsing helpers and resolved defaults.
 */

import { logger } from '../utils/logger';

export type RuntimeEnv = Record<string, string | undefined>;

/**
 * Minimum length, in bytes, for a shared operator secret.
 *
 * `METRICS_AUTH_TOKEN` is read by two modules that used to disagree about the
 * limit: the admin dashboard accepted 16 characters while the webhook
 * configuration demanded 24 and *threw*. A 16–23 character token therefore
 * passed the admin check and then killed the whole process at startup, and
 * the shipped documentation quoted three different numbers.
 *
 * One constant, one rule: a shared secret must be at least this long, and a
 * token that is too short disables the surfaces it guards instead of taking
 * the bot down.
 */
export const MIN_SHARED_SECRET_BYTES = 24;

/**
 * Whether a shared secret is long enough to be accepted.
 *
 * `Buffer.byteLength` is used rather than `.length` so a multi-byte secret is
 * measured the same way the webhook configuration measured it.
 */
export function isUsableSharedSecret(secret: string | null | undefined): boolean {
  if (!secret) return false;
  return Buffer.byteLength(secret, 'utf8') >= MIN_SHARED_SECRET_BYTES;
}

/**
 * Warnings from these readers are emitted once per distinct message.
 *
 * They run on hot paths — `getAIRequestConfig` is evaluated per LLM call — so a
 * genuinely bad value used to log on every message, and a container that passes
 * `KEY=` (empty) for an optional setting produced thousands of identical lines.
 */
const warnedConfigMessages = new Set<string>();

function warnOnce(message: string): void {
  if (process.env.NODE_ENV === 'test') return;
  if (warnedConfigMessages.has(message)) return;
  // Bounded: a caller that interpolates the raw value must not grow this set
  // without limit.
  if (warnedConfigMessages.size < 100) warnedConfigMessages.add(message);
  logger.warn(message);
}

/**
 * Parse a strict base-10 integer: optional sign, digits only, safe range.
 * Returns `null` for anything else (empty/whitespace-only included).
 *
 * The one primitive shared by `readIntegerEnv` (warn-once + fallback) and
 * `validateEnv`'s `parseInteger` (collect startup errors) — the *policies*
 * stay separate by design; only the syntax is shared.
 */
export function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

export function readIntegerEnv(
  rawValue: string | undefined,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  const raw = (rawValue ?? '').trim();
  // An empty value means "not set", not "invalid": `KEY=` is how a `.env`
  // template and a compose `KEY: ${KEY-}` both spell an omitted optional
  // setting. Treating it as invalid logged a warning on every message.
  if (raw === '') return fallback;
  const parsed = parseStrictInteger(raw);
  if (parsed === null) {
    warnOnce(`[Config] Invalid integer "${rawValue ?? ''}", using fallback ${fallback}`);
    return fallback;
  }
  if (options.min !== undefined && parsed < options.min) {
    warnOnce(`[Config] Integer "${rawValue}" below minimum ${options.min}, using fallback ${fallback}`);
    return fallback;
  }
  if (options.max !== undefined && parsed > options.max) {
    warnOnce(`[Config] Integer "${rawValue}" above maximum ${options.max}, using fallback ${fallback}`);
    return fallback;
  }
  return parsed;
}

/**
 * Strict decimal syntax for a float env value: optional sign, digits with an
 * optional fractional part (or a bare fraction), optional exponent. Hex
 * (`0x1`) and prefix parses (`0.7garbage` → 0.7) are rejected so the reader
 * and `validateEnv`'s validator agree — previously `Number()` in the
 * validator and `parseFloat` here forked on exactly those inputs (pass 26,
 * CB-3). Returns null for anything else, including overflow to Infinity.
 */
export function parseStrictFloat(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function readFloatEnv(
  rawValue: string | undefined,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  const raw = (rawValue ?? '').trim();
  // Same rule as `readIntegerEnv`: empty is unset.
  if (raw === '') return fallback;
  const parsed = parseStrictFloat(raw);
  if (parsed === null) {
    warnOnce(`[Config] Invalid float "${rawValue ?? ''}", using fallback ${fallback}`);
    return fallback;
  }
  if (options.min !== undefined && parsed < options.min) {
    warnOnce(`[Config] Float "${rawValue}" below minimum ${options.min}, using fallback ${fallback}`);
    return fallback;
  }
  if (options.max !== undefined && parsed > options.max) {
    warnOnce(`[Config] Float "${rawValue}" above maximum ${options.max}, using fallback ${fallback}`);
    return fallback;
  }
  return parsed;
}

export function readBooleanEnv(rawValue: string | undefined, fallback: boolean): boolean {
  if (rawValue === undefined) return fallback;
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return fallback;
}

export function readStringEnv(rawValue: string | undefined, fallback: string = ''): string {
  const trimmed = (rawValue ?? '').trim();
  return trimmed || fallback;
}

export const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB guard against runaway LLM responses

export interface AIRequestConfig {
  maxTokens: number;
  timeoutMs: number;
  maxResponseBytes: number;
}

export function getAIRequestConfig(env: RuntimeEnv = process.env, streaming: boolean = false): AIRequestConfig {
  return {
    maxTokens: readIntegerEnv(env.AI_MAX_TOKENS, 2048, { min: 1 }),
    timeoutMs: readIntegerEnv(env.AI_TIMEOUT_MS, streaming ? 120000 : 60000, { min: 1, max: 600000 }),
    maxResponseBytes: readIntegerEnv(env.AI_MAX_RESPONSE_BYTES, MAX_AI_RESPONSE_BYTES, { min: 1 }),
  };
}

export function getToolTimeoutMs(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.AI_TOOL_TIMEOUT_MS, 30000, { min: 1, max: 300000 });
}

export function getMaxToolIterations(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.AI_MAX_TOOL_ITERATIONS, 8, { min: 1, max: 20 });
}

export function getProviderCooldownMs(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.AI_PROVIDER_COOLDOWN_MS, 30000, { min: 1 });
}

export function getStreamingConfig(env: RuntimeEnv = process.env) {
  return {
    enabled: readBooleanEnv(env.AI_STREAMING, false),
    waEditIntervalMs: readIntegerEnv(env.STREAMING_EDIT_INTERVAL_WA, 1500, { min: 100, max: 30_000 }),
    dcEditIntervalMs: readIntegerEnv(env.STREAMING_EDIT_INTERVAL_DC, 500, { min: 100, max: 30_000 }),
    // Telegram's Bot API tolerates roughly one message edit per chat per second,
    // so it cannot share Discord's 500 ms cadence: a 429 mid-stream aborts the
    // preview and costs the user a second full-length reply.
    tgEditIntervalMs: readIntegerEnv(env.STREAMING_EDIT_INTERVAL_TG, 1500, { min: 100, max: 30_000 }),
  };
}

export function getQueueConfig(env: RuntimeEnv = process.env) {
  return {
    perRoomLimit: readIntegerEnv(env.MESSAGE_QUEUE_PER_ROOM_LIMIT, 50, { min: 1, max: 1_000 }),
    globalLimit: readIntegerEnv(env.MESSAGE_QUEUE_GLOBAL_LIMIT, 500, { min: 1, max: 10_000 }),
    maxAgeMs: readIntegerEnv(env.MESSAGE_QUEUE_MAX_AGE_MS, 5 * 60_000, { min: 10_000, max: 3_600_000 }),
    shutdownGraceMs: readIntegerEnv(env.MESSAGE_QUEUE_SHUTDOWN_GRACE_MS, 15_000, { min: 1_000, max: 120_000 }),
  };
}

export function getTurnBudgetConfig(env: RuntimeEnv = process.env) {
  return {
    maxToolCalls: readIntegerEnv(env.AI_MAX_TOOL_CALLS, 8, { min: 1, max: 32 }),
    maxParallelTools: readIntegerEnv(env.AI_MAX_PARALLEL_TOOLS, 4, { min: 1, max: 16 }),
    maxToolResultBytes: readIntegerEnv(env.AI_MAX_TOOL_RESULT_BYTES, 1024 * 1024, { min: 1_024, max: 10 * 1024 * 1024 }),
    maxToolResultBytesTotal: readIntegerEnv(env.AI_MAX_TOOL_RESULT_BYTES_TOTAL, 4 * 1024 * 1024, { min: 1_024, max: 40 * 1024 * 1024 }),
    // `CONTEXT_MESSAGE_LIMIT` is deliberately not read here: the history window
    // comes from `ConfigService` (per-room, role-composed). A second read in this
    // object was never consumed and silently disagreed with the effective value.
    operationalContextLimit: readIntegerEnv(env.AI_OPERATIONAL_CONTEXT_LIMIT, 1_000, { min: 1, max: 10_000 }),
  };
}

export function getToolLoadingMode(env: RuntimeEnv = process.env): 'all' | 'search' {
  return readStringEnv(env.TOOL_LOADING_MODE, 'search').toLowerCase() === 'all' ? 'all' : 'search';
}

export function getTranscriptionConfig(env: RuntimeEnv = process.env) {
  return {
    endpoint: readStringEnv(env.TRANSCRIBE_ENDPOINT),
    apiKey: readStringEnv(env.TRANSCRIBE_API_KEY),
    timeoutMs: readIntegerEnv(env.TRANSCRIBE_TIMEOUT_MS, 45000, { min: 1 }),
  };
}

export function getDownloadMaxMb(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.DOWNLOAD_MAX_MB, 50, { min: 1, max: 1_024 });
}

export function getRateLimitConfig(env: RuntimeEnv = process.env) {
  return {
    maxMessages: readIntegerEnv(env.RATE_LIMIT_MESSAGES, 10, { min: 1 }),
    windowSec: readIntegerEnv(env.RATE_LIMIT_WINDOW_SEC, 60, { min: 1 }),
  };
}

export function getMediaCleanupIntervalMs(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.MEDIA_CLEANUP_INTERVAL_MS, 6 * 60 * 60 * 1000, { min: 60_000, max: 86_400_000 });
}

export function getMediaRetentionHours(env: RuntimeEnv = process.env): number {
  return readIntegerEnv(env.MEDIA_RETENTION_HOURS, 72, { min: 1 });
}

export function getYtDlpPath(env: RuntimeEnv = process.env): string {
  return readStringEnv(env.YTDLP_PATH, 'yt-dlp');
}
