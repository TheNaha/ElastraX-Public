import { randomUUID } from 'crypto';
import { logger } from '../utils/logger';
import { isPlainObject } from '../utils/typeGuards';
import { ToolDefinition } from '../tools/BaseTool';
import type {
  ChatCompletionChunkChoice,
  ChatCompletionMessage,
  StreamingToolCallDelta,
  TokenUsage,
  ToolCall,
} from '../types/ai';
import { getAIRequestConfig, type AIRequestConfig } from '../config/runtime';
import { resolveLLMProviders } from '../config/llm';
import { AIHttpError, AIProtocolError, AINoChoiceError } from './errors';
import { SSEDecoder, type SSEDecoderOptions } from './sse';
import { chatCompletionsUrl } from './endpoint';
import { MAX_TOOL_CALLS_PER_RESPONSE } from './streaming';
import { redactSecrets, safeErrorMessage } from '../utils/errorUtils';
import { clampTextEnd } from '../utils/textUtils';
import { timeoutSignal } from '../utils/withTimeout';
import { readResponseTextBounded, ResponseBodyTooLargeError } from '../utils/httpBody';
import {
  normalizeToolCall,
  normalizeTokenUsage,
  type AIStreamChunk,
  type ChatCompletionEnvelope,
  type FinishReason,
} from './types';

export interface AIContentPart {
  type: 'text' | 'image_url' | 'video_url' | 'audio_url';
  text?: string;
  image_url?: { url: string };
  video_url?: { url: string };
  audio_url?: { url: string };
}

export interface AIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | AIContentPart[];
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface AIClientConfig {
  baseUrl?: string;
  apiKey?: string;
  modelName?: string;
  maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  includeStreamUsage?: boolean;
  supportsParallelToolCalls?: boolean;
  sse?: SSEDecoderOptions;
}

const log = logger.child({ module: 'AIClient' });

function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    // The base URL is operator configuration, validated by `validateEnv`
    // (scheme, no credentials, plain http only on loopback). It is not
    // user-controlled, so the classic SSRF model does not apply — and rejecting
    // loopback/RFC1918 hosts here broke exactly the local model server the
    // documented configuration supports (`http://127.0.0.1:11434/v1`). The
    // metadata-address check below is a courtesy, not a security boundary: it is
    // trivially avoidable by name or by an alternate IP form.
    if ((parsed.hostname || '').toLowerCase() === '169.254.169.254') return false;
    return true;
  } catch {
    return false;
  }
}

function normalizeFinishReason(value: unknown, context: string): FinishReason | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new AIProtocolError('invalid_response', `${context} has an invalid finish reason.`);
  }
  return value;
}

function normalizeAssistantContent(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const text = value.map(part => {
      if (typeof part === 'string') return part;
      if (isPlainObject(part) && typeof part.text === 'string') return part.text;
      throw new AIProtocolError('invalid_response', 'Assistant content array contains an invalid part.');
    }).filter(Boolean).join('');
    return text || null;
  }
  throw new AIProtocolError('invalid_response', 'Assistant message content must be text or null.');
}

function normalizeMessage(value: unknown): ChatCompletionMessage {
  if (!isPlainObject(value) || value.role !== 'assistant') {
    throw new AIProtocolError('invalid_response', 'Chat completion response has no valid assistant message.');
  }
  if (value.tool_calls !== undefined && !Array.isArray(value.tool_calls)) {
    throw new AIProtocolError('invalid_response', 'Assistant tool_calls must be an array.');
  }
  let toolCalls: ToolCall[] | undefined;
  if (Array.isArray(value.tool_calls)) {
    if (value.tool_calls.length > MAX_TOOL_CALLS_PER_RESPONSE) {
      throw new AIProtocolError(
        'invalid_response',
        `Assistant response contained ${value.tool_calls.length} tool calls; the limit is ${MAX_TOOL_CALLS_PER_RESPONSE}.`,
      );
    }
    toolCalls = value.tool_calls.map((entry) => {
      const normalized = normalizeToolCall(entry);
      if (!normalized) {
        throw new AIProtocolError('invalid_response', 'Assistant response contains an invalid tool call.');
      }
      return normalized;
    });
  }

  const message: ChatCompletionMessage = {
    role: 'assistant',
    content: normalizeAssistantContent(value.content),
  };
  if (toolCalls) message.tool_calls = toolCalls;
  if (value.refusal === null || typeof value.refusal === 'string') message.refusal = value.refusal;
  if (typeof value.output_text === 'string') message.output_text = value.output_text;
  return message;
}

function usageOrThrow(value: unknown, context: string): TokenUsage | null {
  try {
    return normalizeTokenUsage(value);
  } catch (error: unknown) {
    throw new AIProtocolError('invalid_response', `${context} has invalid token usage.`, {
      cause: safeErrorMessage(error),
    });
  }
}

function parseJsonResponse(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new AIProtocolError('invalid_response', 'Chat completion response must be a JSON object.');
  }
  return value;
}

export class AIClient {
  private baseUrl: string;
  private apiKey: string;
  private modelName: string;
  private readonly maxTokensParam: 'max_tokens' | 'max_completion_tokens';
  private readonly includeStreamUsage: boolean;
  private readonly supportsParallelToolCalls?: boolean;
  private readonly sseOptions: SSEDecoderOptions;

  constructor(config?: AIClientConfig) {
    const providers = resolveLLMProviders();
    const provider = providers[0];
    this.baseUrl = config?.baseUrl ?? provider?.baseUrl ?? '';
    this.apiKey = config?.apiKey || provider?.apiKey || '';
    this.modelName = config?.modelName || provider?.modelName || 'meta-llama/Meta-Llama-3-8B-Instruct';
    this.maxTokensParam = config?.maxTokensParam === 'max_completion_tokens'
      ? 'max_completion_tokens'
      : 'max_tokens';
    this.includeStreamUsage = config?.includeStreamUsage ?? true;
    this.supportsParallelToolCalls = config?.supportsParallelToolCalls;
    this.sseOptions = { ...(config?.sse ?? {}) };

    if (!this.baseUrl || !isValidUrl(this.baseUrl)) {
      log.warn('AI_API_BASE_URL is not configured or is invalid. AI features will not work.');
    }
  }

  private resolveEndpoint(): string {
    if (!this.baseUrl) return '';
    return chatCompletionsUrl(this.baseUrl);
  }

  private buildPayload(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    stream: boolean = false,
  ): Record<string, unknown> {
    // `maxTokens` always arrives resolved from `prepareRequest` (the single
    // `getAIRequestConfig` call for this request, pass 25 CB-7). The
    // `?? 2048` mirrors that resolver's own default and is unreachable in
    // practice; it keeps this helper total if ever called directly.
    const payload: Record<string, unknown> = {
      model: this.modelName,
      messages,
      temperature,
      [this.maxTokensParam]: maxTokens ?? 2048,
    };
    if (tools && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = 'auto';
      if (this.supportsParallelToolCalls !== undefined) {
        payload.parallel_tool_calls = this.supportsParallelToolCalls;
      }
    }
    if (stream) {
      payload.stream = true;
      if (this.includeStreamUsage) payload.stream_options = { include_usage: true };
    }
    return payload;
  }

  private prepareRequest(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    stream: boolean = false,
  ): { endpoint: string; payload: Record<string, unknown>; requestId: string; config: AIRequestConfig } {
    // Resolve the request config exactly once per request: timeout, byte
    // cap and token default must agree with each other, and re-parsing
    // strict integers 3–4× per call was pure waste (pass 25, CB-7).
    const config = getAIRequestConfig(process.env, stream);
    const resolvedMaxTokens = maxTokens ?? config.maxTokens;
    if (!this.baseUrl || !isValidUrl(this.baseUrl)) {
      throw new Error('AI_API_BASE_URL is not configured properly or is invalid.');
    }
    if (!this.apiKey) {
      throw new Error('AI_API_KEY is missing or empty. A valid API key is required.');
    }
    return {
      endpoint: this.resolveEndpoint(),
      payload: this.buildPayload(messages, tools, temperature, resolvedMaxTokens, stream),
      requestId: randomUUID(),
      config,
    };
  }

  private headers(requestId: string): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
      'X-Request-ID': requestId,
    };
  }

  /**
   * POST a JSON payload to the AI endpoint and handle a non-ok response.
   *
   * Shared by `chatCompletionEnvelope` and `chatCompletionStream` so the fetch
   * shape and `!response.ok` error handling live in one place. Returns the raw
   * `Response` (caller reads the body). Logs elapsed time only when `startTime`
   * is provided (envelope path); the streaming path omits it.
   */
  private async fetchWithErrorHandling(
    endpoint: string,
    payload: unknown,
    requestId: string,
    opts: {
      timeoutMs: number;
      errorLabel: string;
      startTime?: number;
      warn429?: string;
      warn5xx?: string;
      /** Caller abort (e.g. turn shutdown): combined with the timeout below. */
      signal?: AbortSignal;
    },
  ): Promise<Response> {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: this.headers(requestId),
      body: JSON.stringify(payload),
      // The signal stays live during body reads: the absolute timeout bounds
      // both the header wait and a stalled/trickling body (reader.read()
      // rejects when it fires), so slow-drip bodies cannot hold the turn
      // past `opts.timeoutMs`. A caller abort (turn shutdown) combines the
      // same way, so an in-flight call dies with the turn instead of running
      // to its timeout against a closing DB.
      signal: opts.signal
        ? AbortSignal.any([timeoutSignal(opts.timeoutMs), opts.signal])
        : timeoutSignal(opts.timeoutMs),
    });

    if (!response.ok) {
      // Bounded like the success path: a gateway or proxy that streams a huge
      // error page must not be buffered whole. An oversized body is reported as
      // such rather than as "<unreadable>", so the log says why it is missing.
      const rawErrText = await readResponseTextBounded(response, 64 * 1024, 'LLM error body')
        .catch((error: unknown) => (error instanceof ResponseBodyTooLargeError ? '<error body exceeds 64 KiB>' : '<unreadable>'));
      // Gateway error bodies echo request fragments and keys ("Incorrect API
      // key provided: sk-…"); redact before logging, then clamp.
      const scrubbed = redactSecrets(rawErrText);
      const errText = scrubbed.length > 500 ? `${clampTextEnd(scrubbed, 500)}…(truncated)` : scrubbed;
      const elapsed = opts.startTime === undefined ? undefined : Date.now() - opts.startTime;
      log.error({ status: response.status, errText, elapsed }, opts.errorLabel);
      // Avoid leaking the raw error body (may contain API keys or internal details)
      const status = response.status;
      const retryAfter = response.headers.get('retry-after');
      if (status === 429) {
        // Rate limited — the ModelRouter circuit breaker handles backoff
        // and provider failover. Do NOT block the event loop with a sleep here;
        // doing so stalls all concurrent message processing.
        log.warn({ status, retryAfter }, opts.warn429 ?? 'LLM API rate limited; deferring to circuit breaker');
      } else if (opts.warn5xx && status >= 500 && status < 600) {
        log.warn({ status }, opts.warn5xx);
      }
      // Typed, so the router can tell a request-shaped 4xx from a provider
      // outage instead of opening a circuit for both (see AIHttpError).
      throw new AIHttpError(status, `LLM API returned ${status}: request failed`);
    }
    return response;
  }

  async chatCompletionEnvelope(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    signal?: AbortSignal,
  ): Promise<ChatCompletionEnvelope> {
    const { endpoint, payload, requestId, config } = this.prepareRequest(
      messages,
      tools,
      temperature,
      maxTokens,
      false,
    );
    const startTime = Date.now();

    log.debug(
      { endpoint, model: this.modelName, messageCount: messages.length, hasTools: !!(tools && tools.length) },
      'Sending chat completion request',
    );
    const response = await this.fetchWithErrorHandling(endpoint, payload, requestId, {
      timeoutMs: config.timeoutMs,
      errorLabel: 'Error response from LLM',
      startTime,
      warn429: 'LLM API rate limited; deferring to circuit breaker',
      warn5xx: 'LLM API server error, may retry',
      signal,
    });
    const elapsed = Date.now() - startTime;

    let raw: unknown;
    // Read through a bounded reader rather than `response.json()`, which buffers
    // the whole payload. The Content-Length check that used to live here only
    // bounded a chunked response when the header was present; a gateway that
    // streams without it defeated `AI_MAX_RESPONSE_BYTES`. The reader enforces
    // the cap as bytes arrive and keeps the `response_too_large` diagnostic.
    let bodyText: string;
    try {
      bodyText = await readResponseTextBounded(response, config.maxResponseBytes, 'LLM response');
    } catch (error: unknown) {
      if (error instanceof ResponseBodyTooLargeError) {
        throw new AIProtocolError('response_too_large', 'LLM response exceeded the maximum allowed size.');
      }
      // A caller abort is not a provider protocol failure: wrapping it as
      // `invalid_response` made the router count it as a provider fault and
      // fail over to the next provider, issuing a second request for a turn
      // that is being torn down. Rethrow the abort reason untouched.
      if (signal?.aborted) throw signal.reason ?? error;
      throw new AIProtocolError('invalid_response', 'Chat completion response body could not be read.', {
        cause: safeErrorMessage(error),
      });
    }
    try {
      raw = JSON.parse(bodyText);
    } catch (error: unknown) {
      throw new AIProtocolError('invalid_response', 'Chat completion response was not valid JSON.', {
        cause: safeErrorMessage(error),
      });
    }

    const data = parseJsonResponse(raw);
    if (!Array.isArray(data.choices) || data.choices.length === 0) {
      const responseId = typeof data.id === 'string' ? data.id : undefined;
      throw new AINoChoiceError('Chat completion response contained no choices.', responseId);
    }
    const first = data.choices[0];
    if (!isPlainObject(first) || !isPlainObject(first.message)) {
      throw new AIProtocolError('invalid_response', 'Chat completion response choice has no message.');
    }

    const responseId = data.id;
    if (responseId !== undefined && typeof responseId !== 'string') {
      throw new AIProtocolError('invalid_response', 'Chat completion response id must be a string.');
    }
    // Some gateways answer `"model": null`. That used to fail the whole reply
    // (invalid_response) even though the content was fine; `created` right below
    // already tolerates null.
    const model = typeof data.model === 'string' && data.model.length > 0 ? data.model : this.modelName;
    if (typeof model !== 'string' || model.length === 0) {
      throw new AIProtocolError('invalid_response', 'Chat completion response model must be a non-empty string.');
    }
    const created = data.created === undefined || data.created === null ? null : data.created;
    if (created !== null && (typeof created !== 'number' || !Number.isFinite(created))) {
      throw new AIProtocolError('invalid_response', 'Chat completion response created must be a finite number.');
    }

    const envelope: ChatCompletionEnvelope = {
      message: normalizeMessage(first.message),
      usage: usageOrThrow(data.usage, 'Chat completion response'),
      finishReason: normalizeFinishReason(first.finish_reason, 'Chat completion choice'),
      model,
      requestId: response.headers.get('x-request-id')
        ?? response.headers.get('request-id')
        ?? responseId
        ?? requestId,
      created,
    };
    log.debug(
      { elapsed, tokenUsage: envelope.usage, model: envelope.model, requestId: envelope.requestId },
      'Chat completion response received',
    );
    return envelope;
  }

  async chatCompletion(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    signal?: AbortSignal,
  ): Promise<ChatCompletionMessage> {
    const envelope = await this.chatCompletionEnvelope(messages, tools, temperature, maxTokens, signal);
    return envelope.message;
  }

  private normalizeStreamChunk(
    value: unknown,
    previous: AIStreamChunk | undefined,
    requestId: string,
  ): AIStreamChunk {
    if (!isPlainObject(value)) {
      throw new AIProtocolError('invalid_chunk', 'SSE data must be an object.');
    }
    // OpenAI-compatible gateways (OpenRouter, LiteLLM, several vLLM frontends)
    // report an upstream failure as `data: {"error":{…}}` while keeping HTTP 200.
    // Without this the frame normalized into a chunk with no choices, the stream
    // then ended without a finish reason, and the operator got `incomplete_stream`
    // instead of the provider's own explanation.
    if (value.error !== undefined && value.error !== null) {
      const described = isPlainObject(value.error)
        ? (typeof value.error.message === 'string' ? value.error.message : JSON.stringify(value.error))
        : String(value.error);
      throw new AIProtocolError('invalid_chunk', `Provider reported an error mid-stream: ${clampTextEnd(described, 200)}`);
    }
    // OpenAI-compatible gateways end a stream with a usage-only chunk
    // (`{"usage":{...}}`, no `choices`) when usage reporting is requested. It is
    // not malformed and it arrives *after* the text has been yielded, so
    // rejecting it replaced a complete answer with "internal error".
    // `choices: null` is the same usage-only frame shape as an absent key.
    const rawChoices = value.choices ?? undefined;
    if (rawChoices !== undefined && !Array.isArray(rawChoices)) {
      throw new AIProtocolError('invalid_chunk', 'SSE data must contain a choices array.');
    }

    const choices: ChatCompletionChunkChoice[] = (rawChoices ?? []).map((entry): ChatCompletionChunkChoice => {
      if (!isPlainObject(entry)) {
        throw new AIProtocolError('invalid_chunk', 'SSE choice must be an object.');
      }
      const choiceIndex = entry.index;
      if (typeof choiceIndex !== 'number' || !Number.isInteger(choiceIndex)) {
        throw new AIProtocolError('invalid_chunk', 'SSE choice index must be an integer.');
      }
      // The terminal chunk of several OpenAI-compatible servers omits `delta`
      // (or sends `null`) while carrying `finish_reason`. Rejecting it threw
      // *after* the text had been yielded, so a finished answer was delivered as
      // truncated text plus an error. A delta that is present but not an object
      // is still a protocol error.
      const entryDelta = entry.delta === undefined || entry.delta === null ? {} : entry.delta;
      if (!isPlainObject(entryDelta)) {
        throw new AIProtocolError('invalid_chunk', 'SSE choice is missing its delta object.');
      }
      const delta: ChatCompletionChunkChoice['delta'] = {};
      if (entryDelta.role !== undefined) {
        if (entryDelta.role !== 'assistant') {
          throw new AIProtocolError('invalid_chunk', 'SSE delta role must be assistant.');
        }
        delta.role = 'assistant';
      }
      if (entryDelta.content !== undefined && entryDelta.content !== null) {
        if (typeof entryDelta.content !== 'string') {
          throw new AIProtocolError('invalid_chunk', 'SSE delta content must be a string or null.');
        }
        delta.content = entryDelta.content;
      } else if (entryDelta.content === null) {
        delta.content = null;
      }
      if (entryDelta.tool_calls !== undefined) {
        if (!Array.isArray(entryDelta.tool_calls)) {
          throw new AIProtocolError('invalid_chunk', 'SSE tool_calls must be an array.');
        }
        delta.tool_calls = entryDelta.tool_calls.map((fragment): StreamingToolCallDelta => {
          if (!isPlainObject(fragment)) {
            throw new AIProtocolError('invalid_chunk', 'SSE tool-call fragment must be an object.');
          }
          const fragmentIndex = fragment.index;
          if (typeof fragmentIndex !== 'number' || !Number.isInteger(fragmentIndex) || fragmentIndex < 0) {
            throw new AIProtocolError('invalid_chunk', 'SSE tool-call fragment has an invalid index.');
          }
          const normalized: StreamingToolCallDelta = { index: fragmentIndex };
          if (fragment.id !== undefined) {
            if (typeof fragment.id !== 'string') {
              throw new AIProtocolError('invalid_chunk', 'SSE tool-call id must be a string.');
            }
            normalized.id = fragment.id;
          }
          if (fragment.type !== undefined) {
            if (fragment.type !== 'function') {
              throw new AIProtocolError('invalid_chunk', 'SSE tool-call type must be function.');
            }
            normalized.type = 'function';
          }
          if (fragment.function !== undefined) {
            if (!isPlainObject(fragment.function)) {
              throw new AIProtocolError('invalid_chunk', 'SSE tool-call function must be an object.');
            }
            const fn: NonNullable<StreamingToolCallDelta['function']> = {};
            if (fragment.function.name !== undefined) {
              if (typeof fragment.function.name !== 'string') {
                throw new AIProtocolError('invalid_chunk', 'SSE tool-call name must be a string.');
              }
              fn.name = fragment.function.name;
            }
            if (fragment.function.arguments !== undefined) {
              if (typeof fragment.function.arguments !== 'string') {
                throw new AIProtocolError('invalid_chunk', 'SSE tool-call arguments must be a string.');
              }
              fn.arguments = fragment.function.arguments;
            }
            normalized.function = fn;
          }
          return normalized;
        });
      }

      return {
        index: choiceIndex,
        delta,
        finish_reason: normalizeFinishReason(entry.finish_reason, 'SSE choice'),
      };
    });

    const id = value.id ?? previous?.id ?? requestId;
    const model = value.model ?? previous?.model ?? this.modelName;
    const created = value.created ?? previous?.created ?? 0;
    if (typeof id !== 'string' || typeof model !== 'string') {
      throw new AIProtocolError('invalid_chunk', 'SSE chunk id and model must be strings.');
    }
    if (typeof created !== 'number' || !Number.isFinite(created)) {
      throw new AIProtocolError('invalid_chunk', 'SSE chunk created must be a finite number.');
    }

    // Usage arrives in the *final* chunk, after every text delta has already
    // been yielded. Treating an out-of-spec usage object (a gateway that sends
    // `"prompt_tokens": "12"`) as fatal therefore replaced a complete answer
    // with "an internal error occurred". Usage is advisory here: drop it and
    // keep the answer. The non-streaming envelope keeps the strict check,
    // because there nothing has been shown to the user yet.
    let usage: AIStreamChunk['usage'] = null;
    try {
      usage = usageOrThrow(value.usage, 'SSE chunk');
    } catch (error: unknown) {
      log.warn({ err: safeErrorMessage(error) }, 'Ignoring malformed token usage in a stream chunk');
    }

    return {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices,
      usage,
    };
  }

  async *chatCompletionStream(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    signal?: AbortSignal,
  ): AsyncGenerator<AIStreamChunk> {
    const { endpoint, payload, requestId, config } = this.prepareRequest(
      messages,
      tools,
      temperature,
      maxTokens,
      true,
    );
    const response = await this.fetchWithErrorHandling(endpoint, payload, requestId, {
      timeoutMs: config.timeoutMs,
      errorLabel: 'Streaming LLM request failed',
      warn429: 'Streaming LLM API rate limited; deferring to circuit breaker',
      signal,
    });

    if (!response.body) {
      throw new Error('Response body is null — streaming not supported by this endpoint.');
    }

    const reader = response.body.getReader();
    const textDecoder = new TextDecoder();
    const sseDecoder = new SSEDecoder(this.sseOptions);
    // `AI_MAX_RESPONSE_BYTES` was only enforced on the envelope path; a stream
    // had just the per-event SSE cap (1 MiB), so a runaway provider could keep
    // the turn alive and the accumulator growing indefinitely. Count the raw
    // bytes, which also bounds the decoded text they turn into.
    const maxStreamBytes = config.maxResponseBytes;
    let receivedBytes = 0;
    let previous: AIStreamChunk | undefined;
    let sawChunk = false;
    let sawFinish = false;
    let sawDone = false;

    // A generator, not an array builder: when a later event failed validation
    // the array was discarded and the chunks before it were never yielded even
    // though they were valid and already received — a block of the answer
    // vanished from the middle of the text.
    const normalizeChunk = (value: unknown, before: AIStreamChunk | undefined): AIStreamChunk =>
      this.normalizeStreamChunk(value, before, requestId);
    const decodeEvents = function* (events: ReturnType<SSEDecoder['push']>): Generator<AIStreamChunk> {
      for (const event of events) {
        if (event.data.trim() === '[DONE]') {
          sawDone = true;
          break;
        }
        if (!event.data.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch (error: unknown) {
          throw new AIProtocolError('invalid_sse', 'SSE event data was not valid JSON.', {
            cause: safeErrorMessage(error),
          });
        }
        const chunk = normalizeChunk(parsed, previous);
        previous = chunk;
        sawChunk = true;
        if (chunk.choices.some(choice => choice.finish_reason !== null)) sawFinish = true;
        yield chunk;
      }
    };

    try {
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) {
          const decoded = textDecoder.decode();
          if (decoded) {
            for (const chunk of decodeEvents(sseDecoder.push(decoded))) yield chunk;
          }
          for (const chunk of decodeEvents(sseDecoder.finish())) yield chunk;
          break;
        }
        receivedBytes += value.byteLength;
        if (receivedBytes > maxStreamBytes) {
          throw new AIProtocolError(
            'response_too_large',
            `LLM stream exceeded the ${maxStreamBytes}-byte response limit.`,
          );
        }
        const decoded = textDecoder.decode(value, { stream: true });
        if (decoded) {
          for (const chunk of decodeEvents(sseDecoder.push(decoded))) yield chunk;
        }
      }

      if (!sawChunk) {
        throw new AIProtocolError('empty_stream', 'LLM stream completed without any response chunks.');
      }
      if (!sawDone && !sawFinish) {
        throw new AIProtocolError('incomplete_stream', 'LLM stream ended without a finish reason or [DONE].');
      }
    } finally {
      // Always cancel, not only after [DONE]. When the consumer stops early (the
      // turn throws, or an abort propagates) the response body was left unread
      // and only the lock was released, which can hold a keep-alive connection
      // open until GC. Cancelling an already-closed stream is a no-op.
      try {
        await reader.cancel();
      } catch (error: unknown) {
        log.trace({ err: error }, 'SSE stream cancellation failed');
      }
      reader.releaseLock();
    }
  }
}

export { StreamingToolCallAccumulator } from './streaming';
export type { AIStreamChunk, ChatCompletionEnvelope, FinishReason } from './types';
