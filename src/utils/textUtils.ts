/**
 * @file src/utils/textUtils.ts
 * @description Shared text-processing helpers used across the agent, AI client,
 * and ModelRouter layers.
 *
 * Consolidates the think-tag stripping that was previously duplicated in
 * `src/agent/index.ts` (as `stripThinkTags`) and `src/utils/ModelRouter.ts`
 * (as `usefulText`).
 */

const THINK_TAG_PATTERN = /<think>[\s\S]*?<\/think>/gi;
/** An unterminated think block — i.e. one that is still being streamed. */
const OPEN_THINK_TAG_PATTERN = /<think>[\s\S]*$/i;

/**
 * Remove all *closed* think blocks and trim whitespace.
 *
 * Only matches a `<think>…</think>` pair; an unterminated block (a stream that
 * ended mid-reasoning) is left in place. That is correct for a complete message
 * object, but a *partial* stream must use {@link stripPartialThinkTags} instead,
 * or the model's chain of thought ships as the answer.
 */
export function stripThinkTags(text: string): string {
  return text.replace(THINK_TAG_PATTERN, "").trim();
}

/**
 * Remove think blocks from *partial* text, including one still being streamed.
 *
 * `stripThinkTags` only matches a closed block, so while a reasoning model is
 * mid-block the whole block is still in the string and a preview built from it
 * shows the model's chain of thought. When nothing but the open block has
 * arrived the result is empty, which callers must treat as "nothing to show
 * yet".
 */
export function stripPartialThinkTags(text: string): string {
  return text.replace(THINK_TAG_PATTERN, "").replace(OPEN_THINK_TAG_PATTERN, "").trim();
}

/**
 * Clamp `text` to at most `maxLength` UTF-16 units without splitting a surrogate
 * pair.
 *
 * A plain `slice(0, n)` can end between the two halves of an astral character
 * (most emoji, many CJK symbols), and the lone high surrogate renders as U+FFFD
 * at the truncation point. Every user-visible truncation goes through this.
 */
export function clampTextEnd(text: string, maxLength: number): string {
  if (!Number.isSafeInteger(maxLength) || maxLength <= 0) return '';
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * Truncate `text` to at most `maxBytes` UTF-8 bytes without splitting a
 * multi-byte sequence.
 *
 * The byte-cap counterpart of {@link clampTextEnd} (which caps UTF-16 units):
 * cutting the encoded buffer mid-sequence decodes to a trailing U+FFFD, so
 * drop it. Note a legitimate trailing U+FFFD in the source is also dropped at
 * the cut — indistinguishable from a split sequence, and losing one
 * replacement character at a truncation boundary is harmless.
 */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) return '';
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return text;
  return bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');
}

/** The shapes providers use for an assistant reply, all optional. */
export interface AssistantTextSource {
  content?: unknown;
  refusal?: unknown;
  output_text?: unknown;
}

/**
 * Text of an assistant message, whatever shape the provider returned.
 *
 * Some OpenAI-compatible providers answer with an array of `{text}` parts, a
 * `refusal`, or `output_text` instead of a string `content`. Callers that read
 * only `typeof content === 'string'` treat those as empty — which made the
 * summariser throw "empty summary" on every turn and made translation and OCR
 * report an empty result. Think blocks (including a truncated one) are removed.
 */
export function assistantMessageText(message: AssistantTextSource | null | undefined): string {
  const content = message?.content;
  if (typeof content === 'string') {
    return stripPartialThinkTags(content);
  }

  if (Array.isArray(content)) {
    let text = '';
    for (const part of content) {
      if (typeof part === 'string' && part) {
        text += (text ? '\n' : '') + part;
      } else if (
        typeof part === 'object'
        && part !== null
        && 'text' in part
        && typeof (part as { text?: unknown }).text === 'string'
        && (part as { text: string }).text
      ) {
        text += (text ? '\n' : '') + (part as { text: string }).text;
      }
    }
    text = text.trim();
    if (text) return stripPartialThinkTags(text);
  }

  if (typeof message?.refusal === 'string' && message.refusal.trim()) {
    return stripPartialThinkTags(message.refusal);
  }

  if (typeof message?.output_text === 'string' && message.output_text.trim()) {
    return stripPartialThinkTags(message.output_text);
  }

  return '';
}
