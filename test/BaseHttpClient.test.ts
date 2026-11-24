/**
 * @file test/BaseHttpClient.test.ts
 * @description The shared bounded-body reader behind `BaseHttpClient` (Jellyfin,
 *              Seerr, TTS, …).
 *
 * The three per-client copies were replaced by `readResponseBytesBounded`; these
 * tests pin the parts a refactor can silently change: the `RESPONSE_TOO_LARGE`
 * mapping, cancellation of an oversized body, minimal `json()`-only doubles, and
 * a normal JSON response.
 */
import { afterEach, describe, expect, test, mock } from 'bun:test';
import { BaseHttpClient, HttpClientError } from '../src/utils/BaseHttpClient';

class TestClient extends BaseHttpClient {
  constructor(maxResponseBytes = 1024) {
    super('https://api.test', {}, 'TestClient', 5_000, maxResponseBytes);
  }

  get<T>(path = '/thing'): Promise<T> {
    return this.request<T>('GET', path);
  }

  /** Register a binary endpoint and request it with the caller's verb casing. */
  binary(method: string, path = '/binary'): Promise<Buffer> {
    this.expectBinary(method, path, 16);
    return (this as unknown as { request: (verb: string, path: string) => Promise<Buffer> }).request(method, path);
  }
}

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

describe('BaseHttpClient bounded response reading', () => {
  test('parses a normal JSON response', async () => {
    global.fetch = mock(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    await expect(new TestClient().get()).resolves.toEqual({ ok: true });
  });

  test('accepts a json()-only double', async () => {
    global.fetch = mock(async () => ({ ok: true, json: async () => ({ ok: 'double' }) } as Response)) as unknown as typeof fetch;
    await expect(new TestClient().get()).resolves.toEqual({ ok: 'double' });
  });

  test('maps a declared Content-Length over the cap to RESPONSE_TOO_LARGE', async () => {
    global.fetch = mock(async () => new Response('x', {
      status: 200,
      headers: { 'content-length': '5000' },
    })) as unknown as typeof fetch;
    const error = await new TestClient(1024).get().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpClientError);
    expect((error as HttpClientError).code).toBe('RESPONSE_TOO_LARGE');
  });

  test('cancels the body it refuses on the declared length', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ignored'));
      },
      cancel() {
        cancelled = true;
      },
    });
    global.fetch = mock(async () => new Response(body, {
      status: 200,
      headers: { 'content-length': '5000' },
    })) as unknown as typeof fetch;
    await expect(new TestClient(1024).get()).rejects.toBeInstanceOf(HttpClientError);
    expect(cancelled).toBe(true);
  });

  test('maps a chunked body over the cap to RESPONSE_TOO_LARGE', async () => {
    const chunk = new Uint8Array(2048);
    global.fetch = mock(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200 })) as unknown as typeof fetch;
    const error = await new TestClient(1024).get().catch((caught: unknown) => caught);
    expect((error as HttpClientError).code).toBe('RESPONSE_TOO_LARGE');
  });

  test('finds a binary endpoint whatever the verb casing', async () => {
    // `expectBinary` stores the verb upper-cased; the lookup used the raw verb,
    // so a caller spelling it `post` missed its registration and the audio bytes
    // were handed to `JSON.parse`.
    global.fetch = mock(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'audio/ogg' },
    })) as unknown as typeof fetch;
    const bytes = await new TestClient().binary('post');
    expect(Buffer.from(bytes)).toEqual(Buffer.from([1, 2, 3]));
  });
});
