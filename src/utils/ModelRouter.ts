import { logger } from './logger';
import { AIClient } from '../ai/client';
import type { AIChatMessage, AIContentPart } from '../ai/client';
import { AIHttpError, AIProtocolError, AllProvidersOpenError, NoCandidateProvidersError } from '../ai/errors';
import type { AIStreamChunk, ChatCompletionEnvelope } from '../ai/types';
import type { ToolDefinition } from '../tools/BaseTool';
import type { ChatCompletionMessage, ModelTier } from '../types/ai';
import { healthMetrics } from './HealthMetrics';
import { recordRoomTokenUsage } from '../db/tokenUsage';
import { toError } from './errorUtils';
import { stripPartialThinkTags } from './textUtils';
import { getAIRequestConfig, getProviderCooldownMs, readBooleanEnv } from '../config/runtime';
import { resolveLLMProviders } from '../config/llm';
import { chatCompletionsUrl } from '../ai/endpoint';

export interface ProviderConfig {
  key: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  modelName: string;
  tier: ModelTier;
  supportsImage: boolean;
  supportsVideo: boolean;
  supportsAudio: boolean;
  supportsTools: boolean;
  includeStreamUsage: boolean;
  maxTokensParam: 'max_tokens' | 'max_completion_tokens';
  maxOutputTokens: number | null;
  supportsParallelToolCalls?: boolean;
}

interface ResolvedProvider extends ProviderConfig {
  client: AIClient;
}

export type ProviderCircuitState = 'closed' | 'open' | 'half-open';

export interface ProviderCircuitSnapshot {
  key: string;
  state: ProviderCircuitState;
  failures: number;
  openUntil: number;
  probeInFlight: boolean;
}

export interface ModelRouterOptions {
  now?: () => number;
  random?: () => number;
}

/**
 * Per-call routing constraints for the non-streaming completion path.
 *
 * `providerFilter` is a hard requirement: only providers it accepts are
 * attempted (circuit state still applies within that subset). Callers whose
 * payload only works when a capability survives sanitization — `/look`'s
 * image part — must use it; without it, failover may land on a provider that
 * strips the part to placeholder text and reports that as success.
 *
 * `signal` is the caller's abort (turn shutdown, tool timeout). When it fires
 * the in-flight request dies and the abort is rethrown immediately: it is
 * never charged to a provider's circuit and never triggers failover, because
 * the caller is tearing the turn down, not asking another provider to retry.
 */
export interface ChatCompletionOptions {
  providerFilter?: (provider: ProviderConfig) => boolean;
  signal?: AbortSignal;
}

interface CircuitEntry {
  state: ProviderCircuitState;
  failures: number;
  openUntil: number;
  probeInFlight: boolean;
}

export interface ProviderMessageCapabilities {
  supportsImage?: boolean;
  supportsVideo: boolean;
  supportsAudio: boolean;
}

export interface AdaptedChatRequest {
  messages: AIChatMessage[];
  tools?: ToolDefinition[];
}


function envBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`${name} must be true or false`);
}

function optionalEnvBoolean(name: string): boolean | undefined {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return undefined;
}

function envPositiveInteger(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function loadProviders(): ResolvedProvider[] {
  const targets = resolveLLMProviders();
  const usedKeys = new Set<string>();

  return targets.map(target => {
    const upper = target.name.toUpperCase();
    const generic = target.name === 'default' ? '' : `_${upper}`;
    const readCapability = (name: string, fallback: boolean): boolean => (
      envBoolean(`AI${generic}_${name}`, envBoolean(`AI_${name}`, fallback))
    );
    let key = target.key;
    if (usedKeys.has(key)) {
      let suffix = 2;
      while (usedKeys.has(`${key}#${suffix}`)) suffix++;
      key = `${key}#${suffix}`;
    }
    usedKeys.add(key);

    const tokenParamRaw = (
      process.env[`AI${generic}_MAX_TOKENS_PARAM`]?.trim()
      ?? process.env.AI_MAX_TOKENS_PARAM?.trim()
    );
    const parallelTools = (
      optionalEnvBoolean(`AI${generic}_SUPPORTS_PARALLEL_TOOLS`)
      ?? optionalEnvBoolean('AI_SUPPORTS_PARALLEL_TOOLS')
    );
    const config: ProviderConfig = {
      key,
      name: target.name,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey || 'dummy',
      modelName: target.modelName,
      tier: target.tier,
      // Capability defaults are split on purpose (pass 27, IG-8): image,
      // tools and stream-usage default true (near-universal in hosted
      // APIs — a false default would silently disable `look`/tool calls
      // for misconfigured providers), while video/audio come from the
      // fail-closed `LLMTarget` defaults (see `config/llm.ts`).
      supportsImage: readCapability('SUPPORTS_IMAGE', true),
      supportsVideo: target.supportsVideo,
      supportsAudio: target.supportsAudio,
      supportsTools: readCapability('SUPPORTS_TOOLS', true),
      includeStreamUsage: readCapability('STREAM_USAGE', true),
      maxTokensParam: tokenParamRaw === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
      maxOutputTokens: (
        envPositiveInteger(`AI${generic}_MAX_OUTPUT_TOKENS`)
        ?? envPositiveInteger('AI_MAX_OUTPUT_TOKENS')
      ),
      ...(parallelTools === undefined ? {} : { supportsParallelToolCalls: parallelTools }),
    };
    return {
      ...config,
      client: new AIClient({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        modelName: config.modelName,
        maxTokensParam: config.maxTokensParam,
        includeStreamUsage: config.includeStreamUsage,
        supportsParallelToolCalls: config.supportsParallelToolCalls,
      }),
    };
  });
}

export function sanitizeMessagesForProvider(
  messages: AIChatMessage[],
  provider: ProviderMessageCapabilities,
): AIChatMessage[] {
  if (
    provider.supportsImage !== false
    && provider.supportsVideo
    && provider.supportsAudio
  ) {
    return messages;
  }

  return messages.map(message => {
    if (!Array.isArray(message.content)) return message;
    const sanitized: AIContentPart[] = [];
    for (const part of message.content) {
      if (part?.type === 'image_url' && provider.supportsImage === false) {
        sanitized.push({ type: 'text', text: '[Image attached — not supported by this provider]' });
      } else if (part?.type === 'video_url' && !provider.supportsVideo) {
        sanitized.push({ type: 'text', text: '[Video attached — not supported by this provider]' });
      } else if (part?.type === 'audio_url' && !provider.supportsAudio) {
        sanitized.push({ type: 'text', text: '[Audio attached — not supported by this provider]' });
      } else {
        sanitized.push(part);
      }
    }
    return { ...message, content: sanitized };
  });
}

/**
 * Rewrite a conversation so it carries no tool protocol.
 *
 * A provider that does not support tool calling rejects `tool` messages and
 * assistant `tool_calls` outright, so they are flattened into plain text. The
 * agent also uses this for its final, text-only round: some OpenAI-compatible
 * servers reject a history that contains tool results when the request omits the
 * tool definitions.
 */
export function stripToolProtocol(messages: AIChatMessage[]): AIChatMessage[] {
  return messages.flatMap(message => {
    if (message.role === 'tool') {
      const content = typeof message.content === 'string'
        ? message.content
        : message.content.map(part => part.text ?? `[${part.type}]`).join(' ');
      return [{
        role: 'user' as const,
        content: `[Tool result${message.name ? ` ${message.name}` : ''}]: ${content}`,
      }];
    }
    if (message.role !== 'assistant' || !message.tool_calls?.length) return [message];
    const { tool_calls: toolCalls, ...withoutToolCalls } = message;
    const names = toolCalls.map(call => call.function.name).filter(Boolean).join(', ');
    return [{
      ...withoutToolCalls,
      content: typeof withoutToolCalls.content === 'string' && withoutToolCalls.content.length > 0
        ? withoutToolCalls.content
        : `[Tool calls omitted: ${names}]`,
    }];
  });
}

export function adaptChatRequest(
  messages: AIChatMessage[],
  tools: ToolDefinition[] | undefined,
  provider: Pick<ProviderConfig, 'supportsImage' | 'supportsVideo' | 'supportsAudio' | 'supportsTools'>,
): AdaptedChatRequest {
  const sanitized = sanitizeMessagesForProvider(messages, provider);
  const adapted: AdaptedChatRequest = {
    messages: provider.supportsTools ? sanitized : stripToolProtocol(sanitized),
  };
  if (tools && tools.length > 0 && provider.supportsTools) adapted.tools = tools;
  return adapted;
}

function hasUsefulResponse(message: ChatCompletionMessage): boolean {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
  // `stripPartialThinkTags` so a completion that ends inside an unterminated
  // reasoning block counts as empty, the same rule the streaming path applies. A
  // non-streamed answer of that shape has no visible text, and passing it through
  // delivered raw chain of thought.
  if (typeof message.refusal === 'string' && stripPartialThinkTags(message.refusal).length > 0) return true;
  const content = typeof message.content === 'string' ? message.content : message.output_text ?? '';
  return stripPartialThinkTags(content).length > 0;
}

export class ModelRouter {
  private providers: ResolvedProvider[];
  private readonly circuits = new Map<string, CircuitEntry>();
  private readonly now: () => number;
  private readonly random: () => number;
  private static readonly CIRCUIT_BREAKER_THRESHOLD = 5;

  constructor(options: ModelRouterOptions = {}) {
    this.providers = loadProviders();
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    if (this.providers.length === 0) {
      throw new Error('No AI providers configured. Set AI_PROVIDERS or AI_API_BASE_URL.');
    }
    logger.info({
      providers: this.providers.map(provider => ({
        key: provider.key,
        name: provider.name,
        tier: provider.tier,
        supportsImage: provider.supportsImage,
        supportsVideo: provider.supportsVideo,
        supportsAudio: provider.supportsAudio,
        supportsTools: provider.supportsTools,
      })),
    }, '[ModelRouter] Loaded providers with cached clients');
  }

  private getProvidersByTier(tier?: ModelTier): ResolvedProvider[] {
    if (!tier) return this.providers;
    const preferred: ResolvedProvider[] = [];
    const fallback: ResolvedProvider[] = [];
    for (const provider of this.providers) {
      if (provider.tier === tier) preferred.push(provider);
      else fallback.push(provider);
    }
    if (preferred.length === 0) {
      logger.debug({ tier }, '[ModelRouter] No providers match requested tier, using all');
      return this.providers;
    }
    return preferred.concat(fallback);
  }

  private getCircuit(providerKey: string): CircuitEntry {
    const existing = this.circuits.get(providerKey);
    if (existing) return existing;
    const created: CircuitEntry = {
      state: 'closed',
      failures: 0,
      openUntil: 0,
      probeInFlight: false,
    };
    this.circuits.set(providerKey, created);
    return created;
  }

  /**
   * Whether a failed call should be charged to the provider's circuit.
   *
   * A request-shaped 4xx (400 bad parameter, 413 payload too large, 422
   * unprocessable, context length exceeded) is our own mistake: the provider is
   * healthy, and counting it opened every circuit after five such turns, which
   * turned one oversized request into a total AI outage for the cooldown window.
   * Anything that is not an HTTP response at all (network error, protocol error,
   * empty answer) still counts, as do 401/403 and the retryable statuses.
   */
  private isProviderFault(error: Error): boolean {
    return !(error instanceof AIHttpError) || error.providerFault;
  }

  private getCandidateProviders(
    tier?: ModelTier,
    providerFilter?: (provider: ProviderConfig) => boolean,
  ): ResolvedProvider[] {
    const orderedProviders = this.getProvidersByTier(tier);
    // A hard capability filter narrows the candidate set before circuit
    // filtering: if nothing satisfies it, the call must fail as "no candidate
    // can serve this" rather than silently serving on a provider that will
    // strip the capability-bearing payload to placeholder text.
    const capable = providerFilter ? orderedProviders.filter(provider => providerFilter(provider)) : orderedProviders;
    if (capable.length === 0) {
      throw new NoCandidateProvidersError('No configured AI provider satisfies the required capability.');
    }
    const now = this.now();
    const available: ResolvedProvider[] = [];
    const skipped: string[] = [];

    for (const provider of capable) {
      const circuit = this.getCircuit(provider.key);
      if (circuit.state === 'open' && now < circuit.openUntil) {
        skipped.push(`${provider.name}(open)`);
        continue;
      }
      if (circuit.state === 'open') {
        circuit.state = 'half-open';
        circuit.probeInFlight = false;
      }
      available.push(provider);
    }

    if (available.length === 0) {
      throw new AllProvidersOpenError(capable.map(provider => provider.key));
    }
    if (skipped.length > 0) logger.debug({ skipped }, '[ModelRouter] Skipping unavailable provider circuits');
    return available;
  }

  private acquireProvider(provider: ResolvedProvider): boolean {
    const circuit = this.getCircuit(provider.key);
    if (circuit.state !== 'half-open') return true;
    if (circuit.probeInFlight) return false;
    circuit.probeInFlight = true;
    return true;
  }

  private clearProviderCircuit(providerKey: string): void {
    this.circuits.delete(providerKey);
  }

  /**
   * Give a half-open probe slot back without recording a failure.
   *
   * `acquireProvider` sets `probeInFlight` and only `markProviderFailure` /
   * `clearProviderCircuit` ever clear it. A streaming call can end without
   * either running: when the consumer abandons the generator (`for await`
   * calls `return()` on a throw in its own body, and the turn-abort path does
   * the same), the `return` completion skips `catch` but runs `finally`. The
   * probe then stayed `true` for the life of the process, and because a
   * `half-open` circuit is never re-armed by `getCandidateProviders`, that
   * provider was silently skipped forever — with a single configured provider
   * every later turn failed with `AllProvidersOpenError`.
   */
  private releaseProviderProbe(providerKey: string): void {
    const circuit = this.circuits.get(providerKey);
    if (circuit?.state === 'half-open') circuit.probeInFlight = false;
  }

  private markProviderFailure(providerKey: string): void {
    const circuit = this.getCircuit(providerKey);
    if (circuit.state === 'open') return;
    circuit.failures++;
    circuit.probeInFlight = false;
    if (circuit.failures >= ModelRouter.CIRCUIT_BREAKER_THRESHOLD) {
      circuit.state = 'open';
      const jitter = 0.8 + Math.max(0, Math.min(1, this.random())) * 0.4;
      circuit.openUntil = this.now() + Math.max(1, Math.round(getProviderCooldownMs() * jitter));
    }
  }

  /**
   * Snapshot of a provider's circuit, for health/admin views.
   *
   * Reads without creating: `getCircuit()` inserts the key it is given, so this
   * getter used to grow `circuits` without bound for any caller that passed an
   * operator-supplied string. An unknown key reports a closed circuit, which is
   * what it would be if it existed.
   */
  getProviderCircuit(providerKey: string): ProviderCircuitSnapshot {
    const circuit = this.circuits.get(providerKey) ?? {
      state: 'closed' as const,
      failures: 0,
      openUntil: 0,
      probeInFlight: false,
    };
    return {
      key: providerKey,
      state: circuit.state,
      failures: circuit.failures,
      openUntil: circuit.openUntil,
      probeInFlight: circuit.probeInFlight,
    };
  }

  /**
   * Clear a provider's circuit so it becomes a candidate again (the same
   * effect a successful call has). Returns false when no circuit was recorded.
   *
   * Safe while a half-open probe is in flight: the entry is deleted wholesale,
   * exactly as `clearProviderCircuit` does on success, and the next call starts
   * a fresh circuit.
   */
  resetProviderCircuit(providerKey: string): boolean {
    return this.circuits.delete(providerKey);
  }

  /**
   * Circuit snapshots for every configured provider, in configuration order.
   * Reads without creating entries (`getProviderCircuit` inserts nothing).
   */
  listProviderCircuits(): ProviderCircuitSnapshot[] {
    return this.providers.map(provider => this.getProviderCircuit(provider.key));
  }

  private resolveMaxTokens(provider: ProviderConfig, requested?: number, streaming = false): number {
    const configured = requested ?? getAIRequestConfig(process.env, streaming).maxTokens;
    return provider.maxOutputTokens === null
      ? configured
      : Math.min(configured, provider.maxOutputTokens);
  }

  async chatCompletionEnvelope(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    tier?: ModelTier,
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionEnvelope> {
    let lastError: Error | null = null;
    let attempted = false;
    const verbose = readBooleanEnv(process.env.AI_VERBOSE_LOGS, false);
    const orderedProviders = this.getCandidateProviders(tier, options?.providerFilter);

    for (const provider of orderedProviders) {
      if (!this.acquireProvider(provider)) {
        logger.debug({ provider: provider.name }, '[ModelRouter] Half-open probe already in flight');
        continue;
      }
      attempted = true;
      const start = this.now();
      try {
        if (!provider.baseUrl) throw new Error(`Provider "${provider.name}" has no base URL.`);
        const adapted = adaptChatRequest(messages, tools, provider);
        const resolvedMaxTokens = this.resolveMaxTokens(provider, maxTokens);
        if (verbose) {
          logger.info({
            provider: provider.name,
            providerKey: provider.key,
            tier: provider.tier,
            url: chatCompletionsUrl(provider.baseUrl),
            model: provider.modelName,
            messageCount: adapted.messages.length,
            toolsEnabled: !!adapted.tools?.length,
            temperature,
            maxTokens: resolvedMaxTokens,
          }, '[ModelRouter] Sending chat completion request');
        }

        const envelope = await provider.client.chatCompletionEnvelope(
          adapted.messages,
          adapted.tools,
          temperature,
          resolvedMaxTokens,
          options?.signal,
        );
        const latency = this.now() - start;
        if (envelope.usage) {
          healthMetrics.recordTokenUsage(
            envelope.model,
            envelope.usage.prompt_tokens,
            envelope.usage.completion_tokens,
            envelope.usage.total_tokens,
          );
          recordRoomTokenUsage(
            envelope.model,
            envelope.usage.prompt_tokens,
            envelope.usage.completion_tokens,
            envelope.usage.total_tokens,
          );
        }
        if (!hasUsefulResponse(envelope.message)) {
          throw new AIProtocolError('empty_response', `Provider "${provider.name}" returned no useful content.`);
        }

        healthMetrics.recordLLMRequest(provider.name, latency, true);
        this.clearProviderCircuit(provider.key);
        envelope.provider = { name: provider.name, key: provider.key };
        logger.debug({ provider: provider.name, latency, model: envelope.model }, '[ModelRouter] Provider succeeded');
        return envelope;
      } catch (error: unknown) {
        const latency = this.now() - start;
        const err = toError(error);
        // Caller abort: the turn is being torn down. Release the probe slot,
        // charge nothing, record no failure, and stop — failover would issue
        // a second request for a dead turn. (The timeout signal alone does
        // not trip `options.signal`, so real timeouts keep provider handling.)
        if (options?.signal?.aborted) {
          this.releaseProviderProbe(provider.key);
          throw options.signal.reason ?? err;
        }
        lastError = err;
        if (this.isProviderFault(err)) this.markProviderFailure(provider.key);
        // A request-shaped 4xx is not a provider fault, so nothing above clears
        // the half-open probe slot this attempt took. Left set, the circuit stays
        // `half-open` with its only slot occupied, `getCandidateProviders` never
        // re-arms it, and the provider is skipped forever — with one configured
        // provider every later turn throws `AllProvidersOpenError`.
        else this.releaseProviderProbe(provider.key);
        healthMetrics.recordLLMRequest(provider.name, latency, false);
        logger.warn({ provider: provider.name, err: err.message, latency }, '[ModelRouter] Provider failed, trying next');
      }
    }

    if (lastError) throw lastError;
    if (!attempted) throw new AllProvidersOpenError(orderedProviders.map(provider => provider.key));
    throw new Error('All AI providers failed.');
  }

  async chatCompletion(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    tier?: ModelTier,
    options?: ChatCompletionOptions,
  ): Promise<ChatCompletionMessage> {
    const envelope = await this.chatCompletionEnvelope(messages, tools, temperature, maxTokens, tier, options);
    return envelope.message;
  }

  async *chatCompletionStream(
    messages: AIChatMessage[],
    tools?: ToolDefinition[],
    temperature: number = 0.7,
    maxTokens?: number,
    tier?: ModelTier,
    options: { onRestart?: () => void; signal?: AbortSignal } = {},
  ): AsyncGenerator<AIStreamChunk> {
    let lastError: Error | null = null;
    let attempted = false;
    const orderedProviders = this.getCandidateProviders(tier);

    for (const provider of orderedProviders) {
      if (!this.acquireProvider(provider)) {
        logger.debug({ provider: provider.name }, '[ModelRouter] Streaming half-open probe already in flight');
        continue;
      }
      attempted = true;
      const start = this.now();
      let sawChunk = false;
      let sawToolCall = false;
      let accumulatedText = '';
      let usageRecorded = false;
      let latestUsage: AIStreamChunk['usage'] = null;
      let usageModel = provider.modelName;
      // Whether this provider's turn reached a terminal state on its own. A
      // consumer that abandons the generator runs this function's `finally` but
      // not its `catch`, so the half-open probe slot has to be returned there
      // instead of relying on a failure path that never runs.
      let settled = false;
      const recordUsage = (): void => {
        if (usageRecorded || !latestUsage) return;
        healthMetrics.recordTokenUsage(
          usageModel,
          latestUsage.prompt_tokens,
          latestUsage.completion_tokens,
          latestUsage.total_tokens,
        );
        recordRoomTokenUsage(
          usageModel,
          latestUsage.prompt_tokens,
          latestUsage.completion_tokens,
          latestUsage.total_tokens,
        );
        usageRecorded = true;
      };
      try {
        if (!provider.baseUrl) throw new Error(`Provider "${provider.name}" has no base URL.`);
        const adapted = adaptChatRequest(messages, tools, provider);
        const resolvedMaxTokens = this.resolveMaxTokens(provider, maxTokens, true);
        const stream = provider.client.chatCompletionStream(
          adapted.messages,
          adapted.tools,
          temperature,
          resolvedMaxTokens,
          options.signal,
        );

        for await (const chunk of stream) {
          sawChunk = true;
          usageModel = chunk.model || usageModel;
          if (chunk.usage) latestUsage = chunk.usage;
          for (const choice of chunk.choices) {
            if (typeof choice.delta.content === 'string' && choice.delta.content.length > 0) {
              accumulatedText += choice.delta.content;
            }
            if ((choice.delta.tool_calls?.length ?? 0) > 0) {
              sawToolCall = true;
            }
          }
          yield chunk;
        }

        // `stripPartialThinkTags`, not `stripThinkTags`: the latter only matches a
        // *closed* block, so a stream that ended mid-reasoning (truncated, or a
        // provider that emitted the opening tag and stopped) counted as having
        // content and its raw chain of thought was delivered as the answer.
        if (!sawChunk || (!sawToolCall && stripPartialThinkTags(accumulatedText).length === 0)) {
          throw new AIProtocolError('empty_response', `Provider "${provider.name}" returned an empty stream.`);
        }
        if (!usageRecorded) {
          recordUsage();
          if (!usageRecorded) {
            logger.debug({ provider: provider.name }, '[ModelRouter] Stream completed without token usage');
          }
        }
        healthMetrics.recordLLMRequest(provider.name, this.now() - start, true);
        this.clearProviderCircuit(provider.key);
        settled = true;
        return;
      } catch (error: unknown) {
        settled = true;
        recordUsage();
        const err = toError(error);
        // Caller abort: same rule as the envelope path — probe released, no
        // failure charged, no failover, rethrow before the yielded-output
        // fallback logic below can turn it into a cross-provider retry.
        if (options.signal?.aborted) {
          this.releaseProviderProbe(provider.key);
          throw options.signal.reason ?? err;
        }
        lastError = err;
        if (this.isProviderFault(err)) this.markProviderFailure(provider.key);
        // Same half-open release as the envelope path: `settled = true` above
        // keeps the `finally` from doing it, and a non-provider-fault failure
        // would otherwise strand the probe slot.
        else this.releaseProviderProbe(provider.key);
        healthMetrics.recordLLMRequest(provider.name, this.now() - start, false);
        // Same measure as above: fallback is only safe when nothing the user can
        // see has been yielded yet.
        if (sawToolCall || stripPartialThinkTags(accumulatedText).length > 0) {
          logger.warn(
            { provider: provider.name, err: err.message },
            '[ModelRouter] Streaming provider failed after yielding output; cross-provider fallback is unsafe',
          );
          throw err;
        }
        if (sawChunk) {
          // The chunks that were yielded are still in the consumer's buffer. A
          // provider that streamed only reasoning and then ended had no usable
          // text, so the retry is safe — but only if the consumer drops what it
          // accumulated, otherwise the next provider's answer is appended to the
          // abandoned think block and the raw reasoning ships to the user.
          options.onRestart?.();
        }
        logger.warn({ provider: provider.name, err: err.message }, '[ModelRouter] Streaming provider failed, trying next');
      } finally {
        if (!settled) {
          // The consumer abandoned the generator before this provider finished
          // (an abort, or a throw in the caller's loop body). Nothing here is a
          // provider failure, so no failure is recorded — but the half-open
          // probe must be handed back or this provider is skipped forever.
          recordUsage();
          this.releaseProviderProbe(provider.key);
          logger.debug({ provider: provider.name }, '[ModelRouter] Streaming call was abandoned; probe released');
        }
      }
    }

    if (lastError) throw lastError;
    if (!attempted) throw new AllProvidersOpenError(orderedProviders.map(provider => provider.key));
    throw new Error('All AI providers failed (streaming).');
  }

  getProviders(): Array<Omit<ProviderConfig, 'apiKey'>> {
    // `client` is stripped along with `apiKey`. Destructuring only `apiKey` left
    // it in the spread, and `AIClient` keeps the bearer key in an enumerable
    // private field, so anything that serialised this result (an admin or
    // diagnostic JSON) would have emitted every provider token.
    return this.providers.map(({ apiKey: _apiKey, client: _client, ...provider }) => ({ ...provider }));
  }
}

let singletonRouter: ModelRouter | null = null;

export function getModelRouter(): ModelRouter {
  if (!singletonRouter) singletonRouter = new ModelRouter();
  return singletonRouter;
}
