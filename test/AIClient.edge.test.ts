import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test';
import { AIClient } from '../src/ai/client';
import { AIHttpError, AIProtocolError } from '../src/ai/errors';

type ClientInternals = {
  baseUrl: string;
  apiKey: string;
  modelName: string;
};

function getClientInternals(client: AIClient): ClientInternals {
  return client as unknown as ClientInternals;
}

function assignFetch(
  handler: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
): void {
  global.fetch = mock(handler) as unknown as typeof global.fetch;
}

describe('AIClient – edge cases', () => {
  const originalFetch = global.fetch;
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.AI_API_BASE_URL;
    delete process.env.AI_API_KEY;
    delete process.env.AI_MODEL_NAME;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = originalEnv;
  });

  test('should use default model name when none is provided', () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1' });
    expect(getClientInternals(client).modelName).toContain('Llama');
  });

  test('should use "" as default apiKey when none provided', () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1' });
    expect(getClientInternals(client).apiKey).toBe('');
  });

  test('chatCompletion should not add tools to payload when tools array is empty', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    let capturedBody!: Record<string, unknown>;
    assignFetch(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { total_tokens: 5 },
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hello' }], []);
    expect(capturedBody.tools).toBeUndefined();
    expect(capturedBody.tool_choice).toBeUndefined();
  });

  test('chatCompletion should include tools in payload when tools are provided', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    const fakeTool = {
      type: 'function' as const,
      function: {
        name: 'noop',
        description: 'Does nothing',
        parameters: { type: 'object' as const, properties: {}, required: [] },
      },
    };

    let capturedBody!: Record<string, unknown>;
    assignFetch(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '' } }],
        usage: { total_tokens: 3 },
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hi' }], [fakeTool]);
    expect(capturedBody.tools).toHaveLength(1);
    expect(capturedBody.tool_choice).toBe('auto');
  });

  test('chatCompletion should not duplicate /chat/completions suffix when already in baseUrl', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1/chat/completions', apiKey: 'test' });

    let capturedUrl = '';
    assignFetch(async (url) => {
      capturedUrl = url as string;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { total_tokens: 1 },
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hi' }]);
    expect(capturedUrl).toBe('https://api.example.com/v1/chat/completions');
  });

  test('chatCompletion should strip trailing slash before appending path', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1/', apiKey: 'test' });

    let capturedUrl = '';
    assignFetch(async (url) => {
      capturedUrl = url as string;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { total_tokens: 1 },
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hi' }]);
    expect(capturedUrl).toBe('https://api.example.com/v1/chat/completions');
  });

  test('a base URL ending in /chat/completions/ is not doubled', async () => {
    // The client used to test for the suffix before stripping the trailing
    // slash, so this URL produced …/chat/completions/chat/completions — a 404
    // that is not a provider fault, so no circuit ever opened.
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1/chat/completions/', apiKey: 'test' });

    let capturedUrl = '';
    assignFetch(async (url) => {
      capturedUrl = url as string;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { total_tokens: 1 },
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hi' }]);
    expect(capturedUrl).toBe('https://api.example.com/v1/chat/completions');
  });

  test('chatCompletion should throw when response is not ok', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => {
      return new Response('Unauthorized', { status: 401 });
    });

    await expect(client.chatCompletion([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'LLM API returned 401'
    );
  });

  test('chatCompletion throws a typed no-choice protocol error', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(JSON.stringify({ id: 'empty', choices: [], usage: {} }), { status: 200 }));

    const error = await client.chatCompletion([{ role: 'user', content: 'hi' }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('no_choices');
    expect((error as Error).name).toBe('AINoChoiceError');
  });

  test('chatCompletion should send Authorization header with Bearer token', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'my-secret' });

    let capturedHeaders: HeadersInit | undefined;
    assignFetch(async (_url, init) => {
      capturedHeaders = init?.headers;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: {},
      }), { status: 200 });
    });

    await client.chatCompletion([{ role: 'user', content: 'hi' }]);
    expect((capturedHeaders as Record<string, string>)['Authorization']).toBe('Bearer my-secret');
  });

  test('chatCompletion should throw when apiKey is missing', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: '' });
    await expect(client.chatCompletion([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      'AI_API_KEY is missing or empty. A valid API key is required.',
    );
  });

  test('chatCompletionStream should parse data chunks and stop on DONE', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hel"},"finish_reason":null}]}\n\n' +
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":null}]}\n\n' +
      'data: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const chunks = [];
    for await (const chunk of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(2);
    expect(chunks[0].choices[0]?.delta?.content).toBe('hel');
    expect(chunks[1].choices[0]?.delta?.content).toBe('lo');
  });

  /**
   * Gateways that report usage on the stream path end with a chunk that has no
   * `choices` at all. It arrives after the text, and rejecting it replaced a
   * complete answer with "internal error" (protocol errors are not retried by
   * `ModelRouter`).
   */
  test('chatCompletionStream accepts a trailing usage-only chunk', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\n' +
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n' +
      'data: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const chunks = [];
    for await (const chunk of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(2);
    expect(chunks[0].choices[0]?.delta?.content).toBe('hello');
    expect(chunks[1].choices).toHaveLength(0);
    expect(chunks[1].usage?.total_tokens).toBe(4);
  });

  test('chatCompletionEnvelope bounds a chunked response that has no Content-Length', async () => {
    process.env.AI_MAX_RESPONSE_BYTES = '64';
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });
    const encoder = new TextEncoder();

    assignFetch(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('x'.repeat(256)));
          controller.close();
        },
      }),
      { status: 200 },
    ));

    const error = await client.chatCompletion([{ role: 'user', content: 'hi' }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AIProtocolError);
    // Buffering `response.json()` here ignored AI_MAX_RESPONSE_BYTES for a
    // chunked body; the bounded reader must enforce it.
    expect((error as AIProtocolError).code).toBe('response_too_large');
  });

  test('chatCompletionStream throws a typed protocol error for malformed SSE data', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      ': keepalive\n\n' +
      'data: not-json\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const error = await client.chatCompletionStream([{ role: 'user', content: 'hi' }])
      .next()
      .catch((caught: unknown) => caught);
    expect((error as { code?: string }).code).toBe('invalid_sse');
    expect((error as Error).name).toBe('AIProtocolError');
  });

  /**
   * The decoder used to build an array and return it only after every event in
   * the batch had been validated, so one malformed frame dropped the valid text
   * the provider had already sent ahead of it.
   */
  test('chatCompletionStream yields the chunks decoded before a malformed event', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"kept"},"finish_reason":null}]}\n\n' +
      'data: not-json\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const seen: string[] = [];
    const error = await (async () => {
      try {
        for await (const chunk of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
          seen.push(chunk.choices[0]?.delta?.content ?? '');
        }
        return null;
      } catch (caught: unknown) {
        return caught;
      }
    })();

    expect(seen).toEqual(['kept']);
    expect((error as { code?: string }).code).toBe('invalid_sse');
  });

  test('chatCompletionStream bounds the total stream size with AI_MAX_RESPONSE_BYTES', async () => {
    process.env.AI_MAX_RESPONSE_BYTES = '64';
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });
    const encoder = new TextEncoder();
    const frame = 'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n';

    assignFetch(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < 10; index++) controller.enqueue(encoder.encode(frame));
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const error = await (async () => {
      try {
        for await (const streamed of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
          expect(streamed.model).toBe('m');
        }
        return null;
      } catch (caught: unknown) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(AIProtocolError);
    expect((error as AIProtocolError).code).toBe('response_too_large');
  });

  test('chatCompletionStream surfaces an in-stream provider error frame', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"par"},"finish_reason":null}]}\n\n' +
      'data: {"error":{"message":"quota exhausted","code":402}}\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const seen: string[] = [];
    const error = await (async () => {
      try {
        for await (const chunk of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
          seen.push(chunk.choices[0]?.delta?.content ?? '');
        }
        return null;
      } catch (caught: unknown) {
        return caught;
      }
    })();

    expect(seen).toEqual(['par']);
    expect((error as Error).message).toContain('quota exhausted');
  });

  /**
   * Several OpenAI-compatible servers end the stream with a `finish_reason`
   * chunk that carries no `delta` (or `"delta": null`). Rejecting it threw after
   * the text had been yielded, so a complete answer arrived as truncated text
   * plus an error.
   */
  test('chatCompletionStream accepts a terminal chunk without a delta', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });

    assignFetch(async () => new Response(
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}\n\n' +
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"finish_reason":"stop"}]}\n\n' +
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":null,"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const chunks = [];
    for await (const chunk of client.chatCompletionStream([{ role: 'user', content: 'hi' }])) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.choices[0]?.delta?.content).toBe('done');
    expect(chunks[1]?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks[2]?.choices[0]?.finish_reason).toBe('stop');
  });

  test('chatCompletion rejects a non-2xx response with a typed HTTP error', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });
    assignFetch(async () => new Response('bad request', { status: 400, headers: { 'retry-after': '7' } }));

    const error = await client.chatCompletion([{ role: 'user', content: 'hi' }]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AIHttpError);
    expect((error as AIHttpError).status).toBe(400);
    expect((error as AIHttpError).retryable).toBe(false);
    expect((error as AIHttpError).providerFault).toBe(false);
  });

  test('chatCompletionStream throws a typed HTTP error on non-OK responses', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });
    assignFetch(async () => new Response('bad gateway', { status: 502 }));

    const iterator = client.chatCompletionStream([{ role: 'user', content: 'hi' }]);
    const error = await iterator.next().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AIHttpError);
    expect((error as AIHttpError).status).toBe(502);
    expect((error as AIHttpError).retryable).toBe(true);
    expect((error as AIHttpError).providerFault).toBe(true);
  });

  test('chatCompletionStream throws when response body is null', async () => {
    const client = new AIClient({ baseUrl: 'https://api.example.com/v1', apiKey: 'test' });
    assignFetch(async () => new Response(null, { status: 200 }));

    const iterator = client.chatCompletionStream([{ role: 'user', content: 'hi' }]);
    await expect(iterator.next()).rejects.toThrow('Response body is null');
  });
});
