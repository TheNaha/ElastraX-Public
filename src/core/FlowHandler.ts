import { AsyncLocalStorage } from 'node:async_hooks';
import { MessageContext } from './MessageContext';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { toRoomKey, isRoomKeyFor } from '../core/roomKeyFormat';
import { withCancellableTimeout } from '../utils/withTimeout';
import { t } from '../utils/i18n';
import { CANCEL_COMMANDS } from './constants';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { flowSessions } from '../db/schema';

const log = logger.child({ module: 'FlowHandler' });
/** Bound on a flow notice reply; a hung provider must not hold the session lock. */
const FLOW_NOTIFY_TIMEOUT_MS = 10_000;

type SessionValue = string | number | boolean | null | SessionValue[] | { [key: string]: SessionValue };
type SessionData = Record<string, SessionValue>;

export interface FlowSession {
  flow: string;
  step: string;
  data: SessionData;
  expiresAt: number;
  roomId?: string;
  platform?: string;
  version?: number;
}

export interface UserSession {
  activeFlow: string | null;
  flows: Record<string, FlowSession>;
  version?: number;
  roomId?: string;
  platform?: string;
}

export interface ActiveFlowEntry {
  flowId: string;
  flow: FlowSession;
}

export type FlowProcessor = (ctx: MessageContext, activeFlowData: FlowSession, flowId: string) => Promise<void>;

type SessionLock = Promise<void>;

/** Consecutive failures of one flow step before its session is released. */
const MAX_STEP_FAILURES = 3;
/** Upper bound on failure counters, so abandoned sessions cannot grow the map. */
const MAX_TRACKED_STEP_FAILURES = 5_000;

export class FlowVersionConflictError extends Error {
  readonly expected: number | undefined;
  readonly actual: number | undefined;

  constructor(expected: number | undefined, actual: number | undefined) {
    super('Flow session was modified by another worker');
    this.name = 'FlowVersionConflictError';
    this.expected = expected;
    this.actual = actual;
  }
}

export class FlowHandler {
  private static flows: Record<string, FlowProcessor> = {};
  private static dbLoaded = false;
  private static initPromise: Promise<void> | null = null;
  private static locks = new Map<string, SessionLock>();
  private static memorySessions = new Map<string, UserSession>();
  private static sessionCreationTime = new Map<string, number>();
  private static sessionCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private static lockContext = new AsyncLocalStorage<Set<string>>();
  /** Processor failures per (session, flow), reset by any successful return. */
  private static stepFailures = new Map<string, number>();

  static register(flowName: string, processor: FlowProcessor): void {
    if (!flowName) throw new Error('Flow name is required.');
    // A non-function processor used to register nothing silently, so a renamed
    // export left the flow registered-less and the next message cleared the
    // user's live session ("No processor registered"). Fail loud instead.
    if (typeof processor !== 'function') throw new TypeError(`Flow processor for "${flowName}" is not a function.`);
    this.flows[flowName] = processor;
    logger.debug({ flowName }, '[FlowHandler] Registered flow processor');
  }

  private static hasFlows(flows: Record<string, FlowSession>): boolean {
    return Object.keys(flows).length > 0;
  }

  private static selectFallbackActiveFlow(session: UserSession): void {
    if (session.activeFlow && session.flows[session.activeFlow]) return;
    const last = Object.keys(session.flows).at(-1);
    session.activeFlow = last ?? null;
  }

  private static pruneExpiredFlows(session: UserSession, now = Date.now()): boolean {
    let changed = false;
    for (const [flowId, flow] of Object.entries(session.flows)) {
      if (!flow || !Number.isFinite(flow.expiresAt) || now > flow.expiresAt) {
        delete session.flows[flowId];
        if (session.activeFlow === flowId) session.activeFlow = null;
        changed = true;
      }
    }
    this.selectFallbackActiveFlow(session);
    return changed;
  }

  static initialize(): Promise<void> {
    if (this.dbLoaded) return Promise.resolve();
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initializeInternal().finally(() => {
      this.dbLoaded = true;
      this.initPromise = null;
    });
    // Run periodic cleanup of memory sessions (24h TTL) only after a successful init.
    void this.initPromise.then(() => this._startPeriodicSessionCleanup()).catch((err) => {
      log.warn({ err }, 'Periodic session cleanup failed to start');
    });
    return this.initPromise;
  }

  private static async initializeInternal(): Promise<void> {
    try {
      const query = db.select().from(flowSessions) as unknown as { all?: () => Promise<typeof flowSessions.$inferSelect[]> } & PromiseLike<typeof flowSessions.$inferSelect[]>;
      const rawRows = typeof query.all === 'function' ? await query.all() : await query;
      const rows = Array.isArray(rawRows) ? rawRows : [];
      const now = Date.now();
      let pruned = 0;
      for (const row of rows) {
        try {
          // Sweep under the row's own lock with a re-read, like `pruneAllExpired`:
          // the boot read ran unlocked, so a concurrent `setSession` could have
          // written a newer copy that this stale pruned copy would overwrite.
          // The malformed-row delete also runs under this lock: collecting ids
          // here and batch-deleting after the loop could remove a row
          // re-created by a `setSession` in between.
          await this.withLock(row.id, async () => {
            const latestRows = await db.select().from(flowSessions).where(eq(flowSessions.id, row.id));
            const latestRow = Array.isArray(latestRows) ? latestRows[0] : undefined;
            if (!latestRow) return;
            let session: UserSession;
            try {
              session = JSON.parse(latestRow.data) as UserSession;
              if (!session || typeof session !== 'object' || !session.flows || typeof session.flows !== 'object' || Array.isArray(session.flows)) throw new Error('invalid flow session');
            } catch {
              await this.safeDeleteSession(row.id, 'Malformed session deletion failed');
              this.memorySessions.delete(row.id);
              pruned += 1;
              return;
            }
            const changed = this.pruneExpiredFlows(session, now);
            if (changed && !this.hasFlows(session.flows)) {
              // Delete under the same lock so a row re-created between the boot
              // read and this delete cannot be removed mid-flow.
              await this.safeDeleteSession(row.id, 'Expired session deletion failed');
              this.memorySessions.delete(row.id);
              pruned += 1;
            } else if (changed) {
              await db.update(flowSessions).set({ data: JSON.stringify(session), updated_at: new Date() }).where(eq(flowSessions.id, row.id)).run();
            }
          });
        } catch (error: unknown) {
          // A transient lock/read failure: leave the row for the next sweep
          // rather than deleting it unlocked.
          logger.warn({ err: error, key: row.id }, '[FlowHandler] Boot sweep failed for a session row');
        }
      }
      // Also clean up process-local memory sessions that have no DB counterpart
      this._cleanupLocalSessions(now);
      logger.debug({ expiredPruned: pruned }, '[FlowHandler] Initialized and pruned sessions');
    } catch (error: unknown) {
      logger.warn({ err: error }, '[FlowHandler] Failed to initialize from DB (non-fatal)');
    }
  }

  private static _cleanupLocalSessions(now: number): void {
    // Remove memory sessions older than 24 hours with no DB counterpart
    const TTL_MS = 24 * 60 * 60 * 1000;
    for (const [key, creationTime] of this.sessionCreationTime) {
      if (now - creationTime > TTL_MS) {
        this.memorySessions.delete(key);
        this.sessionCreationTime.delete(key);
      }
    }
    // Also prune expired flows from remaining sessions
    for (const [key, session] of this.memorySessions) {
      const changed = this.pruneExpiredFlows(session, now);
      if (changed) {
        this.memorySessions.set(key, session);
      }
    }
  }

  private static _startPeriodicSessionCleanup(): void {
    // Clean up memory sessions every hour (3600000 ms)
    const CLEANUP_INTERVAL_MS = 3_600_000;
    // Shares the one-shot sweep's body so the TTL and pruning rules cannot
    // drift apart between boot and the periodic run.
    const cleanup = () => this._cleanupLocalSessions(Date.now());
    if (this.sessionCleanupTimer !== null) {
      clearInterval(this.sessionCleanupTimer);
    }
    this.sessionCleanupTimer = globalThis.setInterval(cleanup, CLEANUP_INTERVAL_MS);
    // Every other interval in the codebase unrefs itself. Without this one, an
    // idle process could not exit on its own and `bun test` kept the loop open.
    this.sessionCleanupTimer.unref?.();
  }

  private static sessionKey(userId: string, platform: string, roomId?: string): string {
    return `${platform}:${roomId ?? '*'}:${userId}`;
  }

  private static async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const held = this.lockContext.getStore();
    if (held?.has(key)) {
      return task();
    }
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => gate, () => gate);
    this.locks.set(key, queued);
    try {
      await previous;
    } catch {
      // A predecessor's failure must not block this caller or leak the lock.
    }
    try {
      const nextHeld = new Set(held ?? []);
      nextHeld.add(key);
      return await this.lockContext.run(nextHeld, task);
    } finally {
      release();
      if (this.locks.get(key) === queued) this.locks.delete(key);
    }
  }

  private static async readSession(key: string): Promise<UserSession | null> {
    try {
      const rows = await db.select().from(flowSessions).where(eq(flowSessions.id, key));
      const list = Array.isArray(rows) ? rows : [];
      if (list.length === 0) return this.memorySessions.get(key) ?? null;
      try {
        const session = JSON.parse(list[0].data) as UserSession;
        if (!session || typeof session !== 'object' || !session.flows || typeof session.flows !== 'object' || Array.isArray(session.flows)) throw new Error('invalid flow session');
        this.memorySessions.set(key, session);
        this.sessionCreationTime.set(key, Date.now());
        return session;
      } catch {
        await db.delete(flowSessions).where(eq(flowSessions.id, key)).run();
        return null;
      }
    } catch (error: unknown) {
      logger.warn({ err: error, key }, '[FlowHandler] Session read failed; using process-local fallback');
      return this.memorySessions.get(key) ?? null;
    }
  }

  private static async writeSession(key: string, session: UserSession): Promise<void> {
    session.version = (session.version ?? 0) + 1;
    for (const flow of Object.values(session.flows)) flow.version = session.version;
    this.memorySessions.set(key, session);
    this.sessionCreationTime.set(key, Date.now());
    const serialized = JSON.stringify(session);
    try {
    const roomKey = session.roomId && session.platform
      ? (isRoomKeyFor(session.roomId, session.platform) ? session.roomId : toRoomKey(session.platform, session.roomId))
      : null;
    const roomKeyColumn = (flowSessions as unknown as { roomKey?: unknown }).roomKey;
    const values = {
      id: key,
      data: serialized,
      updated_at: new Date(),
      ...(roomKeyColumn && roomKey ? { roomKey } : {}),
    };
    const builder = (db.insert(flowSessions) as unknown as {
      values: (values: unknown) => {
        onConflictDoUpdate?: (options: unknown) => { run?: () => Promise<unknown> } | Promise<unknown>;
        run?: () => Promise<unknown>;
        then?: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise<unknown>;
        onConflictDoNothing?: () => Promise<unknown>;
      };
    }).values(values);
    const upsert = builder.onConflictDoUpdate;
    if (typeof upsert === 'function') {
      // The conflict branch must write `room_key` too. It only wrote data and
      // updated_at, so a session that `setSessionInternal` bound to room X stayed
      // `room_key IS NULL` while its JSON said otherwise, and the room-key
      // coverage report permanently under-counted it.
      const updateSet = roomKeyColumn && roomKey
        ? { data: serialized, updated_at: new Date(), roomKey }
        : { data: serialized, updated_at: new Date() };
      const result = upsert.call(builder, { target: flowSessions.id, set: updateSet });
      if (result && typeof (result as { run?: unknown }).run === 'function') await (result as { run: () => Promise<unknown> }).run();
      else await result;
      return;
    }
    if (typeof builder.run === 'function') {
      await builder.run();
      return;
    }
    if (typeof builder.then === 'function') {
      await (builder as unknown as PromiseLike<unknown>);
      return;
    }
    if (typeof builder.onConflictDoNothing === 'function') await builder.onConflictDoNothing();
    } catch (error: unknown) {
      logger.warn({ err: error, key }, '[FlowHandler] Session persistence failed; retaining process-local session');
    }
  }

  private static async setSessionInternal(userId: string, flowId: string, flowData: Omit<FlowSession, 'expiresAt'>, platform: string, ttlSeconds: number, roomId?: string, expectedVersion?: number): Promise<void> {
    if (!userId?.trim() || !flowId?.trim() || !platform?.trim()) throw new Error('Flow session identity is required.');
    await this.initialize();
    const key = this.sessionKey(userId, platform, roomId);
    return this.withLock(key, async () => {
      const existing = await this.readSession(key);
      if (expectedVersion !== undefined && (existing?.version ?? 0) !== expectedVersion) throw new FlowVersionConflictError(expectedVersion, existing?.version);
      const session: UserSession = existing ?? { activeFlow: null, flows: {}, version: 0 };
      const boundRoom = [roomId, flowData.roomId, typeof flowData.data.chatId === 'string' ? flowData.data.chatId : undefined]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      const ttl = Number.isFinite(ttlSeconds) ? Math.min(Math.max(1, ttlSeconds), 86_400) : 300;
      const next: FlowSession = {
        ...flowData,
        roomId: boundRoom,
        platform,
        expiresAt: Date.now() + ttl * 1000,
      };
      session.flows[flowId] = next;
      session.activeFlow = flowId;
      session.roomId = boundRoom ?? session.roomId;
      session.platform = platform;
      this.pruneExpiredFlows(session);
      await this.writeSession(key, session);
      logger.debug({ userId, flowId, roomId: boundRoom }, '[FlowHandler] Flow session updated');
    });
  }

  static setSession(userId: string, flowId: string, flowData: Omit<FlowSession, 'expiresAt'>, platform = 'whatsapp', ttlSeconds = 300, roomId?: string, expectedVersion?: number): Promise<void> {
    return this.setSessionInternal(userId, flowId, flowData, platform, ttlSeconds, roomId, expectedVersion);
  }

  private static async getSessionInternal(userId: string, platform: string, roomId?: string): Promise<UserSession | null> {
    await this.initialize();
    const key = this.sessionKey(userId, platform, roomId);
    let storageKey = key;
    let session = await this.readSession(key);
    if (!session && roomId) {
      storageKey = this.sessionKey(userId, platform);
      // The fallback read used to run outside the base key's lock: two rooms
      // sharing a base-keyed session both reached their processors holding only
      // their own room locks and mutated the same FlowSession object. Read (and
      // the changed-path write below) under the base lock; callers that already
      // hold the room lock take room → base, the same order everywhere else.
      session = await this.withLock(storageKey, async () => this.readSession(storageKey));
    }
    if (!session) return null;
    if (roomId && session.roomId && session.roomId !== roomId) return null;
    const changed = this.pruneExpiredFlows(session);
    if (changed) {
      // Re-read and write back under the lock. This used to write the value it
      // had read *outside* the lock, so a concurrent `setSession` on the same
      // base key (another room for this user) could be overwritten by a stale
      // copy — the delete branch below was already fixed the same way.
      return this.withLock(storageKey, async () => {
        const latest = await this.readSession(storageKey);
        if (!latest) return null;
        if (roomId && latest.roomId && latest.roomId !== roomId) return null;
        const stillChanged = this.pruneExpiredFlows(latest);
        if (!this.hasFlows(latest.flows)) {
          this.memorySessions.delete(storageKey);
          await FlowHandler.safeDeleteSession(storageKey, 'Expired session deletion failed');
          return null;
        }
        if (stillChanged) await this.writeSession(storageKey, latest);
        return latest;
      });
    }
    return session;
  }

  static hydrate(): Promise<void> {
    return this.initialize();
  }

  /**
   * Prune every expired flow session across the database. Used by a periodic
   * background job so abandoned sessions don't accumulate indefinitely.
   */
  static async pruneAllExpired(now = Date.now()): Promise<number> {
    await this.initialize();
    const rows = await db.select({ id: flowSessions.id }).from(flowSessions).all();
    let pruned = 0;
    for (const row of rows) {
      // Take the per-key lock and re-read inside it. The prune used to read every
      // row up front and then write unconditionally, so a flow a user started
      // between the read and the write was clobbered — and an empty stale read
      // could DELETE the freshly written session.
      await this.withLock(row.id, async () => {
        let current: { data: string } | undefined;
        try {
          current = await db.select({ data: flowSessions.data })
            .from(flowSessions)
            .where(eq(flowSessions.id, row.id))
            .all()[0];
        } catch (error) {
          logger.warn({ err: error, key: row.id }, '[FlowHandler] Expired-session sweep could not read a row');
          return;
        }
        if (!current) return;
        try {
          const session = JSON.parse(current.data) as UserSession;
          if (
            !session ||
            typeof session !== 'object' ||
            !session.flows ||
            typeof session.flows !== 'object' ||
            Array.isArray(session.flows)
          ) {
            await db.delete(flowSessions).where(eq(flowSessions.id, row.id)).run();
            this.memorySessions.delete(row.id);
            pruned++;
            return;
          }
          const changed = this.pruneExpiredFlows(session, now);
          if (changed && !this.hasFlows(session.flows)) {
            await db.delete(flowSessions).where(eq(flowSessions.id, row.id)).run();
            this.memorySessions.delete(row.id);
            pruned++;
          } else if (changed) {
            await db.update(flowSessions).set({ data: JSON.stringify(session), updated_at: new Date() }).where(eq(flowSessions.id, row.id)).run();
          }
        } catch {
          await db.delete(flowSessions).where(eq(flowSessions.id, row.id)).run();
          this.memorySessions.delete(row.id);
          pruned++;
        }
      }).catch(error => {
        logger.warn({ err: error, key: row.id }, '[FlowHandler] Expired-session sweep failed for a row');
      });
    }
    return pruned;
  }

  static getSessionAsync(userId: string, platform = 'whatsapp', roomId?: string): Promise<UserSession | null> {
    // Public unlocked readers used to race `writeSession`'s cache-before-insert
    // window and clobber a newer in-memory session with a stale DB re-read; run
    // under the room key's lock (re-entrant for callers that already hold it).
    const key = this.sessionKey(userId, platform, roomId);
    return this.withLock(key, () => this.getSessionInternal(userId, platform, roomId));
  }

  static getSession(_userId: string, _platform = 'whatsapp'): UserSession | null {
    throw new Error('[FlowHandler.getSession is deprecated] Use async FlowHandler.getActiveFlow(userId, platform) instead.');
  }

  static async getActiveFlow(userId: string, platform = 'whatsapp', roomId?: string): Promise<ActiveFlowEntry | null> {
    const lockKey = this.sessionKey(userId, platform, roomId);
    return this.withLock(lockKey, async () => this.getActiveFlowLocked(userId, platform, roomId));
  }

  private static async getActiveFlowLocked(userId: string, platform: string, roomId: string | undefined): Promise<ActiveFlowEntry | null> {
    const session = await this.getSessionInternal(userId, platform, roomId);
    if (!session) return null;
    this.selectFallbackActiveFlow(session);
    if (!session.activeFlow || !session.flows[session.activeFlow]) return null;
    const flow = session.flows[session.activeFlow];
    if (flow.platform && flow.platform !== platform) return null;
    if (roomId && flow.roomId && flow.roomId !== roomId) return null;
    if (roomId && !flow.roomId && typeof flow.data.chatId === 'string' && flow.data.chatId !== roomId) return null;
    return { flowId: session.activeFlow, flow };
  }

  private static async clearSessionInternal(userId: string, flowId: string, platform: string, roomId?: string, expectedVersion?: number): Promise<void> {
    if (!userId?.trim() || !flowId?.trim() || !platform?.trim()) return;
    await this.initialize();
    const key = this.sessionKey(userId, platform, roomId);
    const baseKey = roomId ? this.sessionKey(userId, platform) : null;
    const clearWithinLock = async (): Promise<void> => {
      let session = await this.readSession(key);
      let storageKey = key;
      if (!session && roomId) {
        storageKey = this.sessionKey(userId, platform);
        session = await this.readSession(storageKey);
      }
      if (!session || !session.flows[flowId]) return;
      if (expectedVersion !== undefined && (session.version ?? 0) !== expectedVersion) throw new FlowVersionConflictError(expectedVersion, session.version);
      delete session.flows[flowId];
      if (session.activeFlow === flowId) this.selectFallbackActiveFlow(session);
      if (!this.hasFlows(session.flows)) {
        this.memorySessions.delete(storageKey);
        await FlowHandler.safeDeleteSession(storageKey, 'Session deletion failed; cleared process-local session');
      } else await this.writeSession(storageKey, session);
      logger.debug({ userId, flowId }, '[FlowHandler] Flow session cleared');
    };
    await this.withLock(key, async () => {
      // A fallback (base-keyed) session is stored under a different key, so the
      // room-key lock alone let a concurrent `setSession` on the base key land
      // between this read and write. Both are taken room → base, the same order
      // `getSessionInternal` uses.
      if (baseKey && baseKey !== key) await this.withLock(baseKey, clearWithinLock);
      else await clearWithinLock();
    });
  }

  /**
   * Delete a flow session row. Failures are logged but never propagated: the
   * process-local session has already been cleared, so a DB delete failure should
   * not mask the caller's success.
   *
   * Awaited by its caller (inside the session lock). Fire-and-forget let the
   * delete land *after* the lock was released: a `setSession` that started in
   * between re-read the not-yet-deleted row, wrote a new one, and the pending
   * delete then removed it — memory and database diverged.
   */
  private static async safeDeleteSession(key: string, reason: string): Promise<void> {
    try {
      await db.delete(flowSessions).where(eq(flowSessions.id, key)).run();
    } catch (error: unknown) {
      logger.warn({ err: error, key }, `[FlowHandler] ${reason}`);
    }
  }

  static clearSession(
    userId: string,
    flowId: string,
    platform = 'whatsapp',
    roomIdOrVersion?: string | number,
    expectedVersion?: number,
  ): Promise<void> {
    const roomId = typeof roomIdOrVersion === 'string' ? roomIdOrVersion : undefined;
    const version = typeof roomIdOrVersion === 'number' ? roomIdOrVersion : expectedVersion;
    return this.clearSessionInternal(userId, flowId, platform, roomId, version);
  }

  private static flowBelongsToContext(flow: FlowSession, ctx: MessageContext): boolean {
    if (flow.platform && flow.platform !== ctx.platform) return false;
    if (flow.roomId && flow.roomId !== ctx.chatId) return false;
    const legacyRoom = typeof flow.data.chatId === 'string' ? flow.data.chatId : undefined;
    if (legacyRoom && legacyRoom !== ctx.chatId) return false;
    if (!flow.roomId && ctx.isGroup) return false;
    return true;
  }

  /** Notify without letting a provider failure skip the bookkeeping that must
   * follow (failure counting, session clearing). Bounded: this runs inside the
   * per-session lock, so a provider that never settles would stall every
   * following flow message from that user. No caller signal here on purpose —
   * an aborted turn should still get its flow notice (bounded by the timeout). */
  static async notify(ctx: MessageContext, text: string): Promise<void> {
    try {
      await withCancellableTimeout(() => ctx.reply(text), FLOW_NOTIFY_TIMEOUT_MS, 'flow notification');
    } catch (error: unknown) {
      logger.warn({ err: getErrorMessage(error), senderId: ctx.senderId, platform: ctx.platform }, '[FlowHandler] Flow notification reply failed');
    }
  }

  static async handle(ctx: MessageContext): Promise<boolean> {
    const key = this.sessionKey(ctx.senderId, ctx.platform, ctx.chatId);
    return this.withLock(key, async () => {
      const activeFlow = await this.getActiveFlow(ctx.senderId, ctx.platform, ctx.chatId);
      if (!activeFlow) return false;
      const { flowId, flow } = activeFlow;
      if (!this.flowBelongsToContext(flow, ctx)) {
        // Notify before clearing: a failed reply used to leave the session gone and
        // the user's step text processed as a brand-new message, while the inbox
        // retried a turn whose flow state no longer existed. The riskier call
        // (network) now runs while the state can still be retried.
        await this.notify(ctx, t(ctx.language, 'flow.stale_cleared'));
        await this.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
        return true;
      }
      const flowProcessor = this.flows[flow.flow];
      if (!flowProcessor) {
        logger.warn({ flow: flow.flow, senderId: ctx.senderId, platform: ctx.platform }, '[FlowHandler] No processor registered for active flow; session cleared');
        await this.notify(ctx, t(ctx.language, 'flow.stale_cleared'));
        await this.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
        return true;
      }
      const normalized = ctx.text.trim().toLowerCase();
      if (normalized.startsWith('/')) {
        // The command token decides, so `/cancel now` (or a variant with
        // arguments) still escapes; the old exact equality left the user trapped
        // with only the in-progress warning.
        const commandToken = normalized.split(/\s+/)[0] ?? '';
        if (CANCEL_COMMANDS.some((command) => command.toLowerCase() === commandToken)) {
          // `.catch` like every other reaction call site: a provider rejecting the
          // reaction used to escape `handle()` before the reply and before
          // `clearSession`, so the user was told "internal error" and stayed
          // trapped in the flow they had just cancelled.
          await ctx.react?.('✅').catch((error: unknown) => {
            logger.warn({ err: getErrorMessage(error), senderId: ctx.senderId }, '[FlowHandler] Cancel reaction failed');
          });
          await this.notify(ctx, t(ctx.language, 'flow.cancelled'));
          await this.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
          return true;
        }
        await this.notify(ctx, t(ctx.language, 'flow.in_progress_warning', { cmd: ctx.text.trim() }));
        return true;
      }
      // Counted per (session, flow) across steps, not per step: a flow whose
      // steps each fail twice in turn never reached the per-step counter's
      // release, and kept the session until TTL expiry. Any successful processor
      // return resets the count.
      const failureKey = `${key}:${flowId}`;
      try {
        await flowProcessor(ctx, flow, flowId);
        // A step that got past the failure is not failing any more.
        this.stepFailures.delete(failureKey);
        return true;
      } catch (error: unknown) {
        const message = getErrorMessage(error, 'unknown error');
        logger.error({ err: error, flow: flow.flow }, `[FlowHandler] Error in flow: ${flow.flow}`);
        await this.notify(ctx, t(ctx.language, 'flow.error', { msg: message }));
        // A step that keeps throwing used to swallow every later message into the
        // same failure until the TTL expired, leaving `/cancel` as the only way
        // out. The first failure still keeps the session so a transient error can
        // be retried, but failures that add up release it.
        const failures = (this.stepFailures.get(failureKey) ?? 0) + 1;
        if (failures >= MAX_STEP_FAILURES) {
          this.stepFailures.delete(failureKey);
          try {
            await this.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
          } catch (clearError: unknown) {
            logger.warn({ err: clearError, flow: flow.flow }, '[FlowHandler] Failed to clear a repeatedly failing flow');
          }
        } else {
          if (this.stepFailures.size >= MAX_TRACKED_STEP_FAILURES) this.stepFailures.clear();
          this.stepFailures.set(failureKey, failures);
        }
        return true;
      }
    });
  }
}
