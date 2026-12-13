import { describe, test, expect } from 'bun:test';
import { readResponseTextBounded } from '../src/utils/httpBody';

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe('readResponseTextBounded', () => {
  test('reads a body within the limit', async () => {
    const response = new Response(streamOf('hello ', 'world'));
    expect(await readResponseTextBounded(response, 100)).toBe('hello world');
  });

  test('rejects a chunked body over the limit', async () => {
    const response = new Response(streamOf('a'.repeat(64), 'b'.repeat(64)));
    await expect(readResponseTextBounded(response, 100)).rejects.toThrow(/exceeds 100 bytes/);
  });

  test('rejects a declared content-length over the limit before reading', async () => {
    const response = new Response('x', { headers: { 'content-length': '1000' } });
    await expect(readResponseTextBounded(response, 10)).rejects.toThrow(/exceeds 10 bytes/);
  });

  test('cancels the body when the declared content-length is over the limit', async () => {
    // Rejecting on the declared length used to leave the body unread and
    // uncancelled, so fetch kept draining a response this module had refused.
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ignored'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, { headers: { 'content-length': '1000' } });
    await expect(readResponseTextBounded(response, 10)).rejects.toThrow(/exceeds 10 bytes/);
    expect(cancelled).toBe(true);
  });

  test('accepts a body exactly at the limit', async () => {
    const response = new Response('abcde');
    expect(await readResponseTextBounded(response, 5)).toBe('abcde');
  });

  test('handles an empty body', async () => {
    expect(await readResponseTextBounded(new Response(''), 10)).toBe('');
  });

  test('rejects a non-positive limit', async () => {
    await expect(readResponseTextBounded(new Response('x'), 0)).rejects.toThrow(/positive integer/);
  });
});

describe('readResponseTextBounded truncation', () => {
  test('returns the prefix instead of throwing when truncate is set', async () => {
    const response = new Response(streamOf('a'.repeat(64), 'b'.repeat(64)));
    const text = await readResponseTextBounded(response, 100, 'Page', { truncate: true });
    expect(text).toHaveLength(100);
    expect(text.startsWith('a')).toBe(true);
  });

  test('does not read the whole body when truncating', async () => {
    // The stream errors if pulled past the limit, proving the read stopped.
    let produced = 0;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 1;
        if (produced > 10) {
          controller.error(new Error('read too far'));
          return;
        }
        controller.enqueue(encoder.encode('x'.repeat(64)));
      },
    });
    const text = await readResponseTextBounded(new Response(stream), 100, 'Page', { truncate: true });
    expect(text).toHaveLength(100);
    expect(produced).toBeLessThanOrEqual(3);
  });

  test('bodyless fallback honours truncate against an over-cap declared length', async () => {
    // Pass 26, CB-2: the no-body pre-check used to throw unconditionally,
    // disagreeing with the streaming truncate gate above it.
    const truncated = new Response('0123456789ABCDEF', { headers: { 'content-length': '999999' } });
    Object.defineProperty(truncated, 'body', { value: null });
    expect(await readResponseTextBounded(truncated, 10, 'Page', { truncate: true })).toBe('0123456789');

    const refused = new Response('0123456789ABCDEF', { headers: { 'content-length': '999999' } });
    Object.defineProperty(refused, 'body', { value: null });
    await expect(readResponseTextBounded(refused, 10, 'Page')).rejects.toThrow(/exceeds 10 bytes/);
  });

  test('still throws when truncate is not set', async () => {
    const response = new Response(streamOf('a'.repeat(64), 'b'.repeat(64)));
    await expect(readResponseTextBounded(response, 100)).rejects.toThrow(/exceeds 100 bytes/);
  });
});
