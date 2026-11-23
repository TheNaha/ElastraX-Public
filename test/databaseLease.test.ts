/**
 * Leases outlive their owner after a SIGKILL, and an unexpired row blocked the
 * next boot for the whole TTL ("held by another process", indistinguishable from
 * a genuine second writer). These tests pin the reap rule: only a lease whose
 * recorded pid is provably gone is removed.
 */
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { rmSync } from 'node:fs';
import { acquireDatabaseLease, leaseOwnerNamespace, reapDeadLease } from '../src/db/runtime';
import { ensureDatabaseSchema, createDatabase } from '../src/db/index';

function leaseRow(sqlite: Database, name: string): { owner: string; expires_at: number } | null {
  return sqlite
    .query<{ owner: string; expires_at: number }, [string]>(
      'SELECT owner, expires_at FROM database_leases WHERE name = ?',
    )
    .get(name);
}

describe('database lease reaping', () => {
  test('removes an unexpired lease whose owner pid is gone', () => {
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: `${leaseOwnerNamespace()}:424242:abc`, ttlMs: 300_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', { now: 2_000, probe: () => false })).toBe(true);
    expect(leaseRow(sqlite, 'runtime')).toBeNull();
    sqlite.close();
  });

  test('keeps a lease whose owner is still alive', () => {
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: `${leaseOwnerNamespace()}:424242:abc`, ttlMs: 300_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', { now: 2_000, probe: () => true })).toBe(false);
    expect(leaseRow(sqlite, 'runtime')?.owner).toBe(`${leaseOwnerNamespace()}:424242:abc`);
    sqlite.close();
  });

  test('does not reap a lease written from another pid namespace', () => {
    // A pid is meaningless outside the namespace that produced it. Two containers
    // sharing one database volume must not treat each other's live lease as a
    // dead one; such a lease is left to expire on its own.
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: 'other-container:424242:abc', ttlMs: 300_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', {
      now: 2_000,
      namespace: 'this-container',
      probe: () => false,
    })).toBe(false);
    expect(leaseRow(sqlite, 'runtime')?.owner).toBe('other-container:424242:abc');
    sqlite.close();
  });

  test('keeps a legacy lease that records no namespace', () => {
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: '424242:abc', ttlMs: 300_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', { now: 2_000, probe: () => false })).toBe(false);
    expect(leaseRow(sqlite, 'runtime')?.owner).toBe('424242:abc');
    sqlite.close();
  });

  test('keeps a lease it cannot attribute to a pid', () => {
    // Only a lease this module wrote carries `<pid>:<uuid>`; anything else is
    // treated as live rather than guessed dead.
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: 'operator-job', ttlMs: 300_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', { now: 2_000, probe: () => false })).toBe(false);
    expect(leaseRow(sqlite, 'runtime')?.owner).toBe('operator-job');
    sqlite.close();
  });

  test('ignores an already-expired lease (acquire takes it itself)', () => {
    const sqlite = new Database(':memory:');
    acquireDatabaseLease(sqlite, { name: 'runtime', owner: `${leaseOwnerNamespace()}:424242:abc`, ttlMs: 1_000, now: 1_000 });

    expect(reapDeadLease(sqlite, 'runtime', { now: 5_000, probe: () => false })).toBe(false);
    expect(leaseRow(sqlite, 'runtime')?.owner).toBe(`${leaseOwnerNamespace()}:424242:abc`);
    sqlite.close();
  });

  test('a boot succeeds over a lease left by a process that has exited', async () => {
    const dir = join(tmpdir(), `elastrax-lease-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const path = join(dir, 'dead-lease.db');
    // Take the pid of a child that has already exited: its lease is the shape a
    // SIGKILL leaves behind.
    const child = Bun.spawnSync(['true']);
    const deadPid = child.pid;

    const first = createDatabase({ path });
    acquireDatabaseLease(first.sqlite, {
      name: 'elastrax:runtime',
      owner: `${leaseOwnerNamespace()}:${deadPid}:crashed`,
      ttlMs: 300_000,
    });
    first.close();

    const second = createDatabase({ path });
    try {
      await expect(ensureDatabaseSchema({ database: second })).resolves.toBeUndefined();
      const row = leaseRow(second.sqlite, 'elastrax:runtime');
      // The boot reaped the dead lease and took its own.
      expect(row?.owner).not.toBe(`${leaseOwnerNamespace()}:${deadPid}:crashed`);
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
