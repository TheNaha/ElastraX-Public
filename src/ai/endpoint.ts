/**
 * @file src/ai/endpoint.ts
 * @description The one place that turns a configured base URL into the
 *              chat-completions URL.
 *
 * `AIClient` and `ModelRouter` each had their own copy and they disagreed on a
 * trailing slash: the client tested for `/chat/completions` *before* stripping
 * it, so `https://gw/v1/chat/completions/` became
 * `…/chat/completions/chat/completions` (a 404 that is not a provider fault, so
 * no circuit opened) while the verbose log printed the correct URL.
 */

/** Strip whitespace and trailing slashes from a configured base URL. */
export function normalizeAiBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** The chat-completions URL for a base URL that may already include the path. */
export function chatCompletionsUrl(baseUrl: string): string {
  const normalized = normalizeAiBaseUrl(baseUrl);
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`;
}
