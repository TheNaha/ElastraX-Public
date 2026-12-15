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
