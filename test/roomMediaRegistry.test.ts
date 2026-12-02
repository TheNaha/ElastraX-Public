/**
 * test/roomMediaRegistry.test.ts
 *
 * Characterisation for the room media registry (V9.0):
 *  - insert + lookup by id / path, scoped to a room;
 *  - getRecentMedia newest-first, direction + mime-prefix filters;
 *  - the mime filter is a PREFIX match (B-01): 'application/' matches a
 *    'application/pdf' row, and LIKE metacharacters in the prefix are literal.
 *
 * Uses the per-worker temporary database provisioned by test/setup.ts; the real
 * data directory is never opened. Rows are removed in afterEach.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { db } from '../src/db/index';
import { roomMedia } from '../src/db/schema';
import {
  getMediaById,
  getMediaByPath,
  getRecentMedia,
  registerMedia,
} from '../src/db/roomMediaRegistry';

const createdRoomKeys: string[] = [];

function newRoomKey(): string {
  const key = `room:test:${randomUUID()}`;
  createdRoomKeys.push(key);
  return key;
}

afterEach(() => {
  while (createdRoomKeys.length > 0) {
    const roomKey = createdRoomKeys.pop()!;
    db.delete(roomMedia).where(eq(roomMedia.roomKey, roomKey)).run();
  }
});

describe('roomMediaRegistry', () => {
  test('registerMedia inserts a row retrievable by id and path within the room', () => {
    const roomKey = newRoomKey();
    const path = `/tmp/${randomUUID()}-doc.pdf`;
    const id = registerMedia({
      roomKey,
      direction: 'in',
      mimeType: 'application/pdf',
      path,
      size: 1234,
      senderId: 'user-1',
      providerMessageId: 'm-1',
    });

    const byId = getMediaById(id, roomKey);
    expect(byId?.id).toBe(id);
    expect(byId?.mimeType).toBe('application/pdf');
    expect(byId?.direction).toBe('in');

    const byPath = getMediaByPath(path, roomKey);
    expect(byPath?.id).toBe(id);

    // A different room cannot see the row.
    expect(getMediaById(id, 'room:test:other')).toBeNull();
  });

  test('getRecentMedia returns newest first and filters by direction', () => {
    const roomKey = newRoomKey();
    const older = registerMedia({ roomKey, direction: 'in', mimeType: 'image/png', path: '/tmp/a.png', size: 1, senderId: 'u' });
    const newer = registerMedia({ roomKey, direction: 'out', mimeType: 'image/png', path: '/tmp/b.png', size: 1, senderId: 'bot' });
    // Force a deterministic order (createdAt has second resolution in the schema).
    db.update(roomMedia).set({ createdAt: new Date(Date.now() - 10_000) }).where(eq(roomMedia.id, older)).run();
    db.update(roomMedia).set({ createdAt: new Date() }).where(eq(roomMedia.id, newer)).run();

    const all = getRecentMedia(roomKey, { limit: 10 });
    expect(all.map(r => r.id)).toEqual([newer, older]);

    const inbound = getRecentMedia(roomKey, { direction: 'in', limit: 10 });
    expect(inbound.map(r => r.id)).toEqual([older]);
  });

  test('mimeTypePrefix is a prefix match, not an exact match (B-01)', () => {
    const roomKey = newRoomKey();
    const pdf = registerMedia({ roomKey, direction: 'in', mimeType: 'application/pdf', path: '/tmp/x.pdf', size: 1, senderId: 'u' });
    registerMedia({ roomKey, direction: 'in', mimeType: 'image/png', path: '/tmp/x.png', size: 1, senderId: 'u' });

    // A family prefix must match the more specific stored type.
    const app = getRecentMedia(roomKey, { mimeTypePrefix: 'application/', limit: 10 });
    expect(app.map(r => r.id)).toEqual([pdf]);

    // The exact stored type still matches (backward compatible).
    const exact = getRecentMedia(roomKey, { mimeTypePrefix: 'application/pdf', limit: 10 });
    expect(exact.map(r => r.id)).toEqual([pdf]);

    // A prefix that matches nothing returns nothing.
    expect(getRecentMedia(roomKey, { mimeTypePrefix: 'video/', limit: 10 })).toEqual([]);
  });

  test('LIKE metacharacters in the prefix are treated literally', () => {
    const roomKey = newRoomKey();
    // A stored type containing a literal '%' — a raw LIKE would treat it as a wildcard.
    const literal = registerMedia({ roomKey, direction: 'in', mimeType: 'weird/%/type', path: '/tmp/w', size: 1, senderId: 'u' });
    registerMedia({ roomKey, direction: 'in', mimeType: 'weird/anything/type', path: '/tmp/n', size: 1, senderId: 'u' });

    const rows = getRecentMedia(roomKey, { mimeTypePrefix: 'weird/%/type', limit: 10 });
    expect(rows.map(r => r.id)).toEqual([literal]);
  });
});