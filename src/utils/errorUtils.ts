import { clampTextEnd } from './textUtils';

/**
 * Replace control characters (and DEL) in `text` with `replacement`.
 * Prevents terminal control-sequence injection and log-injection via strings
 * that may contain raw newlines, escape codes, or other non-printable bytes
 * from provider APIs. Both `sanitizeErrorMessage` and filename sanitizers
 * share this idiom so the control-character policy lives in one place.
 */
export function stripControlChars(text: string, replacement = ' '): string {
  return Array.from(text, character => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? replacement : character;
  }).join('');
}

/**
 * Sanitize an error message by replacing control characters with spaces.
 * Prevents terminal control-sequence injection and log-injection via
 * error strings that may contain raw newlines, escape codes, or other
 * non-printable bytes from provider APIs.
 */
export function sanitizeErrorMessage(text: string, maxLength = 500): string {
  // `clampTextEnd`, not `.slice`: a plain slice can split a surrogate pair at
  // the cut and leave a lone surrogate (rendered as U+FFFD) at the end.
  return clampTextEnd(stripControlChars(text, ' '), maxLength);
}

/**
 * Extract a safe, sanitized error message from an unknown value.
 * Used by providers and DB utilities that surface errors to users or logs.
 */
export function safeErrorMessage(error: unknown, maxLength = 500): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeErrorMessage(raw, maxLength);
}

// Credential shapes redacted by `redactSecrets` below: JSON `"key": value`
// (template rendering JSON-stringifies whole subtrees, and the quote between
// key and colon broke the bare pattern, shipping the value verbatim — pass 25
// reviewer catch), bare `key=value` / `Bearer <value>`, and bare JWTs. The key
// match is a *substring* rule — the same `SENSITIVE_KEY` vocabulary
// `sanitizeWebhookBody` uses (`webhooks/utils.ts`) — because requiring the key
// to equal the label shipped `access_token`/`client_secret`/`refresh_token`
// verbatim (pass 26, CB-1). Over-redaction in message text is the accepted
// cost: a redacted debug line beats a shipped credential.

const SECRET_KEY_LABEL = String.raw`[\w-]*(?:token|api[-_]?key|secret|password|passphrase|authorization|cookie|private[-_]?key|credential)[\w-]*`;

/** Replace anything credential-shaped with a marker. */
export function redactSecrets(input: string): string {
  // JSON first: `"key":"value"`, `"key":true`, `"key":123`. The value pattern
  // handles escaped quotes and non-strings so no tail of the value survives,
  // and the replaced region keeps no quotes of its own — output stays valid
  // JSON with the value swapped for the marker string.
  const json = input.replace(
    new RegExp(`"(${SECRET_KEY_LABEL})"(\\s*:\\s*)(?:"(?:\\\\.|[^"\\\\])*"|[^\\s,}\\]]+)`, 'gi'),
    (_match, key: string, separator: string) => `"${key}"${separator}"[redacted]"`,
  );
  // `Bearer <value>` before the bare pass: after `Authorization:` the bare
  // pass would consume only the word `Bearer` and ship the credential itself.
  const bearer = json.replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]');
  // Bare `key=value` / `key: value` (label + separator captured). A key is
  // any run ending at the separator whose label contains a secret word, so
  // `access_token=…` is caught as well as the exact labels.
  const bare = bearer.replace(
    new RegExp(`([A-Za-z0-9_-]*?(?:token|api[-_]?key|secret|password|passphrase|authorization|cookie|private[-_]?key|credential)[A-Za-z0-9_-]*)(\\s*[:=]\\s*)(\\S+)`, 'gi'),
    // `Authorization: Bearer [redacted]` (from the pass above) keeps its
    // scheme word; redacting it too would double the marker.
    (_match, label: string, separator: string, value: string) =>
      value.toLowerCase() === 'bearer' ? `${label}${separator}${value}` : `${label}${separator}[redacted]`,
  );
  // Bare JWTs.
  return bare.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted]');
}

/** Coerce an unknown value to an Error, preserving real Errors as-is. */
export function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function getErrorMessage(error: unknown, fallback: string = 'Unknown error'): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  if (typeof error === 'string' && error.trim()) {
    return error;
  }

  return fallback;
}

/**
 * True when a SQLite error is a UNIQUE / PRIMARY KEY constraint violation.
 *
 * Callers use it to recover from a lost read-then-insert race: the row now
 * exists, so the insert can be retried as an update instead of surfacing a 500.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  // Deliberately narrow: a bare /constraint failed/i also matched NOT NULL and
  // CHECK violations, which no amount of "someone else created it" recovery can
  // fix - the caller's update then matched zero rows and logged a false success.
  return /unique constraint failed|primary key|already exists|duplicate key/i.test(getErrorMessage(error));
}
