/**
 * @file src/utils/MediaCleanup.ts
 * @description Media cleanup utilities for ElastraX.
 */

import { join } from 'node:path';
import { logger } from './logger';
import { globalMediaIoSlots } from '../providers/media';
import { db } from '../db';
import { messages } from '../db/schema';
import { getMediaRetentionHours } from '../config/runtime';
import { inArray, isNotNull } from 'drizzle-orm';
import {
  MEDIA_DIR,
  mediaCleanupDeps,
  reconcileMediaQuota,
  PruneMediaOptions,
} from './mediaShared';
import { setClearStaleMediaReferencesCallback } from './MediaStorage';

export class MediaCleanup {
  static async pruneOldFiles(options: PruneMediaOptions = {}): Promise<void> {
    const maxAgeHours = getMediaRetentionHours();
    const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
    const cutoff = (options.now ?? Date.now()) - maxAgeMs;
    const deleted: string[] = [];
    /** Files that exist but could not be removed (permissions, I/O); capped sample. */
    const unprunable: Array<{ path: string; error: unknown }> = [];
    let unprunableCount = 0;

    try {
      const names = await mediaCleanupDeps.readdir(MEDIA_DIR);
      for (const name of names) {
        const filePath = join(MEDIA_DIR, name);
        try {
          const info = await mediaCleanupDeps.stat(filePath);
          if (!info.isFile()) continue;
          // In-flight downloads stage `.media-*.tmp` under MEDIA_DIR; pruning
          // them under an open save races the later rename (ENOENT). Their
          // stale-file cleanup owns the grace window (`TEMP_FILE_GRACE_MS`).
          if (name.startsWith('.media-') && name.endsWith('.tmp')) continue;
          if (info.mtimeMs < cutoff) {
            await mediaCleanupDeps.unlink(filePath);
            deleted.push(filePath);
          }
        } catch (error) {
          // A file that vanished between `readdir` and `stat` is not a problem.
          // Anything else (a container uid change leaving the file owned by
          // another user, an I/O error) used to be skipped in silence: the bytes
          // then accumulated until new saves hit the storage quota, with no log
          // ever naming the reason.
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          unprunableCount += 1;
          if (unprunable.length < 3) unprunable.push({ path: filePath, error });
        }
      }
      if (unprunableCount > 0) {
        logger.warn(
          { count: unprunableCount, sample: unprunable.map(entry => entry.path), err: unprunable[0]?.error },
          '[MediaCleanup] Some expired media files could not be removed',
        );
      }
      // Hold the media io slot while reconciling: the quota cache write raced a
      // concurrent save's `noteMediaSaved` inside the slot and clobbered it, so
      // fast-path projections undercounted real bytes until the next full scan.
      const ioRelease = await globalMediaIoSlots.acquire(1);
      try {
        const quota = await reconcileMediaQuota(0, undefined, 0);
        deleted.push(...quota.deleted.filter(path => !deleted.includes(path)));
      } catch (error) {
        logger.warn({ err: error }, '[MediaCleanup] Quota reconciliation failed; continuing reference cleanup');
      } finally {
        ioRelease();
      }
      if (options.clearReferences !== false) {
        await MediaCleanup.clearStaleMediaReferences(deleted);
      }
      if (deleted.length > 0) {
        logger.info({ deleted: deleted.length, maxAgeHours }, '[MediaCleanup] Pruned media files');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn({ err: error }, '[MediaCleanup] Failed to prune directory');
      }
    }
  }

  static async clearStaleMediaReferences(paths?: string[]): Promise<number> {
    try {
      let stalePaths = paths?.map(path => path.trim()).filter(Boolean) ?? [];
      if (!paths) {
        const rows = await db
          .select({ mediaPath: messages.mediaPath })
          .from(messages)
          .where(isNotNull(messages.mediaPath));
        stalePaths = rows
          .map(row => row.mediaPath)
          .filter((path): path is string => !!path && !mediaCleanupDeps.existsSync(path));
      }
      if (stalePaths.length === 0) return 0;
      const uniquePaths = [...new Set(stalePaths)];
      for (let index = 0; index < uniquePaths.length; index += 400) {
        const batch = uniquePaths.slice(index, index + 400);
        await db
          .update(messages)
          .set({ mediaPath: null, mimeType: null })
          .where(inArray(messages.mediaPath, batch));
      }
      return uniquePaths.length;
    } catch (error) {
      logger.warn({ err: error }, '[MediaCleanup] Failed to clear stale media references');
      return 0;
    }
  }
}

setClearStaleMediaReferencesCallback(MediaCleanup.clearStaleMediaReferences);

// Re-export for backward compatibility with tests
export { mediaCleanupDeps } from './mediaShared';
