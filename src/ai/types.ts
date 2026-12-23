import { randomUUID } from 'node:crypto';
import type {
  ChatCompletionChunk,
  ChatCompletionMessage,
  TokenUsage,
  ToolCall,
} from '../types/ai';

export type FinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'function_call'
  | string;

export interface ChatCompletionEnvelope {
  message: ChatCompletionMessage;
  usage: TokenUsage | null;
  finishReason: FinishReason | null;
  model: string;
  requestId: string;
  created: number | null;
  provider?: {
    name: string;
    key: string;
  };
}

export interface AIStreamChunk extends ChatCompletionChunk {
  usage?: TokenUsage | null;
}

export interface ToolCallAccumulator {
  index: number;
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export function normalizeTokenUsage(value: unknown): TokenUsage | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Token usage must be an object.');
  }

  const usage = value as Record<string, unknown>;
  const read = (key: string): number => {
    const raw = usage[key];
    if (raw === undefined || raw === null) return 0;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`Token usage field ${key} must be a non-negative finite number.`);
    }
    return raw;
  };

  const has = (key: string): boolean => usage[key] !== undefined && usage[key] !== null;
  // Responses-API-shaped providers report `input_tokens`/`output_tokens`.
  // An object carrying none of the recognised fields (e.g. `{}`) used to
  // return zeros, which callers recorded as a real zero-token request.
  if (!has('prompt_tokens') && !has('completion_tokens') && !has('total_tokens')
    && !has('input_tokens') && !has('output_tokens')) {
    return null;
  }
  const promptTokens = has('prompt_tokens') ? read('prompt_tokens') : read('input_tokens');
  const completionTokens = has('completion_tokens') ? read('completion_tokens') : read('output_tokens');
  const reportedTotal = read('total_tokens');
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: reportedTotal > 0 ? reportedTotal : promptTokens + completionTokens,
  };
}

export function isToolCall(value: unknown): value is ToolCall {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || candidate.type !== 'function') return false;
  const fn = candidate.function;
  if (typeof fn !== 'object' || fn === null) return false;
  const typed = fn as Record<string, unknown>;
  return typeof typed.name === 'string' && typeof typed.arguments === 'string';
}

/**
 * Shape-check one assistant tool call and repair the optional fields some
 * OpenAI-compatible providers omit (`type`, `id`). The stream path already
 * synthesises ids for such providers; the envelope path rejected the whole
 * response instead, so the same backend worked only when streaming was on.
 */
export function normalizeToolCall(value: unknown): ToolCall | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== undefined && candidate.type !== 'function') return null;
  const fn = candidate.function;
  if (typeof fn !== 'object' || fn === null) return null;
  const typed = fn as Record<string, unknown>;
  if (typeof typed.name !== 'string' || typeof typed.arguments !== 'string') return null;
  const id = typeof candidate.id === 'string' && candidate.id.length > 0
    ? candidate.id
    : `call_${randomUUID()}`;
  return { id, type: 'function', function: { name: typed.name, arguments: typed.arguments } };
}
