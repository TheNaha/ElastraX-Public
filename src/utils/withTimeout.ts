export class TimeoutError extends Error {
  readonly code = 'TIMEOUT';

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * An abort signal that fires after `ms`.
 *
 * Named `timeoutSignal` so it is not confused with {@link withTimeout}, which
 * races a promise. Three call sites had hand-rolled this with a fallback timer
 * that was never cleared and never `unref`'d, so each request left a timer
 * holding its closure until the timeout elapsed even after the fetch finished.
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref?.();
  // An early caller abort releases the parked timer; without this it held its
  // closure until the timeout elapsed even after the operation finished.
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

export interface WithTimeoutOptions {
  signal?: AbortSignal;
  abortController?: AbortController;
  onTimeout?: (error: TimeoutError) => void;
}

export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label = 'operation',
  options: WithTimeoutOptions = {},
): Promise<T> {
  return raceWithTimeout(Promise.resolve(promise), timeoutMs, label, options);
}

export async function withCancellableTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label = 'operation',
  signal?: AbortSignal,
): Promise<T> {
  validateTimeout(timeoutMs);
  if (signal?.aborted) throw abortReason(signal);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  try {
    return await raceWithTimeout(
      Promise.resolve().then(() => operation(controller.signal)),
      timeoutMs,
      label,
      {
        signal,
        abortController: controller,
        onTimeout: error => controller.abort(error),
      },
    );
  } finally {
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  options: WithTimeoutOptions,
): Promise<T> {
  validateTimeout(timeoutMs);
  if (options.signal?.aborted) return Promise.reject(abortReason(options.signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      callback();
    };
    const fail = (error: unknown) => finish(() => reject(error));
    const onAbort = () => fail(abortReason(options.signal!));
    const timer = setTimeout(() => {
      const error = new TimeoutError(label, timeoutMs);
      // Settle before running the callbacks. `abort()` invokes every listener
      // synchronously, so a listener (or an `onTimeout` handler) that throws
      // used to prevent `fail` from ever running and left this promise pending
      // forever while the caller awaited it.
      fail(error);
      try {
        options.onTimeout?.(error);
      } catch {
        // A throwing timeout hook must not affect the outcome that is already
        // decided.
      }
      try {
        options.abortController?.abort(error);
      } catch {
        // Same: the operation is aborting; a throwing listener is its problem.
      }
    }, timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => finish(() => resolve(value)),
      error => fail(error),
    );
  });
}

function validateTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Timeout must be a positive safe integer.');
  }
}

/**
 * Stop a timer service and wait (bounded) for the run already in flight, so
 * a shutdown does not close the database underneath it. Shared by
 * `Scheduler` and `DigestService`, whose `stop()` + `stopAndDrain()` were
 * byte-identical copies — judged by the same "used by every service" rule
 * as {@link drainWithin} below.
 */
export async function drainServiceStop(
  stop: () => void,
  inflight: Promise<unknown> | null,
  graceMs = 10_000,
): Promise<void> {
  stop();
  if (!inflight) return;
  await drainWithin(inflight, graceMs);
}

/**
 * Wait for `work` to settle, but no longer than `graceMs`.
 *
 * Used by every service's `stopAndDrain` so a shutdown waits for the pass that
 * is already writing without hanging on one that never finishes. The three
 * copies had drifted: `Scheduler` and `DigestService` cleared their grace timer
 * in `finally`, `MessageQueue` did not, leaving it alive for the full grace on
 * the fast path.
 */
export async function drainWithin(work: Promise<unknown>, graceMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work.catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, Math.max(1, graceMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Operation aborted.');
}

/**
 * Reject as soon as `signal` aborts, without cancelling the underlying promise.
 *
 * For calls whose library does not accept a native `AbortSignal` (grammy's
 * `getFile` types its own `abort-controller` signal): the work keeps running
 * internally, but the caller is freed at the abort instead of waiting for a
 * timeout that may be far longer. The underlying promise's eventual rejection
 * is swallowed so it does not surface as an unhandled rejection.
 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (!signal.aborted) {
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
  // Already aborted: still attach a handler to the source so its eventual
  // rejection is observed rather than unhandled.
  void promise.catch(() => undefined);
  return Promise.reject(abortReason(signal));
}
