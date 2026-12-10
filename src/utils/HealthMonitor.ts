import { logger } from './logger';
import { healthMetrics } from './HealthMetrics';
import { getErrorMessage, safeErrorMessage } from './errorUtils';
import { resolveLLMTargets } from '../config/llm';
import { getYtDlpPath } from '../config/runtime';
import { spawn } from 'node:child_process';

const log = logger.child({ module: 'HealthMonitor' });
const PING_INTERVAL_MS = 60_000;
const PING_TIMEOUT_MS = 5000;

// Protocol validation for health-check URLs. We intentionally allow
// localhost and RFC1918 addresses: these are user-configured service
// endpoints (Jellyfin, Seerr, Ollama, local LLMs), not user-controllable
// redirect targets, so the classic SSRF threat model does not apply.
const ALLOWED_PROTOCOLS = ['http:', 'https:'];

function validateUrl(url: string): void {
  try {
    const parsedUrl = new URL(url);
    if (!ALLOWED_PROTOCOLS.includes(parsedUrl.protocol)) {
      throw new Error(`Invalid protocol: ${parsedUrl.protocol}`);
    }
  } catch (error) {
    // Check the raw message, not the sanitised one: `safeErrorMessage` with
    // a non-safe-integer cap returns '' (clampTextEnd's guard), so the
    // fast-path rethrow below would never fire and the original error
    // instance would be silently re-wrapped.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Invalid protocol')) {
      throw error;
    }
    throw new Error(`Invalid URL for health check: ${url}: ${safeErrorMessage(error)}`, { cause: error });
  }
}

type HealthCheck = () => Promise<void>;

/** Shared base-URL guard for the two shapes below (protocol + no credentials). */
function parseBaseHttpUrl(baseUrl: string, label: string): URL {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} URL must use HTTP or HTTPS`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} URL must not contain credentials`);
  }
  url.search = '';
  url.hash = '';
  return url;
}

function endpoint(baseUrl: string, path: string): string {
  const url = parseBaseHttpUrl(baseUrl, 'Health-check');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  return url.toString();
}

function openAiModelsUrl(baseUrl: string): string {
  const url = parseBaseHttpUrl(baseUrl, 'LLM health-check');
  url.pathname = url.pathname
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/+$/, '');
  url.pathname = `${url.pathname}/models`;
  return url.toString();
}

export class HealthMonitor {
  private timers: ReturnType<typeof setInterval>[] = [];
  private readonly controllers = new Set<AbortController>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    log.info('Starting HealthMonitor');

    this.schedule('jellyfin', () => {
      const baseUrl = process.env.JELLYFIN_API_URL || process.env.JELLYFIN_URL;
      return baseUrl ? this.pingJellyfin(baseUrl) : Promise.resolve();
    });

    this.schedule('seerr', () => {
      const baseUrl = process.env.SEERR_API_URL || process.env.SEERR_URL;
      return baseUrl ? this.pingSeerr(baseUrl) : Promise.resolve();
    });

    for (const target of resolveLLMTargets()) {
      this.schedule(target.key, () => this.pingLLM(target));
    }

    this.schedule('yt-dlp', () => this.pingYtDlp());
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    this.started = false;
    log.info('HealthMonitor stopped');
  }

  isStarted(): boolean {
    return this.started;
  }

  private schedule(name: string, check: HealthCheck): void {
    const run = () => {
      if (this.inFlight.has(name)) return;
      // `Promise.resolve().then(check)` catches a *synchronous* throw too. Calling
      // `check()` directly let one escape `run()`; from `setInterval` that is an
      // uncaught exception, so a broken health check would kill the process
      // instead of being recorded as unhealthy.
      const promise = Promise.resolve()
        .then(() => check())
        .catch((error: unknown) => {
          log.warn({ check: name, err: getErrorMessage(error) }, 'Health check failed');
        })
        .finally(() => {
          this.inFlight.delete(name);
        });
      this.inFlight.set(name, promise);
    };

    run();
    const timer = setInterval(run, PING_INTERVAL_MS);
    timer.unref?.();
    this.timers.push(timer);
  }

  private async fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    validateUrl(url);
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(controller);
    }
  }

  /**
   * One HTTP health check: resolve the URL, ping it, record the outcome.
   *
   * The three ping bodies were byte-for-byte copies of this, so a change to the
   * classification ("HTTP <status>" vs the error message) had to be made three
   * times. `resolveUrl` runs inside the try so a malformed configured URL is an
   * unhealthy result rather than a throw that leaves the service "unknown".
   */
  private async pingHttp(
    name: string,
    resolveUrl: () => string,
    init?: RequestInit,
  ): Promise<void> {
    let response: Response | undefined;
    try {
      response = await this.fetchWithTimeout(resolveUrl(), init);
      healthMetrics.setServiceHealth(
        name,
        response.ok ? 'healthy' : 'unhealthy',
        response.ok ? undefined : `HTTP ${response.status}`,
      );
    } catch (error) {
      healthMetrics.setServiceHealth(name, 'unhealthy', getErrorMessage(error));
    } finally {
      // A health check classifies the status only. The body is never read, and
      // the timeout controller is dropped as soon as `fetch` resolves, so an
      // unread body stays attached to a pooled socket: four checks per minute
      // (`/models` on an aggregator is tens of KB) leaked one connection each.
      // Cancel rather than drain: the settle timer is gone by now, so draining a
      // body that never ends would hold the check (and its `inFlight` slot)
      // forever. Closing the connection costs one handshake per minute.
      await response?.body?.cancel().catch(() => undefined);
    }
  }

  private async pingJellyfin(baseUrl: string): Promise<void> {
    await this.pingHttp('jellyfin', () => endpoint(baseUrl, 'System/Info/Public'));
  }

  private async pingSeerr(baseUrl: string): Promise<void> {
    const apiKey = process.env.SEERR_API_KEY?.trim();
    if (!apiKey) {
      healthMetrics.setServiceHealth('seerr', 'unhealthy', 'SEERR_API_KEY is not configured');
      return;
    }
    await this.pingHttp('seerr', () => endpoint(baseUrl, 'status'), {
      headers: { 'X-Api-Key': apiKey },
    });
  }

  private async pingLLM(target: { key: string; baseUrl: string; apiKey: string }): Promise<void> {
    const headers: Record<string, string> = {};
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    await this.pingHttp(target.key, () => openAiModelsUrl(target.baseUrl), { headers });
  }

  private async pingYtDlp(): Promise<void> {
    const ytDlpPath = getYtDlpPath();
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(ytDlpPath, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        // Cleared once the child settles: the kill timer otherwise survived every
        // successful check for ten more seconds, holding this closure alive.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const settle = (): void => {
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
        };
        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        });
        child.on('close', (code) => {
          settle();
          if (code === 0) resolve();
          else reject(new Error(`exit code ${code}: ${stderr.trim() || stdout.trim()}`));
        });
        child.on('error', (error) => {
          settle();
          reject(new Error(`spawn failed: ${error.message}`));
        });
        timer = setTimeout(() => {
          settle();
          // `SIGTERM` alone let a probe that ignores it survive: the promise
          // rejected and the next tick spawned another child, so a wedged
          // `yt-dlp` accumulated one process (and its pipes) per minute for the
          // life of the bot. Escalate immediately and release the pipes, the way
          // `providers/process.ts` terminates tracked children.
          child.kill('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(new Error('timed out'));
        }, 10_000);
        timer.unref?.();
      });
      healthMetrics.setServiceHealth('yt-dlp', 'healthy');
    } catch (error) {
      healthMetrics.setServiceHealth('yt-dlp', 'unhealthy', getErrorMessage(error));
    }
  }
}

export const healthMonitor = new HealthMonitor();
