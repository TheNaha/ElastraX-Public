import { logger } from '../utils/logger';
import { isLoopbackHost as isLoopbackHostShared, isPrivateHost } from '../utils/netAddress';
import { buildCloudflareBaseUrl } from './llm';
import { parseStrictFloat, parseStrictInteger } from './runtime';
import { PLUGIN_PERMISSION_LEVELS } from '../plugins/manifest';

type Env = Record<string, string | undefined>;

const parseInteger = parseStrictInteger;

function validateInteger(
  raw: string | undefined,
  key: string,
  errors: string[],
  options: { min: number; max: number },
): void {
  if (raw === undefined || raw.trim() === '') return;
  const value = parseInteger(raw);
  if (value === null || value < options.min || value > options.max) {
    errors.push(`${key} must be an integer between ${options.min} and ${options.max}`);
  }
}

function validateBoolean(raw: string | undefined, key: string, errors: string[]): boolean | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = raw.trim().toLowerCase();
  if (value !== 'true' && value !== 'false') {
    errors.push(`${key} must be either "true" or "false"`);
    return undefined;
  }
  return value === 'true';
}

function validateFloat(
  raw: string | undefined,
  key: string,
  errors: string[],
  options: { min: number; max: number },
): void {
  if (raw === undefined || raw.trim() === '') return;
  const value = parseStrictFloat(raw);
  if (value === null || value < options.min || value > options.max) {
    errors.push(`${key} must be a number between ${options.min} and ${options.max}`);
  }
}

/**
 * Webhook keys are parsed by `parseWebhookConfig` (`src/webhooks/config.ts`)
 * with stricter syntax than the rest of `validateEnv`: booleans must be
 * exactly `'true'`/`'false'` (no trim, case-sensitive) and integers must match
 * `/^\d+$/` on the raw value. Validating them here with the webhook parser's
 * own rules means a typo fails startup once, aggregated, instead of throwing
 * one key at a time when the webhook server starts. Ranges mirror
 * `parseWebhookConfig` exactly; keep the two in step.
 */
function validateWebhookSyntax(env: Env, errors: string[]): void {
  // Booleans the webhook parser reads with exact-match (`readBoolean`):
  // WEBHOOK_ENABLED plus the two secret-compat windows. `WEBHOOK_CONTAINER_MODE`
  // is only ever compared to `'true'` (config.ts `readHost`), so any other
  // value is inert rather than an error — validate the compat pair only.
  for (const key of ['WEBHOOK_ENABLED', 'WEBHOOK_BODY_SECRET_COMPAT_ENABLED', 'WEBHOOK_QUERY_SECRET_COMPAT_ENABLED']) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '' && raw !== 'true' && raw !== 'false') {
      errors.push(`${key} must be exactly "true" or "false"`);
    }
  }
  const integers: Array<[string, number, number]> = [
    ['WEBHOOK_PORT', 0, 65_535],
    ['WEBHOOK_MAX_BODY_BYTES', 1_024, 10 * 1024 * 1024],
    ['WEBHOOK_MAX_TEXT_LENGTH', 200, 20_000],
    ['WEBHOOK_MAX_DESTINATIONS', 1, 100],
    ['WEBHOOK_MAX_SOURCE_LENGTH', 8, 1024],
    ['WEBHOOK_MAX_ROOM_ID_LENGTH', 16, 512],
    ['WEBHOOK_BODY_READ_TIMEOUT_MS', 100, 30_000],
    ['WEBHOOK_ENQUEUE_TIMEOUT_MS', 100, 30_000],
    ['WEBHOOK_READINESS_TIMEOUT_MS', 100, 10_000],
    ['WEBHOOK_RATE_LIMIT_MAX', 1, 10_000],
    ['WEBHOOK_RATE_LIMIT_WINDOW_MS', 1000, 60 * 60 * 1000],
    ['WEBHOOK_RATE_LIMIT_MAX_SOURCES', 100, 100_000],
    ['WEBHOOK_REPLAY_TTL_MS', 1000, 7 * 24 * 60 * 60 * 1000],
    ['WEBHOOK_REPLAY_MAX_ENTRIES', 100, 100_000],
  ];
  for (const [key, min, max] of integers) {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') continue;
    if (!/^\d+$/.test(raw)) {
      errors.push(`${key} must be a base-10 integer`);
      continue;
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      errors.push(`${key} must be between ${min} and ${max}`);
    }
  }
}

function isLoopbackHost(hostname: string): boolean {
  return isLoopbackHostShared(hostname);
}

function validateUrl(
  raw: string | undefined,
  key: string,
  errors: string[],
  options: { required?: boolean; allowPlainHttp?: boolean; warnings?: string[] } = {},
): URL | undefined {
  if (raw === undefined || raw.trim() === '') {
    if (options.required) errors.push(`${key} is required`);
    return undefined;
  }
  // Only the parse is guarded: a catch around the whole block turned any bug in
  // the validation itself into "must be a valid URL" (that is how a missing
  // import hid here once).
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    errors.push(`${key} must be a valid URL`);
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    errors.push(`${key} must use http or https`);
    return undefined;
  }
  // Loopback http is always allowed. A literal private-network address is
  // allowed too (RFC 1918, IPv6 ULA/link-local, CGNAT 100.64/10): that is what
  // a self-hosted inference box on the LAN looks like, and it cannot be reached
  // from the internet by accident. `allowPlainHttp` stays the wider opt-in for
  // everything else — public addresses, and names, which can resolve anywhere —
  // so a typo like `http://api.openai.com/v1` is still rejected instead of
  // sending the key in cleartext. A private literal over http is accepted but
  // named in a startup warning, because its credentials do travel in cleartext
  // on that network.
  if (url.protocol === 'http:' && !options.allowPlainHttp) {
    if (isPrivateHost(url.hostname) && !isLoopbackHost(url.hostname)) {
      options.warnings?.push(`${key} uses plain http to a private address; its credentials are sent in cleartext on that network`);
    } else if (!isLoopbackHost(url.hostname)) {
      errors.push(
        `${key} must use https unless it points to a loopback or private-network address `
        + '(set ALLOW_INSECURE_HTTP_ENDPOINTS=true to allow any plain-http host)',
      );
    }
  }
  if (url.username || url.password) {
    errors.push(`${key} must not contain credentials`);
  }
  return url;
}

function validateSecret(raw: string | undefined, key: string, errors: string[], required: boolean): void {
  if (!raw?.trim()) {
    if (required) errors.push(`${key} is required`);
    return;
  }
  if (Buffer.byteLength(raw.trim(), 'utf8') < 24) {
    errors.push(`${key} must contain at least 24 bytes of entropy`);
  }
}

export function validateEnv(env: Env = process.env): void {
  const errors: string[] = [];
  const providerList = env.AI_PROVIDERS?.trim();
  // Credential-bearing endpoints (AI base URLs, transcription) require https
  // unless they point at loopback. A self-hosted inference server on a private
  // network (`http://100.150.0.4:8080/v1`) has no certificate and is not
  // reachable from the internet, so an operator can opt out explicitly. It has
  // to be opt-in: the API key travels in cleartext, and nothing can tell a
  // private address from a public one at validation time reliably enough to
  // relax this automatically. A *literal* private address (RFC 1918, ULA,
  // CGNAT) is classified exactly and is accepted without the opt-in, with a
  // warning; see `isPrivateHost`.
  const allowInsecureHttp = validateBoolean(
    env.ALLOW_INSECURE_HTTP_ENDPOINTS,
    'ALLOW_INSECURE_HTTP_ENDPOINTS',
    errors,
  ) === true;
  const plainHttpWarnings: string[] = [];

  if (!providerList) {
    const model = env.AI_MODEL_NAME?.trim();
    if (!model) errors.push('AI_MODEL_NAME is required in single-provider mode');

    const baseUrl = validateUrl(
      env.AI_API_BASE_URL?.trim() || buildCloudflareBaseUrl(env.AI_CF_ACCOUNT_ID),
      'AI_API_BASE_URL',
      errors,
      { required: true, allowPlainHttp: allowInsecureHttp, warnings: plainHttpWarnings },
    );
    const apiKey = env.AI_API_KEY?.trim() || env.AI_CF_API_TOKEN?.trim();
    if (!apiKey && !(baseUrl && isLoopbackHost(baseUrl.hostname))) {
      errors.push('AI_API_KEY is required for non-loopback single-provider endpoints');
    }
  } else {
    const providers = providerList.split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
    if (providers.length === 0) errors.push('AI_PROVIDERS must contain at least one provider');
    if (new Set(providers).size !== providers.length) errors.push('AI_PROVIDERS must not contain duplicates');

    for (const provider of providers) {
      if (!/^[a-z0-9_-]+$/.test(provider)) {
        errors.push(`AI_PROVIDERS contains an invalid provider name: ${provider}`);
        continue;
      }
      const upper = provider.toUpperCase();
      const baseUrl = validateUrl(
        env[`AI_${upper}_BASE_URL`]?.trim() || buildCloudflareBaseUrl(env[`AI_${upper}_CF_ACCOUNT_ID`]),
        `AI_${upper}_BASE_URL`,
        errors,
        { required: true, allowPlainHttp: allowInsecureHttp, warnings: plainHttpWarnings },
      );
      const apiKey = env[`AI_${upper}_API_KEY`]?.trim() || env[`AI_${upper}_CF_API_TOKEN`]?.trim();
      if (!apiKey && !(baseUrl && isLoopbackHost(baseUrl.hostname))) {
        errors.push(`AI_${upper}_API_KEY is required for non-loopback providers`);
      }
      if (!env[`AI_${upper}_MODEL`]?.trim()) {
        errors.push(`AI_${upper}_MODEL is required in multi-provider mode`);
      }
      const tier = env[`AI_${upper}_TIER`]?.trim().toLowerCase();
      if (tier && tier !== 'standard' && tier !== 'fast' && tier !== 'powerful') {
        errors.push(`AI_${upper}_TIER must be standard, fast, or powerful`);
      }
      for (const flag of ['SUPPORTS_IMAGE', 'SUPPORTS_VIDEO', 'SUPPORTS_AUDIO', 'SUPPORTS_TOOLS', 'SUPPORTS_PARALLEL_TOOLS', 'STREAM_USAGE']) {
        validateBoolean(env[`AI_${upper}_${flag}`], `AI_${upper}_${flag}`, errors);
      }
      // ModelRouter reads this per-provider override before the global one, so a
      // bad value must fail startup like its global counterpart.
      const providerTokenParam = env[`AI_${upper}_MAX_TOKENS_PARAM`]?.trim();
      if (providerTokenParam && providerTokenParam !== 'max_tokens' && providerTokenParam !== 'max_completion_tokens') {
        errors.push(`AI_${upper}_MAX_TOKENS_PARAM must be max_tokens or max_completion_tokens`);
      }
    }
  }
  const defaultTier = env.AI_TIER?.trim().toLowerCase();
  if (defaultTier && defaultTier !== 'standard' && defaultTier !== 'fast' && defaultTier !== 'powerful') {
    errors.push('AI_TIER must be standard, fast, or powerful');
  }

  // Reader (`getToolTimeoutMs`) caps at 300 000; a larger value passed this
  // check and was silently ignored (fallback 30 000).
  validateInteger(env.AI_TOOL_TIMEOUT_MS, 'AI_TOOL_TIMEOUT_MS', errors, { min: 1_000, max: 300_000 });
  validateInteger(env.AI_TIMEOUT_MS, 'AI_TIMEOUT_MS', errors, { min: 1_000, max: 600_000 });
  validateInteger(env.AI_MAX_TOKENS, 'AI_MAX_TOKENS', errors, { min: 1, max: 1_000_000 });
  validateInteger(env.AI_MAX_TOOL_ITERATIONS, 'AI_MAX_TOOL_ITERATIONS', errors, { min: 1, max: 20 });
  validateInteger(env.AI_PROVIDER_COOLDOWN_MS, 'AI_PROVIDER_COOLDOWN_MS', errors, { min: 1_000, max: 3_600_000 });
  validateInteger(env.CONTEXT_MESSAGE_LIMIT, 'CONTEXT_MESSAGE_LIMIT', errors, { min: -1, max: 10_000 });
  validateInteger(env.TRANSCRIBE_TIMEOUT_MS, 'TRANSCRIBE_TIMEOUT_MS', errors, { min: 1_000, max: 600_000 });
  // Webhook keys are validated with the webhook parser's own syntax (see
  // `validateWebhookSyntax` below): this block replaces the older lenient
  // `validateInteger` calls for PORT/MAX_BODY_BYTES/MAX_TEXT_LENGTH, whose
  // trim-and-sign tolerance let values through that `parseWebhookConfig`
  // then rejected at server start.
  validateInteger(env.RATE_LIMIT_MESSAGES, 'RATE_LIMIT_MESSAGES', errors, { min: 1, max: 100_000 });
  validateInteger(env.RATE_LIMIT_WINDOW_SEC, 'RATE_LIMIT_WINDOW_SEC', errors, { min: 1, max: 86_400 });
  validateInteger(env.DOWNLOAD_MAX_MB, 'DOWNLOAD_MAX_MB', errors, { min: 1, max: 1_024 });
  validateInteger(env.MEDIA_CLEANUP_INTERVAL_MS, 'MEDIA_CLEANUP_INTERVAL_MS', errors, { min: 60_000, max: 86_400_000 });
  validateInteger(env.MEDIA_RETENTION_HOURS, 'MEDIA_RETENTION_HOURS', errors, { min: 1, max: 8_760 });
  if (env.ELASTRAX_TEMP_DIR && !env.ELASTRAX_TEMP_DIR.trim()) {
    errors.push('ELASTRAX_TEMP_DIR must not be empty');
  }
  if (env.YTDLP_PATH && !env.YTDLP_PATH.trim()) {
    errors.push('YTDLP_PATH must not be empty');
  }

  validateInteger(env.TOOL_MUTATION_COST_LIMIT, 'TOOL_MUTATION_COST_LIMIT', errors, { min: 1, max: 1000 });

  // The next block mirrors, key for key, the ranges enforced by the
  // `readIntegerEnv` call sites (warn-once + fallback) and the manual
  // parsers in the feature modules. Validating here turns a silently
  // ignored typo into one aggregated startup error, exactly as the
  // webhook block above does for `parseWebhookConfig`. Ranges must be
  // kept in step with the readers: `src/config/runtime.ts`
  // (`getAIRequestConfig`, `getStreamingConfig`, `getQueueConfig`,
  // `getTurnBudgetConfig`), `src/utils/DigestService.ts`,
  // `src/utils/scheduledTasks.ts`, `src/utils/ocr.ts`, `src/utils/tts.ts`,
  // `src/db/tokenUsage.ts`, `src/db/maintenance.ts`,
  // `src/db/index.ts` (`integerSetting`), and the manual parses in
  // `src/utils/mediaShared.ts` and `src/utils/feedback.ts`
  // (`EmbeddingService` uses `readIntegerEnv` since pass 24, CB-7).
  // Every range below is the reader's own
  // enforced range — never invented tighter — so a value that takes
  // effect today still boots. Keys whose readers accept non-integer
  // values by design stay out under their own syntax checks instead:
  // `MEDIA_STORAGE_MAX_MB` (fractional MB), `EMBEDDING_DEDUPE_THRESHOLD`
  // (float 0–1), and `FEEDBACK_MAX_PER_DAY` (fractional flooring in
  // `readMaxPerDay`); their tolerance is the documented behaviour, not
  // a silent fallback, so only a value the reader would *ignore* is
  // rejected here (see the feedback note below).
  validateInteger(env.AI_MAX_RESPONSE_BYTES, 'AI_MAX_RESPONSE_BYTES', errors, { min: 1, max: Number.MAX_SAFE_INTEGER });
  validateInteger(env.AI_MAX_TOOL_CALLS, 'AI_MAX_TOOL_CALLS', errors, { min: 1, max: 32 });
  validateInteger(env.AI_MAX_PARALLEL_TOOLS, 'AI_MAX_PARALLEL_TOOLS', errors, { min: 1, max: 16 });
  validateInteger(env.AI_MAX_TOOL_RESULT_BYTES, 'AI_MAX_TOOL_RESULT_BYTES', errors, { min: 1_024, max: 10 * 1024 * 1024 });
  validateInteger(env.AI_MAX_TOOL_RESULT_BYTES_TOTAL, 'AI_MAX_TOOL_RESULT_BYTES_TOTAL', errors, { min: 1_024, max: 40 * 1024 * 1024 });
  validateInteger(env.AI_OPERATIONAL_CONTEXT_LIMIT, 'AI_OPERATIONAL_CONTEXT_LIMIT', errors, { min: 1, max: 10_000 });
  validateInteger(env.MESSAGE_QUEUE_PER_ROOM_LIMIT, 'MESSAGE_QUEUE_PER_ROOM_LIMIT', errors, { min: 1, max: 1_000 });
  validateInteger(env.MESSAGE_QUEUE_GLOBAL_LIMIT, 'MESSAGE_QUEUE_GLOBAL_LIMIT', errors, { min: 1, max: 10_000 });
  validateInteger(env.MESSAGE_QUEUE_MAX_AGE_MS, 'MESSAGE_QUEUE_MAX_AGE_MS', errors, { min: 10_000, max: 3_600_000 });
  validateInteger(env.MESSAGE_QUEUE_SHUTDOWN_GRACE_MS, 'MESSAGE_QUEUE_SHUTDOWN_GRACE_MS', errors, { min: 1_000, max: 120_000 });
  validateInteger(env.STREAMING_EDIT_INTERVAL_WA, 'STREAMING_EDIT_INTERVAL_WA', errors, { min: 100, max: 30_000 });
  validateInteger(env.STREAMING_EDIT_INTERVAL_DC, 'STREAMING_EDIT_INTERVAL_DC', errors, { min: 100, max: 30_000 });
  validateInteger(env.STREAMING_EDIT_INTERVAL_TG, 'STREAMING_EDIT_INTERVAL_TG', errors, { min: 100, max: 30_000 });
  validateInteger(env.DIGEST_HOUR_UTC, 'DIGEST_HOUR_UTC', errors, { min: 0, max: 23 });
  validateInteger(env.DIGEST_LOOKBACK_HOURS, 'DIGEST_LOOKBACK_HOURS', errors, { min: 1, max: 720 });
  validateInteger(env.DIGEST_MAX_MESSAGES, 'DIGEST_MAX_MESSAGES', errors, { min: 1, max: 1_000 });
  // Reader is `readIntegerEnv(…, 8_000, { min: 1 })`
  // (`EmbeddingService.ts:106-107`): strict-integer syntax, any positive
  // value. Mirrored exactly — this key used to be read with `parseInt`,
  // which accepted trailing junk the strict validator rejects; the reader
  // was switched to the shared parser so the two agree (pass 24, CB-7).
  validateInteger(env.EMBEDDING_TIMEOUT_MS, 'EMBEDDING_TIMEOUT_MS', errors, { min: 1, max: Number.MAX_SAFE_INTEGER });
  // Reader is `parseStrictInteger` + `> 0` (`EmbeddingService.ts`
  // `readDimension`): strict syntax. The previous `parseInt` reader
  // accepted trailing junk that silently forked the embedding-space id;
  // reader and validator now share the strict syntax (pass 25, CB-5).
  validateInteger(env.EMBEDDING_DIMENSION, 'EMBEDDING_DIMENSION', errors, { min: 1, max: Number.MAX_SAFE_INTEGER });
  // Reader is `parseStrictInteger` + `> 0`, clamped to the 200 ceiling
  // (`PDFTool.ts` rasterise path). Strict syntax; previously `Number()`
  // accepted hex/floats. Values above 200 are clamped by the reader, so
  // only the lower bound is validated here (pass 25, CB-6).
  validateInteger(env.PDF_RASTER_MAX_PAGES, 'PDF_RASTER_MAX_PAGES', errors, { min: 1, max: Number.MAX_SAFE_INTEGER });
  validateInteger(env.SCHEDULED_TASKS_TIMEOUT_MS, 'SCHEDULED_TASKS_TIMEOUT_MS', errors, { min: 5_000, max: 900_000 });
  validateInteger(env.SCHEDULED_TASKS_MAX_RUNS_PER_DAY, 'SCHEDULED_TASKS_MAX_RUNS_PER_DAY', errors, { min: 0, max: 10_000 });
  validateInteger(env.SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY, 'SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY', errors, { min: 0, max: 1_000 });
  // `KB_OCR_ENABLED` disables on any of `0|false|no|off` and enables
  // otherwise (`ocr.ts:55`) — a typo like `fales` silently turns on paid
  // vision calls. Reject values outside disable-set ∪ enable-set, mirroring
  // the reader's own syntax (DIGEST precedent below).
  {
    const raw = (env.KB_OCR_ENABLED ?? '').trim().toLowerCase();
    if (raw !== '' && !['0', 'false', 'no', 'off', '1', 'true', 'yes', 'on'].includes(raw)) {
      errors.push('KB_OCR_ENABLED must be 0/false/no/off (disabled) or 1/true/yes/on (enabled)');
    }
  }
  validateInteger(env.KB_OCR_TIER, 'KB_OCR_TIER', errors, { min: 0, max: 2 });
  validateInteger(env.KB_OCR_MAX_BYTES, 'KB_OCR_MAX_BYTES', errors, { min: 4_096, max: 10 * 1024 * 1024 });
  validateInteger(env.KB_OCR_MAX_OUTPUT_TOKENS, 'KB_OCR_MAX_OUTPUT_TOKENS', errors, { min: 128, max: 16_000 });
  validateInteger(env.TTS_MAX_CHARS, 'TTS_MAX_CHARS', errors, { min: 1, max: 20_000 });
  validateInteger(env.TTS_TIMEOUT_MS, 'TTS_TIMEOUT_MS', errors, { min: 1_000, max: 300_000 });
  validateInteger(env.ROOM_DAILY_TOKEN_BUDGET, 'ROOM_DAILY_TOKEN_BUDGET', errors, { min: 0, max: Number.MAX_SAFE_INTEGER });
  // Reader is `Number` + `> 0` + safe-integer
  // (`mediaShared.ts:132-133`): it accepts `1e3`. Mirrored below via a
  // dedicated check — `validateInteger`'s strict syntax would be
  // tighter than the reader, so this key is *not* in the strict batch.
  {
    const raw = env.MEDIA_STORAGE_MAX_FILES;
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        errors.push('MEDIA_STORAGE_MAX_FILES must be a positive integer');
      }
    }
  }
  validateInteger(env.ELASTRAX_DB_BUSY_TIMEOUT_MS, 'ELASTRAX_DB_BUSY_TIMEOUT_MS', errors, { min: 0, max: 120_000 });
  // Retention keys throw in `src/db/maintenance.ts`, but only when the
  // (background, catch-swallowed) retention pass runs — so a typo there
  // used to delete nothing, forever, with one log line. Validate here
  // with the retention reader's own ranges.
  validateInteger(env.RETENTION_MESSAGES_DAYS, 'RETENTION_MESSAGES_DAYS', errors, { min: 30, max: 3_650 });
  validateInteger(env.RETENTION_MESSAGE_GRACE_DAYS, 'RETENTION_MESSAGE_GRACE_DAYS', errors, { min: 0, max: 365 });
  validateInteger(env.RETENTION_SENT_REMINDER_DAYS, 'RETENTION_SENT_REMINDER_DAYS', errors, { min: 7, max: 3_650 });
  validateInteger(env.RETENTION_TERMINAL_DELIVERY_DAYS, 'RETENTION_TERMINAL_DELIVERY_DAYS', errors, { min: 7, max: 3_650 });
  validateInteger(env.RETENTION_FLOW_SESSION_DAYS, 'RETENTION_FLOW_SESSION_DAYS', errors, { min: 1, max: 365 });
  validateInteger(env.RETENTION_CALENDAR_DAYS, 'RETENTION_CALENDAR_DAYS', errors, { min: 7, max: 3_650 });
  validateInteger(env.RETENTION_TOKEN_USAGE_DAYS, 'RETENTION_TOKEN_USAGE_DAYS', errors, { min: 7, max: 3_650 });
  validateInteger(env.RETENTION_BATCH_SIZE, 'RETENTION_BATCH_SIZE', errors, { min: 1, max: 10_000 });
  // Feedback's reader is `Number` with a `Math.max(1, …)` floor and a
  // 2 000 fallback for non-numeric input (`feedback.ts:62-67`): 0 floors
  // to 1 and fractions floor, so those take effect today. Only a value
  // the reader ignores (non-numeric / negative / non-finite) fails here.
  {
    const raw = env.FEEDBACK_MAX_PER_DAY;
    if (raw !== undefined && raw.trim() !== '') {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        errors.push('FEEDBACK_MAX_PER_DAY must be a non-negative number');
      }
    }
  }

  const syncMode = env.ELASTRAX_DB_SYNCHRONOUS?.trim().toUpperCase();
  if (syncMode && syncMode !== 'OFF' && syncMode !== 'NORMAL' && syncMode !== 'FULL') {
    errors.push('ELASTRAX_DB_SYNCHRONOUS must be OFF, NORMAL, or FULL');
  }

  validateFloat(env.AI_TEMPERATURE, 'AI_TEMPERATURE', errors, { min: 0, max: 2 });

  validateWebhookSyntax(env, errors);

  for (const key of [
    'AUTO_REPLY_ALL',
    'ALLOW_TOOLS',
    'CONTEXT_SUMMARIZE',
    'LONG_TERM_MEMORY',
    'AI_STREAMING',
    'AI_VERBOSE_LOGS',
    // Retention dry-run's reader throws on anything but true/false
    // (`maintenance.ts:22-27`), so this row only moves that failure to
    // aggregated startup validation.
    'RETENTION_DRY_RUN',
  ]) {
    validateBoolean(env[key], key, errors);
  }

  // `DIGEST_ENABLED`/`DIGEST_MEDIA_ENABLED` are read with an exact
  // `=== 'true'` comparison (`DigestService.ts:81-82`): `TRUE`, ` true `
  // and `1` all read as false. `validateBoolean` would be LOOSER (it
  // trims/lowercases), letting those typos boot silently-disabled —
  // the exact failure this block exists to remove. Validate with the
  // reader's own exact-match syntax, like `validateWebhookSyntax`.
  // `ADMIN_COOKIE_INSECURE` is deliberately NOT validated here: its
  // reader (`admin/auth.ts:43`) accepts `1|true|yes|on`, a wider set
  // than true/false, so a strict row would reject configs that work.
  for (const key of ['DIGEST_ENABLED', 'DIGEST_MEDIA_ENABLED']) {
    const raw = env[key];
    if (raw !== undefined && raw.trim() !== '' && raw !== 'true' && raw !== 'false') {
      errors.push(`${key} must be exactly "true" or "false"`);
    }
  }

  // Capability flags are read in `ModelRouter.loadProviders()` through
  // `envBoolean`, which *throws* on anything other than true/false. In
  // single-provider mode that throw surfaced on the first chat call, so a typo
  // like `AI_SUPPORTS_IMAGE=yes` broke every message instead of failing startup
  // once with the aggregated error. `AI_SUPPORTS_VIDEO`/`AUDIO` are accepted for
  // symmetry with the per-provider forms.
  for (const key of [
    'AI_SUPPORTS_IMAGE',
    'AI_SUPPORTS_VIDEO',
    'AI_SUPPORTS_AUDIO',
    'AI_SUPPORTS_TOOLS',
    'AI_SUPPORTS_PARALLEL_TOOLS',
    'AI_STREAM_USAGE',
  ]) {
    validateBoolean(env[key], key, errors);
  }
  const maxTokensParam = env.AI_MAX_TOKENS_PARAM?.trim();
  if (maxTokensParam && maxTokensParam !== 'max_tokens' && maxTokensParam !== 'max_completion_tokens') {
    errors.push('AI_MAX_TOKENS_PARAM must be max_tokens or max_completion_tokens');
  }
  const toolLoadingMode = env.TOOL_LOADING_MODE?.trim().toLowerCase();
  if (toolLoadingMode && toolLoadingMode !== 'all' && toolLoadingMode !== 'search') {
    errors.push('TOOL_LOADING_MODE must be all or search');
  }
  const pluginAllowed = env.PLUGIN_ALLOWED_PERMISSIONS?.trim();
  if (pluginAllowed) {
    // `resolveAllowedPluginPermissions` filters unknown tokens and falls back
    // to the default floor when none remain, so a typo silently disabled the
    // operator's allowlist instead of reporting it.
    const tokens = pluginAllowed.split(',').map(token => token.trim().toLowerCase()).filter(Boolean);
    const known: readonly string[] = PLUGIN_PERMISSION_LEVELS;
    if (tokens.length === 0 || tokens.some(token => !known.includes(token))) {
      errors.push(`PLUGIN_ALLOWED_PERMISSIONS must be a comma-separated list of: ${PLUGIN_PERMISSION_LEVELS.join(', ')}`);
    }
  }

  validateUrl(env.TRANSCRIBE_ENDPOINT, 'TRANSCRIBE_ENDPOINT', errors, { allowPlainHttp: allowInsecureHttp, warnings: plainHttpWarnings });
  // Embeddings and TTS carry API keys in headers exactly like the AI base URLs
  // and transcription above, so they get the same https-unless-private policy
  // instead of the raw read EmbeddingService/tts did previously.
  validateUrl(env.EMBEDDING_API_URL, 'EMBEDDING_API_URL', errors, { allowPlainHttp: allowInsecureHttp, warnings: plainHttpWarnings });
  validateUrl(env.TTS_BASE_URL, 'TTS_BASE_URL', errors, { allowPlainHttp: allowInsecureHttp, warnings: plainHttpWarnings });
  validateUrl(env.SEARXNG_URL, 'SEARXNG_URL', errors, { allowPlainHttp: true });
  validateUrl(env.SEERR_API_URL, 'SEERR_API_URL', errors, { allowPlainHttp: true });
  validateUrl(env.JELLYFIN_API_URL, 'JELLYFIN_API_URL', errors, { allowPlainHttp: true });
  validateUrl(env.JELLYFIN_EXTERNAL_URL, 'JELLYFIN_EXTERNAL_URL', errors);

  validateSecret(env.WEBHOOK_SECRET, 'WEBHOOK_SECRET', errors, false);
  validateSecret(env.SEERR_WEBHOOK_SECRET, 'SEERR_WEBHOOK_SECRET', errors, false);
  validateSecret(env.JELLYFIN_WEBHOOK_SECRET, 'JELLYFIN_WEBHOOK_SECRET', errors, false);
  // METRICS_AUTH_TOKEN is deliberately not length-checked here: a short token
  // only disables /metrics and /admin (readOptionalSharedSecret fails soft),
  // which is the documented behaviour. Failing startup over a telemetry token
  // contradicted it. WEBHOOK_SECRET and the per-service secrets still hard-fail
  // because intake cannot authenticate without them.

  if (errors.length > 0) {
    for (const error of errors) logger.error(error);
    throw new Error(`Environment validation failed with ${errors.length} error(s)`);
  }

  // An accepted private-network literal over http: no opt-in needed, but the
  // cleartext exposure is still named once per endpoint.
  for (const warning of plainHttpWarnings) logger.warn(warning);

  if (allowInsecureHttp) {
    logger.warn(
      'ALLOW_INSECURE_HTTP_ENDPOINTS is set: plain http:// is accepted for AI provider base URLs, '
      + 'TRANSCRIBE_ENDPOINT, EMBEDDING_API_URL and TTS_BASE_URL, so those API keys are sent in cleartext. Keep those hosts on a trusted private network.',
    );
  }

  // Owner ids are warn-only (pass 27 review, F-04): resolution is
  // per-platform with specific-id-wins fallback
  // (`AuthService.resolveOwnerIdForPlatform`), and there is no
  // WhatsApp enable/disable flag, so an unconditional requirement would
  // break supported Telegram/Discord-only deploys. A malformed id
  // silently matches nobody — name it once instead.
  const ownerWarnings: string[] = [];
  const ownerJid = env.BOT_OWNER_JID?.trim();
  if (ownerJid && !/^\d+@s\.whatsapp\.net$/i.test(ownerJid) && !/^[^@\s]+@lid$/i.test(ownerJid)) {
    ownerWarnings.push('BOT_OWNER_JID does not look like a WhatsApp JID (expected <number>@s.whatsapp.net or <id>@lid); owner tools on WhatsApp will match nobody');
  }
  for (const key of ['BOT_OWNER_TELEGRAM_ID', 'BOT_OWNER_DISCORD_ID'] as const) {
    const raw = env[key]?.trim();
    if (raw && !/^\d+$/.test(raw)) {
      ownerWarnings.push(`${key} does not look like a numeric id; owner tools on that platform will match nobody`);
    }
  }
  if (!ownerJid && !env.BOT_OWNER_TELEGRAM_ID?.trim() && !env.BOT_OWNER_DISCORD_ID?.trim()) {
    ownerWarnings.push('No owner id configured (BOT_OWNER_JID / BOT_OWNER_TELEGRAM_ID / BOT_OWNER_DISCORD_ID); owner-only tools will be unusable');
  }
  for (const warning of ownerWarnings) logger.warn(warning);
}
