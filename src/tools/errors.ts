/**
 * @file src/tools/errors.ts
 * @description Structured tool error type with code and retryable flag.
 */

export interface ToolError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export class ToolExecutionError extends Error {
  constructor(public readonly error: ToolError) {
    super(error.message);
    this.name = 'ToolExecutionError';
  }
}

/** Type guard for ToolExecutionError. */
export function isToolExecutionError(err: unknown): err is ToolExecutionError {
  return err instanceof ToolExecutionError;
}

/** Error codes for tool failures. */
export const TOOL_ERROR_CODES = {
  NO_MEDIA: 'NO_MEDIA',
  MEDIA_TOO_LARGE: 'MEDIA_TOO_LARGE',
  INVALID_ARGUMENTS: 'INVALID_ARGUMENTS',
  RATE_LIMITED: 'RATE_LIMITED',
  PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
  PROCESS_TIMEOUT: 'PROCESS_TIMEOUT',
  PROCESS_FAILED: 'PROCESS_FAILED',
  AMBIGUOUS_MEDIA: 'AMBIGUOUS_MEDIA',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INTERNAL: 'INTERNAL',
} as const;

/** Map infrastructure error codes to tool error codes. */
export function mapInfrastructureError(err: unknown): ToolError {
  const e = err as { code?: string; retryable?: boolean; message?: string };
  const code = e?.code ?? TOOL_ERROR_CODES.INTERNAL;
  const retryable = e?.retryable ?? false;
  const message = e?.message ?? 'Unknown error';
  return { code, message, retryable };
}