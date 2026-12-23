/**
 * @file src/admin/auth.ts
 * @description Authentication for the admin dashboard.
 *
 * The dashboard lives on the same port as webhook intake, so its auth is the one
 * thing standing between an unauthenticated request and the whole telemetry
 * surface. Design:
 *
 *  - one shared secret (reuses `METRICS_AUTH_TOKEN`, the token that already
 *    gates `/metrics`) — there are no user accounts, because this is a
 *    single-operator tool and accounts would multiply the attack surface
 *  - the secret is never placed in a cookie. The cookie holds an HMAC of the
 *    secret under a server-side session id, so a stolen cookie is useless
 *    without the secret and cannot be replayed as a bearer token
 *  - `HttpOnly` + `SameSite=Strict` + `Secure`, so script cannot read it and it
 *    is not sent on cross-site requests
 *  - every mutating request additionally requires a CSRF token bound to the
 *    session, because a cookie is sent automatically and a bearer token is not
 *  - login attempts are rate limited per IP
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { isUsableSharedSecret, readStringEnv } from '../config/runtime';
import { isLoopbackHost } from '../utils/netAddress';

export const ADMIN_SESSION_COOKIE = 'elastrax_admin';
export const ADMIN_CSRF_HEADER = 'x-admin-csrf';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;

export type AdminAuthConfig = {
  /** Shared secret; empty means the dashboard is disabled entirely. */
  secret: string;
  cookieSecure: boolean;
};

export function readAdminAuthConfig(env: NodeJS.ProcessEnv = process.env): AdminAuthConfig {
  return {
    secret: readStringEnv(env.METRICS_AUTH_TOKEN),
    // A `Secure` cookie cannot be sent over plain HTTP, which would lock the
    // operator out of a loopback-only deployment reached without TLS. So this is
    // opt-in: the dashboard is secure by default, and an operator serving it
    // over plain HTTP to localhost must say so explicitly.
    cookieSecure: !/^(1|true|yes|on)$/i.test(readStringEnv(env.ADMIN_COOKIE_INSECURE)),
  };
}

export function isAdminEnabled(config: AdminAuthConfig): boolean {
  return isUsableSharedSecret(config.secret);
}

function sign(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('base64url');
}

/**
 * Constant-time comparison that does not leak length through early exit.
 *
 * Both sides are hashed first, so the comparison always runs over two
 * fixed-size digests. Comparing the raw buffers leaked the secret's length
 * through the early return on a length mismatch — exactly the signal the
 * previous comment claimed to prevent.
 */
function safeEqual(a: string, b: string): boolean {
  const left = createHmac('sha256', 'elastrax-admin-compare').update(a).digest();
  const right = createHmac('sha256', 'elastrax-admin-compare').update(b).digest();
  return timingSafeEqual(left, right);
}

type Session = { id: string; csrf: string; expiresAt: number };

export class AdminAuth {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly config: AdminAuthConfig) {}

  /**
   * Whether the dashboard is enabled at all. Exposed so the router derives
   * enablement from this instance rather than re-reading the environment, which
   * would let an injected auth and the router disagree.
   */
  get isEnabled(): boolean {
    return isAdminEnabled(this.config);
  }

  /**
   * Whether the `Secure` cookie attribute is on by default.
   *
   * The router combines this with the transport of the individual request, so
   * a loopback deployment over plain HTTP is not locked out while a remote
   * deployment keeps the attribute.
   */
  get cookieSecureByDefault(): boolean {
    return this.config.cookieSecure;
  }

  /** The CSRF token to hand out alongside a freshly minted session cookie. */
  private issue(now: number): { cookieValue: string; csrf: string } {
    const id = randomBytes(24).toString('base64url');
    const csrf = randomBytes(24).toString('base64url');
    // Signed so a forged id cannot be presented as a session.
    const cookieValue = `${id}.${sign(this.config.secret, id)}`;
    this.sessions.set(id, { id, csrf, expiresAt: now + SESSION_TTL_MS });
    // Bounded: evict the oldest so a login flood cannot grow this without limit.
    while (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next();
      if (oldest.done) break;
      this.sessions.delete(oldest.value);
    }
    return { cookieValue, csrf };
  }

  /** Verify a presented secret and mint a session. Returns null when invalid. */
  login(presented: string | null, now = Date.now()): { cookieValue: string; csrf: string } | null {
    if (!isAdminEnabled(this.config) || !presented) return null;
    if (!safeEqual(presented, this.config.secret)) return null;
    this.prune(now);
    return this.issue(now);
  }

  private prune(now: number): void {
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
  }

  /** Validate a session cookie and return its CSRF token. */
  verify(cookieValue: string | null, now = Date.now()): { csrf: string } | null {
    if (!isAdminEnabled(this.config) || !cookieValue) return null;
    const separator = cookieValue.lastIndexOf('.');
    if (separator <= 0) return null;
    const id = cookieValue.slice(0, separator);
    const signature = cookieValue.slice(separator + 1);
    if (!safeEqual(signature, sign(this.config.secret, id))) return null;
    const session = this.sessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(id);
      return null;
    }
    return { csrf: session.csrf };
  }

  /**
   * Same check against a session the caller already verified.
   *
   * This replaced a `verifyCsrf(cookie, token)` entry point that re-ran the whole
   * cookie HMAC and session lookup on every mutating request, immediately after
   * the route had done exactly that. The route now resolves the session once and
   * calls this; the cookie-reading variant had no remaining caller and was
   * removed with it.
   */
  verifyCsrfFor(session: { csrf: string }, presented: string | null): boolean {
    if (!presented) return false;
    return safeEqual(session.csrf, presented);
  }

  logout(cookieValue: string | null): void {
    if (!cookieValue) return;
    const separator = cookieValue.lastIndexOf('.');
    if (separator <= 0) return;
    const id = cookieValue.slice(0, separator);
    const signature = cookieValue.slice(separator + 1);
    // Only delete a session whose cookie signature is valid, so a malformed
    // or attacker-supplied cookie id cannot invalidate a real session.
    if (!safeEqual(signature, sign(this.config.secret, id))) return;
    this.sessions.delete(id);
  }

  /**
   * Build the session cookie.
   *
   * `secure` lets the caller downgrade the `Secure` attribute for a request
   * that arrived over plain HTTP on loopback. A browser silently refuses to
   * store a `Secure` cookie over plain HTTP, so a loopback-only deployment
   * could never keep a session — the operator would sign in, the cookie would
   * be dropped, and every subsequent request would come back 401. Remote
   * deployments keep the attribute.
   */
  buildCookie(cookieValue: string, secure: boolean = this.config.cookieSecure): string {
    // The session TTL is a constant, so the cookie's Max-Age is that TTL. It is
    // deliberately not derived from the current time: doing so produced Max-Age=0
    // and a browser would drop the session on the very next request. A live
    // smoke test caught this, not the unit tests, because they carried the
    // cookie by hand instead of through a cookie jar.
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    const parts = [
      `${ADMIN_SESSION_COOKIE}=${cookieValue}`,
      'Path=/admin',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAge}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  clearCookie(): string {
    return `${ADMIN_SESSION_COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
}

/**
 * Hostname from a `Host`/`host:port` value.
 *
 * IPv6 authorities are bracketed (`[::1]:3500`); `URL` parses both forms and
 * strips the port, while a bare `split(':')` mangles the v6 case.
 */
function hostnameOf(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  try {
    return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/**
 * Whether the session cookie should carry the `Secure` attribute.
 *
 * A browser refuses to store a `Secure` cookie that arrives over plain HTTP,
 * so the attribute can only be set when the request really is secure (direct
 * TLS, or a proxy that says so) — or when the operator explicitly opted out
 * with `ADMIN_COOKIE_INSECURE`.
 *
 * The one exception is loopback over plain HTTP: that is the standard local
 * deployment, and demanding TLS there locked the operator out of the
 * dashboard entirely.
 */
export function shouldUseSecureCookie(
  req: Request,
  url: URL,
  secureByDefault: boolean,
): boolean {
  if (!secureByDefault) return false;
  const forwarded = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwarded === 'https') return true;
  if (url.protocol === 'https:') return true;
  // Parse the Host header instead of splitting on ':': for `[::1]:3500` the split
  // produced "[" and the loopback exception never applied, so the dashboard
  // issued a Secure cookie over plain HTTP and the browser dropped it.
  const host = hostnameOf(req.headers.get('host')) ?? hostnameOf(url.host) ?? '';
  return !isLoopbackHost(host);
}

/** Per-IP token bucket for login attempts. */
export class LoginThrottle {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  /** Upper bound on tracked IPs, so a distributed flood cannot grow the map. */
  private static readonly MAX_BUCKETS = 10_000;
  /**
   * When the map was last swept. `prune` walks every tracked IP, so running it
   * on *every* unauthenticated login POST (what the route used to do before
   * `attempt`) turned a filled table into a 10 000-iteration loop on the event
   * loop that also serves messages — cheap amplification for an attacker. One
   * sweep per window is all the map needs.
   */
  private lastPruneAt = 0;

  constructor(
    private readonly limit = 5,
    private readonly windowMs = 60_000,
  ) {}

  /** Returns true when the attempt is allowed (and records it). */
  attempt(ip: string, now = Date.now()): boolean {
    if (!this.isAllowed(ip, now)) return false;
    this.recordFailure(ip, now);
    return true;
  }

  /**
   * Whether another attempt would be accepted, without recording one.
   *
   * The login route used to call `attempt` *before* verifying the token, so a
   * correct login charged the bucket too: two typos plus a success consumed
   * three of the five slots, and a correct login from a limited IP was refused
   * before it could be checked.
   */
  isAllowed(ip: string, now = Date.now()): boolean {
    // Sweep at most once per window instead of on every request: an expired
    // bucket is harmless until the map needs room or a fresh IP arrives.
    if (this.buckets.size > 1000 && now - this.lastPruneAt >= this.windowMs) this.prune(now);
    const bucket = this.buckets.get(ip);
    if (!bucket || bucket.resetAt <= now) return true;
    return bucket.count < this.limit;
  }

  /** Record one failed attempt, arming the window when it is the first. */
  recordFailure(ip: string, now = Date.now()): void {
    const bucket = this.buckets.get(ip);
    if (!bucket || bucket.resetAt <= now) {
      // Hard cap. Pruning only removes *expired* buckets, so a flood of distinct
      // source IPs inside one window could still grow the map without bound.
      // Evict the oldest insertion (entry order matches window order, since the
      // window length is fixed) rather than refuse: refusing would lock the real
      // operator out because a stranger filled the table.
      if (!bucket && this.buckets.size >= LoginThrottle.MAX_BUCKETS) {
        const oldest = this.buckets.keys().next();
        if (!oldest.done) this.buckets.delete(oldest.value);
      }
      // Delete first: `Map.set` on an existing key keeps its original insertion
      // position, so a re-armed bucket did not move to the tail and insertion
      // order stopped tracking recency. A currently limited IP could then be the
      // "oldest" entry and be evicted with a fresh budget.
      this.buckets.delete(ip);
      this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
      return;
    }
    bucket.count += 1;
  }

  /** Forget an IP's failures, e.g. after a successful login. */
  reset(ip: string): void {
    this.buckets.delete(ip);
  }

  /** Seconds until `ip` may try again; 0 when it is not limited. */
  retryAfterSeconds(ip: string, now = Date.now()): number {
    if (this.isAllowed(ip, now)) return 0;
    const resetAt = this.buckets.get(ip)?.resetAt ?? now + this.windowMs;
    return Math.max(1, Math.ceil((resetAt - now) / 1000));
  }

  get size(): number {
    return this.buckets.size;
  }

  prune(now = Date.now()): void {
    this.lastPruneAt = now;
    for (const [ip, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(ip);
    }
  }
}

/**
 * Reject cross-origin mutations.
 *
 * The session cookie is `SameSite=Strict`, which already blocks most cross-site
 * delivery, but an explicit origin check means a browser that ignores the cookie
 * policy still cannot drive a mutation.
 *
 * The comparison is case-insensitive because a host is case-insensitive, and
 * `new URL(...).host` lower-cases while a raw `Host` header may not.
 */
export function isSameOrigin(req: Request, expectedHost: string | readonly string[] | null): boolean {
  const origin = req.headers.get('origin');
  // A missing Origin is a non-browser client (curl, the test suite) which cannot
  // be a CSRF vector; the cookie+CSRF pair still applies.
  if (!origin) return true;
  const expected = typeof expectedHost === 'string' ? [expectedHost] : expectedHost ?? [];
  if (expected.length === 0) return false;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  return expected.some(candidate => candidate.toLowerCase() === host);
}
