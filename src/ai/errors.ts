export type AIProtocolErrorCode =
  | 'invalid_response'
  | 'no_choices'
  | 'invalid_chunk'
  | 'invalid_sse'
  | 'sse_buffer_limit'
  | 'empty_stream'
  | 'incomplete_stream'
  | 'empty_response'
  | 'response_too_large';

export class AIProtocolError extends Error {
  readonly code: AIProtocolErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: AIProtocolErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AIProtocolError';
    this.code = code;
    this.details = details;
  }
}

/**
 * A non-2xx HTTP response from an LLM provider.
 *
 * The status used to be flattened into a plain `Error` message, so the only
 * consumer (the router) could not tell a client-side mistake from an outage and
 * charged every 4xx to the provider's circuit breaker. `retryable` follows the
 * same convention as `BaseHttpClient`: a timeout, a rate limit or a server error
 * is worth another attempt, a malformed request is not.
 */
export class AIHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AIHttpError';
    this.status = status;
    this.retryable = status === 408 || status === 429 || status >= 500;
  }

  /**
   * True when the status blames the provider's own availability or credentials,
   * so a circuit should count it. A request-shaped 4xx (bad parameter, context
   * length, payload too large) says nothing about the provider.
   */
  get providerFault(): boolean {
    return this.retryable || this.status === 401 || this.status === 403;
  }
}

export class AINoChoiceError extends AIProtocolError {
  readonly responseId?: string;

  constructor(message: string, responseId?: string) {
    super('no_choices', message, responseId ? { responseId } : undefined);
    this.name = 'AINoChoiceError';
    this.responseId = responseId;
  }
}

/**
 * No configured provider satisfies a caller's hard capability requirement
 * (e.g. an image-capable provider for `/look`), so the request was never
 * attempted. Distinct from {@link AllProvidersOpenError}: that means capable
 * providers exist but every circuit is open; this means none is capable.
 */
export class NoCandidateProvidersError extends Error {
  readonly code = 'no_candidate_providers';

  constructor(message: string) {
    super(message);
    this.name = 'NoCandidateProvidersError';
  }
}

export class AllProvidersOpenError extends Error {
  readonly code = 'all_providers_open';
  readonly providerKeys: string[];

  constructor(providerKeys: string[]) {
    super('All configured AI provider circuits are open.');
    this.name = 'AllProvidersOpenError';
    this.providerKeys = providerKeys;
  }
}
