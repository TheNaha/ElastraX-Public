/**
 * @file src/db/runtime.ts
 * @description Low-level SQL helpers for the durable messaging tables.
 *
 * The production inbox/outbox lives in `src/messaging/InboxService.ts` and
 * `src/messaging/OutboxService.ts`. This module retains only the single-instance
 * database lease and the immediate-transaction helper used by schema initialization,
 * room-key resolution, and outbox delivery. The second inbox/outbox implementation
 * that used to live here (with different claim/enqueue semantics) has been removed
 * to eliminate the duplicated state machine.
 */
import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { logger } from '../utils/logger';

export function tableExists(sqlite: Database, table: string): boolean {
  const row = sqlite
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(table);
  return row !== null;
}

export interface LeaseOptions {
  name: string;
  owner?: string;
  ttlMs?: number;
  now?: number;
}

export interface Lease {
  name: string;
  owner: string;
  expiresAt: number;
}

/**
 * The pid namespace the lease is written from, as far as this process can tell.
 *
 * A pid is only meaningful inside the namespace that produced it, so the owner
 * string records this alongside the pid: Docker gives every container its own
 * hostname (the container id) and its own pid namespace, while a bare-metal
 * deployment shares one hostname and one namespace. Leases are only reaped when
 * the recorded namespace is our own; see {@link reapDeadLease}.
 */
export function leaseOwnerNamespace(): string {
  const raw = process.env.HOSTNAME?.trim() || hostname();
  return raw.replace(/[^a-z0-9._-]/gi, '_').slice(0, 64) || 'unknown';
}

function defaultOwner(): string {
  return `${leaseOwnerNamespace()}:${process.pid}:${randomUUID()}`;
}

/**
 * Ensure the `database_leases` table exists.
 *
 * This mirrors the schema in migration `0021_database_safety.sql` and is kept
 * here as a defensive fallback for databases that have not yet been migrated
 * to 0021 (or for test databases that skip migrations). The `IF NOT EXISTS`
 * guard makes this idempotent: on a migrated database the exec is a no-op.
 *
 * Keep the two definitions in sync.
 */
const leaseTablesEnsured = new WeakMap<Database, boolean>();

export function ensureLeaseTable(sqlite: Database): void {
  if (leaseTablesEnsured.get(sqlite)) return;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS database_leases (
      name TEXT PRIMARY KEY NOT NULL,
      owner TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  leaseTablesEnsured.set(sqlite, true);
}

export function acquireDatabaseLease(sqlite: Database, options: LeaseOptions): Lease | null {
  ensureLeaseTable(sqlite);
  const now = options.now ?? Date.now();
  const owner = options.owner ?? defaultOwner();
  const ttlMs = Math.max(1_000, options.ttlMs ?? 30_000);
  const expiresAt = now + ttlMs;
  const result = sqlite
    .query<never, [string, string, number, number, number, string]>(
      `INSERT INTO database_leases (name, owner, expires_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         owner = excluded.owner,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at
       WHERE database_leases.expires_at <= ? OR database_leases.owner = ?`,
    )
    .run(options.name, owner, expiresAt, now, now, owner);
  if (Number(result.changes) !== 1) return null;
  return { name: options.name, owner, expiresAt };
}

export function renewDatabaseLease(
  sqlite: Database,
  lease: Lease,
  ttlMs = 30_000,
  now = Date.now(),
): Lease | null {
  const expiresAt = now + Math.max(1_000, ttlMs);
  const result = sqlite
    .query<never, [number, number, string, string, number]>(
      `UPDATE database_leases
       SET expires_at = ?, updated_at = ?
       WHERE name = ? AND owner = ? AND expires_at > ?`,
    )
    .run(expiresAt, now, lease.name, lease.owner, now);
  if (Number(result.changes) !== 1) return null;
  return { ...lease, expiresAt };
}

export function isDatabaseLeaseActive(
  sqlite: Database,
  name: string,
  now = Date.now(),
): boolean {
  ensureLeaseTable(sqlite);
  const row = sqlite
    .query<{ active: number }, [string, number]>(
      'SELECT 1 AS active FROM database_leases WHERE name = ? AND expires_at > ? LIMIT 1',
    )
    .get(name, now);
  return row !== null;
}

export function releaseDatabaseLease(sqlite: Database, lease: Lease): boolean {
  const result = sqlite
    .query<never, [string, string]>(
      'DELETE FROM database_leases WHERE name = ? AND owner = ?',
    )
    .run(lease.name, lease.owner);
  return Number(result.changes) === 1;
}

type LeaseOwnerIdentity = {
  /** Namespace the pid belongs to, or `null` for a legacy `<pid>:<uuid>` owner. */
  namespace: string | null;
  pid: number;
};

function parseLeaseOwner(owner: string): LeaseOwnerIdentity | null {
  const parts = owner.split(':');
  // Current format: `<namespace>:<pid>:<uuid>`. Legacy: `<pid>:<uuid>`.
  const pidPart = parts.length === 3 ? parts[1] : parts.length === 2 ? parts[0] : undefined;
  if (pidPart === undefined) return null;
  const pid = Number(pidPart);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { namespace: parts.length === 3 ? parts[0] || null : null, pid };
}

/**
 * Whether the process that took a lease may still be running.
 *
 * `process.kill(pid, 0)` performs the permission and existence checks without
 * sending a signal; `EPERM` means the process exists but belongs to someone
 * else. Anything that cannot be attributed to *this* pid namespace is treated as
 * alive: a pid from another container means nothing here, and only a lease this
 * module wrote in this namespace can be proven dead. That is deliberately
 * conservative — a lease from another replica is left to expire on its own.
 */
export function isLeaseOwnerAlive(
  owner: string,
  probe: (pid: number) => boolean = probePid,
  namespace: string = leaseOwnerNamespace(),
): boolean {
  const identity = parseLeaseOwner(owner);
  if (!identity) return true;
  if (identity.namespace === null || identity.namespace !== namespace) return true;
  return probe(identity.pid);
}

function probePid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Delete a lease whose owning process is gone.
 *
 * A lease outlives its owner after a SIGKILL or an OOM kill for the rest of its
 * TTL (300 s by default). The next boot then failed with "held by another
 * process" — indistinguishable from a genuine second writer — so a container
 * crash-looped until the TTL ran out. The database is a local file and the owner
 * records the pid that took the lease, so a dead owner is provable and its lease
 * is safe to reap. An unexpired lease with a live owner is left untouched.
 *
 * Returns whether a lease was removed.
 */
export function reapDeadLease(
  sqlite: Database,
  name: string,
  options: { now?: number; probe?: (pid: number) => boolean; namespace?: string } = {},
): boolean {
  ensureLeaseTable(sqlite);
  const row = sqlite
    .query<{ owner: string; expires_at: number }, [string]>(
      'SELECT owner, expires_at FROM database_leases WHERE name = ?',
    )
    .get(name);
  if (!row) return false;
  const now = options.now ?? Date.now();
  // An expired lease is already free; `acquireDatabaseLease` takes it itself.
  if (row.expires_at <= now) return false;
  if (isLeaseOwnerAlive(row.owner, options.probe, options.namespace)) return false;
  const result = sqlite
    .query<never, [string, string]>(
      'DELETE FROM database_leases WHERE name = ? AND owner = ?',
    )
    .run(name, row.owner);
  if (Number(result.changes) !== 1) return false;
  logger.warn(
    { lease: name, owner: row.owner, expiresAt: row.expires_at },
    '[DB] Reaped a lease left behind by a process that is no longer running',
  );
  return true;
}

export function withImmediateTransaction<T>(sqlite: Database, operation: () => T): T {
  if (sqlite.inTransaction) {
    // Nesting used to roll back the caller's outer transaction (the inner
    // BEGIN threw, the catch saw `active` and ROLLBACK'd). Refuse loudly
    // instead of unwinding someone else's transaction.
    throw new Error('withImmediateTransaction: already inside a transaction');
  }
  sqlite.exec('BEGIN IMMEDIATE');
  // Whether a transaction is still open. The promise branch rolls back itself,
  // and the catch below rolled back a second time — which throws "cannot
  // rollback - no transaction is active" and logged a warning that pointed at
  // the rollback instead of the caller's actual bug.
  let active = true;
  try {
    const result = operation();
    if (result instanceof Promise) {
      sqlite.exec('ROLLBACK');
      active = false;
      // The callback's promise is already running: it cannot be cancelled, so it
      // will keep executing after this rollback and any statement it reaches now
      // runs in autocommit. Observe it, otherwise a later rejection surfaces as
      // an unhandled rejection, which is fatal under Bun's default policy.
      void result.catch(() => undefined);
      throw new TypeError(
        'withImmediateTransaction: operation returned a Promise — the callback is synchronous. '
        + 'Use an async wrapper or restructure to avoid awaiting inside.',
      );
    }
    sqlite.exec('COMMIT');
    active = false;
    return result;
  } catch (error) {
    if (active) {
      try {
        sqlite.exec('ROLLBACK');
      } catch (rollbackError) {
        logger.warn({ err: rollbackError }, 'Rollback failed during transaction error handling');
      }
    }
    throw error;
  }
}
