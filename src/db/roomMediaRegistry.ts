/**
 * @file src/db/roomMediaRegistry.ts
 * @description Room-scoped media registry. Writes and queries `room_media` rows.
 */

import { and, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { db } from './index';
import { roomMedia } from './schema';
import { getMediaRetentionHours } from '../config/runtime';
import { isMediaPathContained } from '../utils/mediaShared';
import { logger } from '../utils/logger';

const RETENTION_MS = () => getMediaRetentionHours() * 60 * 60 * 1000;
/** How far back the resolver looks for a "recent" media file. */
export const RECENT_WINDOW_MS = 10 * 60 * 1000;

export interface RegisterMediaInput {
  roomKey: string;
  direction: 'in' | 'out';
  mimeType: string;
  path: string;
  size: number;
  label?: string;
  senderId: string;
  providerMessageId?: string;
}

/** Insert a registry row. Returns the generated id. */
export function registerMedia(input: RegisterMediaInput): string {
  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RETENTION_MS());
  db.insert(roomMedia).values({
    id,
    roomKey: input.roomKey,
    direction: input.direction,
    mimeType: input.mimeType,
    path: input.path,
    size: input.size,
    label: input.label ?? null,
    senderId: input.senderId,
    providerMessageId: input.providerMessageId ?? null,
    createdAt: now,
    expiresAt,
  }).run();
  return id;
}

/** Look up a single media row by id, scoped to a room. */
export function getMediaById(id: string, roomKey: string) {
  return db.select().from(roomMedia)
    .where(and(eq(roomMedia.id, id), eq(roomMedia.roomKey, roomKey)))
    .get() ?? null;
}

/** Look up a media row by file path, scoped to a room. */
export function getMediaByPath(path: string, roomKey: string) {
  return db.select().from(roomMedia)
    .where(and(eq(roomMedia.path, path), eq(roomMedia.roomKey, roomKey)))
    .get() ?? null;
}

export interface RecentMediaOptions {
  direction?: 'in' | 'out';
  mimeTypePrefix?: string;
  windowMs?: number;
  limit?: number;
}

/** Escape LIKE metacharacters so a literal mime string matches by prefix only. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Most-recent registry rows for a room, newest first. */
export function getRecentMedia(roomKey: string, opts: RecentMediaOptions = {}) {
  const conditions = [eq(roomMedia.roomKey, roomKey), gt(roomMedia.expiresAt, new Date())];
  if (opts.direction) conditions.push(eq(roomMedia.direction, opts.direction));
  if (opts.mimeTypePrefix) {
    // Prefix match with an explicit ESCAPE so LIKE metacharacters in the prefix
    // (e.g. a literal '%') are matched literally, not as wildcards.
    const pattern = `${escapeLike(opts.mimeTypePrefix)}%`;
    conditions.push(sql`${roomMedia.mimeType} LIKE ${pattern} ESCAPE '\\'`);
  }
  if (opts.windowMs !== undefined) {
    conditions.push(gt(roomMedia.createdAt, new Date(Date.now() - opts.windowMs)));
  }
  return db.select().from(roomMedia)
    .where(and(...conditions))
    .orderBy(desc(roomMedia.createdAt))
    .limit(opts.limit ?? 10)
    .all();
}

const EXPIRED_MEDIA_BATCH = 500;

/** Delete expired rows and their files. Returns count deleted. */
export function deleteExpiredMedia(): number {
  // One clock for both passes: a second `new Date()` could delete rows that
  // expired in between without unlinking their files. Batch by id so the
  // result set stays bounded (the sweep is still synchronous — retention
  // runs on a timer, not the message path), and delete by id so the count
  // reflects the scanned batch.
  const now = new Date();
  let deleted = 0;
  for (;;) {
    const batch = db.select({ id: roomMedia.id, path: roomMedia.path }).from(roomMedia)
      .where(lt(roomMedia.expiresAt, now))
      .limit(EXPIRED_MEDIA_BATCH)
      .all();
    if (batch.length === 0) break;
    for (const row of batch) {
      if (!isMediaPathContained(row.path)) {
        logger.warn({ path: row.path }, '[RoomMedia] Skipped unlink of expired media: outside media roots, unreadable or already gone');
        continue;
      }
      try {
        unlinkSync(row.path);
      } catch (error) {
        // ENOENT is the normal expired-file race; anything else (permissions,
        // EISDIR) leaves the file orphaned once the row is deleted below, so it
        // must not vanish silently.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn({ err: error, path: row.path }, '[RoomMedia] Expired media unlink failed; row still deleted');
        }
      }
    }
    db.delete(roomMedia).where(inArray(roomMedia.id, batch.map(row => row.id))).run();
    deleted += batch.length;
    if (batch.length < EXPIRED_MEDIA_BATCH) break;
  }
  return deleted;
}