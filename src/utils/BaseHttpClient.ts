import { logger } from './logger';
import { safeErrorMessage, sanitizeErrorMessage } from './errorUtils';

export interface HttpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export class HttpClientError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly retryable: boolean;

  constructor(
    service: string,
    method: string,
    path: string,
    code: string,
    message: string,
    options: { status?: number; retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'HttpClientError';
    this.code = code;
    this.status = options.status;
    this.service = service;
    this.method = method;
    this.path = path;
    this.retryable = options.retryable ?? false;
  }
}

export abstract class BaseHttpClient {
  protected readonly baseUrl: string;
  protected readonly defaultHeaders: Record<string, string>;
  protected readonly log;
  protected readonly defaultTimeoutMs: number;
  protected readonly maxResponseBytes: number;
  private readonly moduleName: string;
  private readonly binaryPaths = new Map<string, { maxBytes: number }>();

  constructor(
    baseUrl: string,
    defaultHeaders: Record<string, string> = {},
    moduleName = 'BaseHttpClient',
    defaultTimeoutMs = 30_000,
    maxResponseBytes = 10 * 1024 * 1024,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.moduleName = moduleName;
    this.defaultHeaders = {
      Accept: 'application/json',
      ...defaultHeaders,
    };
    this.log = logger.child({ module: moduleName });
    this.defaultTimeoutMs = normalizePositiveInteger(defaultTimeoutMs, 30_000);
    this.maxResponseBytes = normalizePositiveInteger(maxResponseBytes, 10 * 1024 * 1024);
  }

  get isConfigured(): boolean {
    return this.baseUrl !== '';
  }

  protected async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    options: HttpRequestOptions = {},
  ): Promise<T> {
    const service = this.moduleName.replace(/Client$/, '');
    const url = `${this.baseUrl}${path}`;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch (error) {
      throw new HttpClientError(service, method, path, 'INVALID_URL', 'Invalid upstream URL.', { cause: error });
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new HttpClientError(service, method, path, 'INVALID_PROTOCOL', `Invalid upstream protocol: ${parsedUrl.protocol}`);
    }

    const headers: Record<string, string> = { ...this.defaultHeaders, ...extraHeaders };
    const serializedBody = serializeBody(body, headers);
    const controller = new AbortController();
    const timeoutMs = normalizePositiveInteger(options.timeoutMs ?? this.defaultTimeoutMs, this.defaultTimeoutMs);
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new HttpClientError(service, method, path, 'TIMEOUT', `${service} request timed out after ${timeoutMs}ms.`, { retryable: true }));
    }, timeoutMs);
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    this.log.debug({ method, path }, 'API request');
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: serializedBody,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
      if (error instanceof HttpClientError) throw error;
      if (timedOut) {
        throw new HttpClientError(service, method, path, 'TIMEOUT', `${service} request timed out after ${timeoutMs}ms.`, { retryable: true, cause: error });
      }
      // A caller abort is not a network failure: reporting it as
      // `NETWORK_ERROR` with `retryable: true` made a deliberate cancel
      // indistinguishable from an upstream outage, so retry logic retried work
      // the caller had cancelled and the log blamed the network.
      if (options.signal?.aborted) {
        throw new HttpClientError(service, method, path, 'ABORTED', `${service} request was aborted.`, {
          retryable: false,
          cause: error,
        });
      }
      throw new HttpClientError(service, method, path, 'NETWORK_ERROR', `${service} request failed: ${safeErrorMessage(error)}`, {
        retryable: true,
        cause: error,
      });
    }

    // The timeout and the caller-abort listener must stay armed until the body
    // has been consumed. They used to be cleared in a `finally` around `fetch`,
    // so an upstream that sent headers and then stalled the body hung the
    // request forever with nothing able to cancel it.
    try {
      if (!response.ok) {
        let text = '';
        try {
          text = await readResponseText(response, this.maxResponseBytes, service, method, path);
        } catch (error) {
          // A body read that hit the timeout is a timeout, not an HTTP error
          // with an empty detail.
          if (timedOut) {
            throw new HttpClientError(service, method, path, 'TIMEOUT', `${service} response body timed out after ${timeoutMs}ms.`, { retryable: true, cause: error });
          }
          // A `RESPONSE_TOO_LARGE` from `readResponseText` explains the upstream
          // fault; swallowing it produced a generic HTTP_ERROR with no detail.
          if (error instanceof HttpClientError) throw error;
        }
        const detail = sanitizeResponseText(text);
        this.log.error({ status: response.status, path }, 'API error');
        throw new HttpClientError(
          service,
          method,
          path,
          'HTTP_ERROR',
          `${service} API ${method} ${path} failed: ${response.status}${detail ? ` ${detail}` : ''}`,
          { status: response.status, retryable: response.status === 429 || response.status >= 500 },
        );
      }
      if (response.status === 204 || response.status === 205) return undefined as T;
      const binary = this.binaryPaths.get(`${method} ${path}`);
      if (binary) {
        try {
          return await readBinaryResponse(response, binary.maxBytes, service, method, path) as T;
        } catch (error) {
          if (error instanceof HttpClientError) throw error;
          if (timedOut) {
            throw new HttpClientError(service, method, path, 'TIMEOUT', `${service} response body timed out after ${timeoutMs}ms.`, { retryable: true, cause: error });
          }
          throw new HttpClientError(service, method, path, 'INVALID_RESPONSE', `${service} returned an unreadable binary body: ${safeErrorMessage(error)}`, { cause: error });
        }
      }
      try {
        return await readJsonResponse<T>(response, this.maxResponseBytes, service, method, path);
      } catch (error) {
        if (error instanceof HttpClientError) throw error;
        if (timedOut) {
          throw new HttpClientError(service, method, path, 'TIMEOUT', `${service} response body timed out after ${timeoutMs}ms.`, { retryable: true, cause: error });
        }
        throw new HttpClientError(service, method, path, 'INVALID_RESPONSE', `${service} returned invalid JSON: ${safeErrorMessage(error)}`, { cause: error });
      }
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Declare that a `METHOD path` returns binary rather than JSON, with its own
   * size cap. This keeps binary downloads (text-to-speech audio) on the same
   * timeout, redirect and protocol policy as everything else instead of
   * introducing a second HTTP client with different rules.
   */
  protected expectBinary(method: string, path: string, maxBytes: number): void {
    this.binaryPaths.set(`${method.toUpperCase()} ${path}`, { maxBytes: normalizePositiveInteger(maxBytes, this.maxResponseBytes) });
  }

  protected get<T>(path: string, extraHeaders?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.request<T>('GET', path, undefined, extraHeaders, options);
  }

  protected post<T>(path: string, body?: unknown, extraHeaders?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.request<T>('POST', path, body, extraHeaders, options);
  }

  protected put<T>(path: string, body?: unknown, extraHeaders?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.request<T>('PUT', path, body, extraHeaders, options);
  }

  protected delete<T>(path: string, body?: unknown, extraHeaders?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.request<T>('DELETE', path, body, extraHeaders, options);
  }
}

function serializeBody(body: unknown, headers: Record<string, string>): BodyInit | undefined {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof FormData || body instanceof URLSearchParams || body instanceof Blob) return body;
  if (Buffer.isBuffer(body)) return body as unknown as BodyInit;
  if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
  return JSON.stringify(body);
}

async function readResponseText(response: Response, maxBytes: number, service: string, method: string, path: string): Promise<string> {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      if (!result.value) continue;
      total += result.value.byteLength;
      if (total > maxBytes) throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
      chunks.push(Buffer.from(result.value));
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readJsonResponse<T>(response: Response, maxBytes: number, service = 'HTTP', method = 'GET', path = ''): Promise<T> {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
    }
  }
  if (!response.body) {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (Buffer.byteLength(text) > maxBytes) throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
      return JSON.parse(text) as T;
    }
    return response.json() as Promise<T>;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
        chunks.push(value);
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
  const body = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
  return JSON.parse(body) as T;
}

async function readBinaryResponse(response: Response, maxBytes: number, service: string, method: string, path: string): Promise<Buffer> {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
    }
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new HttpClientError(service, method, path, 'RESPONSE_TOO_LARGE', `Upstream response exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total);
}

function sanitizeResponseText(text: string): string {
  // Preserve the original trim-before-truncate order: control characters are
  // replaced first, then surrounding whitespace is removed, then the result is
  // capped. Passing text.length keeps sanitizeErrorMessage from truncating
  // before the trim can see the full string.
  return sanitizeErrorMessage(text, text.length).trim().slice(0, 200);
}

function normalizePositiveInteger(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
