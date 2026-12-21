/**
 * @file src/utils/mediaResolve.ts
 * @description Single implementation of the "which media file does this tool
 * operate on?" dance that every media tool previously copy-pasted:
 *
 *   1. current message's cached file  →  2. quoted message's cached file
 *   →  3. wait for the background download (`ctx.mediaReady`) and retry
 *   →  4. optionally fall back to `ctx.downloadMedia()` (handles quoted
 *      messages whose provider never cached a path).
 */

import { existsSync as nodeExistsSync } from 'fs';
import { readFile as nodeReadFile } from 'fs/promises';
import type { MessageContext } from '../core/MessageContext';
import { isMediaPathContained } from './mediaShared';

/**
 * Test seam for the two native `fs` calls this module makes. Tests patch by
 * plain assignment (`mediaResolveDeps.existsSync = …`) and restore in
 * `afterEach`; never `spyOn(fs, …)` — restoring a stub on the shared native
 * module leaks into other files (see `test/TranscribeTool.test.ts`).
 */
export const mediaResolveDeps = {
  existsSync: nodeExistsSync,
  readFile: nodeReadFile,
};
const existsSync = (path: string): boolean => mediaResolveDeps.existsSync(path);
const readFile = (path: string): Promise<Buffer> => mediaResolveDeps.readFile(path);

/** A located media file. At least one of `path` / `buffer` is always set. */
export interface ResolvedMedia {
  /** Path of the cached file on disk (preferred — avoids holding RAM). */
  path?: string;
  /** Mime type reported by the carrier message ('' when unknown). */
  mime: string;
  /** In-memory bytes when the file was fetched via ctx.downloadMedia(). */
  buffer?: Buffer;
}

export interface ResolveMediaOptions {
  /**
   * As a last resort, pull the bytes via ctx.downloadMedia() (works for the
   * current OR quoted message). Defaults to false.
   */
  useDownloader?: boolean;
  /** Hook invoked right before an on-demand download (e.g. a reaction emoji). */
  beforeDownload?: () => void | Promise<void>;
  attachmentId?: string;
  /** Registry lookup: 'recent' = any direction, 'recent_in' = inbound only, 'recent_out' = outbound only. */
  prefer?: 'current' | 'quoted' | 'recent' | 'recent_in' | 'recent_out';
  /** Mime prefix filter for registry fallback (e.g. 'application/pdf'). */
  mimeFilter?: string;
}

type MediaCarrier = { mediaPath?: string; mimeType?: string };

async function findOnDisk(ctx: MessageContext): Promise<ResolvedMedia | null> {
  const carriers: MediaCarrier[] = [
    { mediaPath: ctx.mediaPath, mimeType: ctx.mimeType },
    { mediaPath: ctx.quoted?.mediaPath, mimeType: ctx.quoted?.mimeType },
  ];
  for (const c of carriers) {
    if (c.mediaPath && existsSync(c.mediaPath)) {
      return { path: c.mediaPath, mime: c.mimeType || '' };
    }
  }
  return null;
}

/**
 * Resolve the media file a tool should operate on: current message first,
 * then the quoted message, waiting for the provider's background download
 * between attempts.
 */
export async function resolveTargetMedia(
  ctx: MessageContext,
  opts: ResolveMediaOptions = {},
): Promise<ResolvedMedia | null> {
  // Step 0: explicit attachmentId — check registry first, then provider descriptors
  if (opts.attachmentId) {
    const { getMediaById } = await import('../db/roomMediaRegistry');
    const roomKey = ctx.roomKey ?? '';
    const row = roomKey ? getMediaById(opts.attachmentId, roomKey) : null;
    // Fail closed on a poisoned registry path: never hand a tool a file outside
    // the media roots to read, convert or delete.
    if (row && isMediaPathContained(row.path) && existsSync(row.path)) return { path: row.path, mime: row.mimeType };
    const attachment = ctx.mediaAttachments?.find(candidate => candidate.id === opts.attachmentId);
    if (!attachment) throw new Error(`Attachment not found: ${opts.attachmentId}`);
    await ctx.selectMediaAttachment?.(opts.attachmentId);
  }

  // Steps 1-2: current message, then quoted
  const direct = await findOnDisk(ctx);
  if (direct) return direct;

  // Step 3: wait for background download (bounded: a provider promise that never
  // settles used to hang the tool forever holding its slots).
  try {
    const { promise: deadline, reject: deadlineReject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => deadlineReject(new Error('Media download did not settle in time')), 60_000);
    timer.unref?.();
    try {
      await Promise.race([ctx.mediaReady, deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    // Only the bounded wait itself is swallowed; a provider download failure
    // still surfaces instead of silently reporting "no media".
    if (!(error instanceof Error) || !error.message.includes('did not settle in time')) throw error;
  }
  const late = await findOnDisk(ctx);
  if (late) return late;

  // Step 4: on-demand download
  if (opts.useDownloader && ctx.downloadMedia) {
    await opts.beforeDownload?.();
    const buffer = await ctx.downloadMedia(opts.attachmentId);
    if (!buffer) return null;
    return { mime: ctx.mimeType || ctx.quoted?.mimeType || '', buffer };
  }

  // Step 5: registry fallback — most recent matching media in room
  if (opts.prefer && opts.prefer.startsWith('recent')) {
    const { getRecentMedia, RECENT_WINDOW_MS } = await import('../db/roomMediaRegistry');
    const roomKey = ctx.roomKey ?? '';
    if (roomKey) {
      const direction = opts.prefer === 'recent_in' ? 'in' : opts.prefer === 'recent_out' ? 'out' : undefined;
      const rows = getRecentMedia(roomKey, { direction, mimeTypePrefix: opts.mimeFilter, windowMs: RECENT_WINDOW_MS, limit: 1 });
      if (rows.length > 0 && isMediaPathContained(rows[0].path) && existsSync(rows[0].path)) {
        return { path: rows[0].path, mime: rows[0].mimeType };
      }
    }
  }

  return null;
}

/** Read the bytes of a {@link ResolvedMedia} regardless of how it was sourced. */
export async function loadMediaBytes(media: ResolvedMedia): Promise<Buffer> {
  if (media.buffer) return media.buffer;
  if (media.path) return readFile(media.path);
  throw new Error('ResolvedMedia has neither path nor buffer');
}
