import { describe, expect, test } from 'bun:test';
import { searchSearXng } from '../src/tools/searchUtils';
import { withFetchMock } from './helpers/fetch';

function cancellableResponse(status: number, cancelled: { value: boolean }): Response {
  const body = new ReadableStream<Uint8Array>({
    start() {},
    cancel() {
      cancelled.value = true;
    },
  });
  return new Response(body, { status });
}

describe('searchSearXng', () => {
  test('cancels the bodies of failed responses before reporting the failure', async () => {
    const cancelled = { value: false };
    await withFetchMock(
      async () => cancellableResponse(503, cancelled),
      async () => {
        await expect(searchSearXng('anything', 'https://searx.example.com')).rejects.toThrow(
          'no successful response',
        );
      },
    );
    expect(cancelled.value).toBe(true);
  });

  test('parses, merges and de-duplicates successful result pages', async () => {
    let call = 0;
    await withFetchMock(
      async () => {
        call += 1;
        const results = call === 1
          ? [{ url: 'https://a.example/1', title: 'A' }]
          : [
              { url: 'https://a.example/1', title: 'A duplicate' },
              { url: 'https://b.example/2', title: 'B' },
            ];
        return new Response(JSON.stringify({ results }), { status: 200 });
      },
      async () => {
        const results = await searchSearXng('anything', 'https://searx.example.com', {
          trustedSites: ['a.example'],
          generalQuerySuffix: 'general',
        });
        expect(results.map(result => result.url)).toEqual([
          'https://a.example/1',
          'https://b.example/2',
        ]);
      },
    );
  });
});
