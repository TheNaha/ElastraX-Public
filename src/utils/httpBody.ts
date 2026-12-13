/**
 * @file src/utils/httpBody.ts
 * @description Bounded read of a `fetch` Response body.
 *
 * `response.text()` / `arrayBuffer()` buffer the whole payload before any size
 * check can run, so a chunked response with no `Content-Length` is unbounded in
 * practice. Reading through a stream lets the cap be enforced as bytes arrive.
 *
 * Callers that need a specific error type (a provider error, an
 * `HttpClientError`) wrap the thrown `Error`.
 */

/** Default ceiling for a response this module reads. */
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Thrown when a body passes the byte ceiling. A distinct type so callers can map
 * it to their own diagnostic (e.g. `AIProtocolError('response_too_large')`)
 * without matching on the message text.
 */
export class ResponseBodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(label: string, maxBytes: number) {
    super(`${label} exceeds ${maxBytes} bytes.`);
    this.name = 'ResponseBodyTooLargeError';
    this.maxBytes = maxBytes;
  }
}

/**
 * Read `response` as bytes, refusing more than `maxBytes`.
 *
 * The single bounded reader for `fetch` bodies: `response.text()` /
 * `arrayBuffer()` buffer the whole payload before any size check can run, so a
 * chunked response with no `Content-Length` is unbounded in practice. Every
 * rejection — including the declared-length fast path — cancels the body, so a
 * gateway does not keep draining a response this module already refused.
 *
 * @param label - used in the error message, e.g. "SearXNG response".
 */
export interface ReadBoundedOptions {
  /**
   * Return the first `maxBytes` instead of throwing when the body is larger.
   *
   * For callers that only need a prefix (a page that is truncated for the model
   * anyway), turning a previously-successful read into an error is worse than
   * returning less data.
   */
  truncate?: boolean;
}

export async function readResponseBytesBounded(
  response: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label = 'Response',
  options: ReadBoundedOptions = {},
): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('maxBytes must be a positive integer.');
  }
  const tooLarge = (): Error => new ResponseBodyTooLargeError(label, maxBytes);

  const cancelBody = async (): Promise<void> => {
    await response.body?.cancel().catch(() => undefined);
  };

  if (!options.truncate) {
    const declaredHeader = response.headers?.get?.('content-length') ?? null;
    const declared = declaredHeader === null ? 0 : Number(declaredHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBody();
      throw tooLarge();
    }
  }

  if (!response.body) {
    // A bodyless Response (test doubles, polyfills) cannot be read
    // incrementally, so `response.text()` buffers the whole payload before
    // the cap can run. Real fetch Responses essentially always have a
    // body, so this branch is a contract backstop, not the hot path:
    // a declared over-cap length refuses before buffering; otherwise the
    // buffered result is returned, prefix-truncated in truncate mode
    // (preserving the documented truncate contract — pass 25 reviewer
    // catch) and refused in normal mode.
    const header = response.headers?.get?.('content-length') ?? null;
    const declared = header === null ? null : Number(header);
    if (!options.truncate && declared !== null && Number.isFinite(declared) && declared > maxBytes) {
      throw tooLarge();
    }
    const text = await response.text();
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.byteLength <= maxBytes) return bytes;
    if (!options.truncate) throw tooLarge();
    return bytes.subarray(0, maxBytes);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (!options.truncate) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
        // Keep the prefix that fits and stop reading; the rest is not wanted.
        chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    // The size branch already cancelled; cancel() is idempotent, and a reader
    // that errored on its own should not be cancelled twice.
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total);
}

/**
 * Read `response` as UTF-8, refusing more than `maxBytes`.
 *
 * @param label - used in the error message, e.g. "SearXNG response".
 */
export async function readResponseTextBounded(
  response: Response,
  maxBytes: number = DEFAULT_MAX_RESPONSE_BYTES,
  label = 'Response',
  options: ReadBoundedOptions = {},
): Promise<string> {
  return (await readResponseBytesBounded(response, maxBytes, label, options)).toString('utf8');
}
