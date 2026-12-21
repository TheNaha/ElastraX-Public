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

/**
 * Dashboard-facing error text: sanitized, clamped and secret-redacted. Raw
 * `getErrorMessage` shipped control characters and credential-shaped provider/DB
 * error text into admin responses.
 */
export function safeErrorText(error: unknown, maxLength = 2000): string {
  return redactSecrets(safeErrorMessage(error, maxLength));
}

// Credential shapes redacted by `redactSecrets` below: JSON `"key": value`
// (template rendering JSON-stringifies whole subtrees, and the quote between
// key and colon broke the bare pattern, shipping the value verbatim — pass 25
// reviewer catch), bare `key=value` / `Authorization: <scheme> <value>`,
// and bare JWTs. The key match is a *substring* rule — the same
// `SENSITIVE_KEY` vocabulary `sanitizeWebhookBody` uses
// (`webhooks/utils.ts`) — because requiring the key to equal the label
// shipped `access_token`/`client_secret`/`refresh_token` verbatim (pass 26,
// CB-1). Over-redaction in message text is the accepted cost: a redacted
// debug line beats a shipped credential.
//
// Implementation (pass 26 reviewer catch): a single linear scan, no
// backtracking-prone regexes — the first regex attempt was quadratic on
// long word runs (23 s on 100 k chars, reachable from sender-controlled
// webhook payloads). Words are matched once and substring-tested in O(1)
// average time; JSON values are consumed depth-aware so array/object
// values cannot leak their tail past the first comma.

const SECRET_WORDS = /(?:token|api[-_]?key|secret|password|passphrase|authorization|cookie|private[-_]?key|credential)/i;
const REDACTED = '"[redacted]"';
const REDACTED_PLAIN = '[redacted]';

function isSecretKey(key: string): boolean {
  return SECRET_WORDS.test(key.replace(/[-\s]/g, '_'));
}

/** Index just past the JSON string starting at `start` (the opening quote). */
function scanJsonString(input: string, start: number): number {
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') { i += 2; continue; }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return input.length;
}

/**
 * Index just past a JSON value starting at `start`: a string, a balanced
 * array/object span (string-aware), or a bare scalar up to `,`, `}` or `]`.
 */
function scanJsonValue(input: string, start: number): number {
  const first = input[start];
  if (first === '"') return scanJsonString(input, start);
  if (first === '[' || first === '{') {
    let depth = 0;
    let i = start;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === '"') { i = scanJsonString(input, i); continue; }
      if (ch === '[' || ch === '{') depth += 1;
      else if (ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return input.length;
  }
  let i = start;
  while (i < input.length && !/[\s,}\]]/.test(input[i]!)) i += 1;
  return i;
}

/** Replace anything credential-shaped with a marker. */
export function redactSecrets(input: string): string {
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const ch = input[i]!;

    // JSON string: a secret key followed by `:` redacts its whole value.
    if (ch === '"') {
      const keyEnd = scanJsonString(input, i);
      const key = input.slice(i + 1, Math.max(i + 1, keyEnd - 1));
      let j = keyEnd;
      while (j < len && /\s/.test(input[j]!)) j += 1;
      if (input[j] === ':' && keyEnd - i >= 2 && isSecretKey(key)) {
        let v = j + 1;
        while (v < len && /\s/.test(input[v]!)) v += 1;
        const valueEnd = scanJsonValue(input, v);
        out += `"${key}"${input.slice(keyEnd, v)}${REDACTED}`;
        i = valueEnd;
        continue;
      }
      out += input.slice(i, keyEnd);
      i = keyEnd;
      continue;
    }

    // Bare JWT — checked before the word run, which would otherwise consume
    // the first segment and ship the rest. Manual scan (no slice copies):
    // `eyJ` + two dot-separated runs of >=10 word chars, twice more.
    if (ch === 'e' && input.startsWith('eyJ', i)) {
      let jwtEnd = i + 3;
      let segmentsOk = true;
      for (let seg = 0; seg < 3; seg += 1) {
        let segLen = 0;
        while (jwtEnd < len && /[A-Za-z0-9_-]/.test(input[jwtEnd]!)) { jwtEnd += 1; segLen += 1; }
        if (segLen < 10) { segmentsOk = false; break; }
        if (seg < 2) {
          if (input[jwtEnd] !== '.') { segmentsOk = false; break; }
          jwtEnd += 1;
        }
      }
      if (segmentsOk) {
        out += REDACTED_PLAIN;
        i = jwtEnd;
        continue;
      }
    }

    // Word run: a secret-bearing label + separator redacts the value;
    // `Bearer`/`Basic`/`Digest` as a value word (Authorization scheme) is
    // kept and its credential redacted by the following-token rule below.
    if (/[A-Za-z0-9_-]/.test(ch)) {
      let j = i;
      while (j < len && /[A-Za-z0-9_-]/.test(input[j]!)) j += 1;
      const word = input.slice(i, j);
      let k = j;
      while (k < len && /\s/.test(input[k]!)) k += 1;
      const sep = input[k];
      if ((sep === ':' || sep === '=') && isSecretKey(word)) {
        let v = k + 1;
        while (v < len && /\s/.test(input[v]!)) v += 1;
        let valueWordEnd = v;
        while (valueWordEnd < len && !/\s/.test(input[valueWordEnd]!)) valueWordEnd += 1;
        const valueWord = input.slice(v, valueWordEnd);
        const scheme = /^(bearer|basic|digest)$/i.test(valueWord) ? valueWord : null;
        if (scheme !== null) {
          // Digest carries comma-separated params (`response=…`); redact to
          // end of line. Bearer/Basic carry one token — whitespace ends it.
          let credEnd = valueWordEnd;
          if (scheme.toLowerCase() === 'digest') {
            while (credEnd < len && input[credEnd] !== '\n') credEnd += 1;
          } else {
            while (credEnd < len && /\s/.test(input[credEnd]!)) credEnd += 1;
            while (credEnd < len && !/\s/.test(input[credEnd]!)) credEnd += 1;
          }
          if (credEnd > valueWordEnd) {
            out += `${word}${input.slice(j, v)}${scheme} ${REDACTED_PLAIN}`;
            i = credEnd;
            continue;
          }
        }
        out += `${word}${input.slice(j, v)}${REDACTED_PLAIN}`;
        i = valueWordEnd;
        continue;
      }
      // Bare scheme word anywhere (`Bearer <token>` in prose): the word
      // itself is not secret, but the credential after it is.
      if (/^(bearer|basic)$/i.test(word)) {
        const c = k;
        let credEnd = c;
        while (credEnd < len && !/\s/.test(input[credEnd]!)) credEnd += 1;
        if (credEnd > c) {
          out += `${word}${input.slice(j, c)}${REDACTED_PLAIN}`;
          i = credEnd;
          continue;
        }
      }
      out += word;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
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
