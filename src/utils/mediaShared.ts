import { existsSync, realpathSync } from 'node:fs';
import { stat, unlink, readdir, mkdir, chmod, open, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileTypeFromBuffer } from 'file-type';
export const MEDIA_DIR = resolve(process.env.ELASTRAX_MEDIA_DIR || join(process.cwd(), 'data/media'));
export const TEMP_DIR = resolve(process.env.ELASTRAX_TEMP_DIR || join(process.cwd(), 'data/tmp'));
export function getTempRoot(): string { return TEMP_DIR; }

/**
 * Whether a stored media path stays inside the media roots. Registry rows and
 * resolved-media paths are caller-influenced only indirectly, but a poisoned
 * row must not turn a tool into an arbitrary read/unlink: paths escaping every
 * media root are refused fail-closed instead of being opened or unlinked.
 *
 * The target is `realpath`'d (symlinks inside a root are followed, so a link
 * escaping the root fails the check) and the roots are the media dir, the shared
 * temp root and the tool temp roots under the OS temp dir — not bare `tmpdir()`,
 * which would admit the whole world-writable tree.
 */
export function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

export function isMediaPathContained(path: string): boolean {
  try {
    const target = realpathSync(path);
    const toolTempRoots = [
      resolveToolTempRoot('ELASTRAX_DOWNLOAD_DIR', 'ELASTRAX_TEST_DOWNLOAD_DIR', 'elastrax-downloads', join(tmpdir(), 'elastrax-downloads')),
      resolveToolTempRoot('ELASTRAX_FFMPEG_DIR', 'ELASTRAX_TEST_FFMPEG_DIR', 'elastrax-ffmpeg', join(tmpdir(), 'elastrax-ffmpeg')),
      resolveToolTempRoot('ELASTRAX_GS_DIR', 'ELASTRAX_TEST_GS_DIR', 'elastrax-gs', join(tmpdir(), 'elastrax-gs')),
    ];
    const roots = [MEDIA_DIR, TEMP_DIR, ...toolTempRoots].map(realRoot);
    return roots.some(root => target === root || target.startsWith(`${root}${sep}`));
  } catch {
    return false;
  }
}

/**
 * Resolve a converter/download job parent dir (pass 26, IG-2). Precedence:
 * the tool-specific var, then its test var, then `<ELASTRAX_TEMP_DIR>/<subdir>`
 * when the operator set the shared root, then the historical `tmpdir()`
 * fallback — so with nothing set the behaviour is byte-identical to the
 * per-tool `os.tmpdir()` chains this replaced (they silently ignored
 * `ELASTRAX_TEMP_DIR`). Resolution is already absolute (`resolve`); callers
 * keep their own `path.resolve()`.
 */
export function resolveToolTempRoot(specificVar: string, testVar: string, subdir: string, fallback: string): string {
  const specific = process.env[specificVar];
  if (specific) return specific;
  const test = process.env[testVar];
  if (test) return test;
  if (process.env.ELASTRAX_TEMP_DIR) return join(resolve(process.env.ELASTRAX_TEMP_DIR), subdir);
  return fallback;
}
export const TYPE_DETECTION_BYTES = 4100;
const DEFAULT_STORAGE_QUOTA_BYTES = 2048 * 1024 * 1024;
export const DEFAULT_STORAGE_MAX_FILES = 10_000;
export const TEMP_FILE_GRACE_MS = 5 * 60_000;
import { HARD_MEDIA_MAX_BYTES, NORMAL_MEDIA_MAX_BYTES, normalizeMime } from '../providers/media';
export { HARD_MEDIA_MAX_BYTES, NORMAL_MEDIA_MAX_BYTES };
import { toError } from './errorUtils';

/** The `fs.promises` subset a job-directory creator needs. Converter modules
 * pass their own injected `*Deps.fs` so the test seam is preserved. */
export interface JobDirFs {
  mkdir: typeof mkdir;
  chmod: typeof chmod;
}

/**
 * Create a parent temp dir and a job subdir inside it, both `0700`.
 *
 * The parent is created first so the job dir's `mkdir` cannot race a
 * traversal through a not-yet-created (or umask-relaxed) parent, and chmodded
 * explicitly because `mode` is masked by umask on existing directories.
 * Converters and the download tool share this hardening; a mode change must
 * land here once, not in every copy.
 */
export async function createJobDir(fs: JobDirFs, parentDir: string, jobDir: string): Promise<void> {
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await fs.chmod(parentDir, 0o700);
  await fs.mkdir(jobDir, { recursive: false, mode: 0o700 });
}

/** In-memory cache of media directory totals to avoid O(n) rescans on every save. */
interface MediaDirCache {
  totalBytes: number;
  fileCount: number;
  at: number;
}
const MEDIA_DIR_CACHE_TTL_MS = 60_000;
let mediaDirCache: MediaDirCache | null = null;

export function invalidateMediaDirCache(): void {
  mediaDirCache = null;
}

/**
 * Account for a file that was just saved.
 *
 * `reconcileMediaQuota` deliberately excludes the file being saved (its temp
 * path) from the totals it records, and nothing used to add it back. Within the
 * 60 s TTL every later save then checked `cache + thisFile` only, so a burst
 * could overshoot the byte/file quota by the whole burst. The caller must invoke
 * this inside the same serialised slot as the rename, after it succeeds.
 */
export function noteMediaSaved(sizeBytes: number, files = 1): void {
  const cache = mediaDirCache;
  if (!cache) return;
  if (Date.now() - cache.at >= MEDIA_DIR_CACHE_TTL_MS) {
    mediaDirCache = null;
    return;
  }
  // `at` stays the time of the last real scan: the totals are still trustworthy
  // only for that window.
  mediaDirCache = {
    totalBytes: cache.totalBytes + Math.max(0, Math.trunc(sizeBytes)),
    fileCount: cache.fileCount + Math.max(0, Math.trunc(files)),
    at: cache.at,
  };
}

export interface SavedMedia {
  path: string;
  mime: string;
  sizeBytes: number;
  detectedMime?: string;
}

export interface SaveMediaStreamOptions {
  maxBytes?: number;
  fallbackMime?: string;
  contentLength?: number | null;
  signal?: AbortSignal;
}

export interface MediaQuotaResult {
  bytes: number;
  files: number;
  deleted: string[];
}

export interface PruneMediaOptions {
  now?: number;
  clearReferences?: boolean;
}

export const mediaStorageDeps = {
  mkdir,
  chmod,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
  randomUUID,
  fileTypeFromBuffer,
};

export const mediaCleanupDeps = {
  stat,
  unlink,
  existsSync,
  readdir,
};

export function storageQuotaBytes(): number {
  const raw = process.env.MEDIA_STORAGE_MAX_MB?.trim();
  if (raw === '-1') return -1;
  const parsed = raw === undefined ? DEFAULT_STORAGE_QUOTA_BYTES / (1024 * 1024) : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_STORAGE_QUOTA_BYTES;
  return Math.floor(parsed * 1024 * 1024);
}

export function storageMaxFiles(): number {
  const parsed = Number(process.env.MEDIA_STORAGE_MAX_FILES);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_STORAGE_MAX_FILES;
}

export function normalizeLimit(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new Error('Media byte limit must be a positive safe integer.');
  return Math.min(resolved, HARD_MEDIA_MAX_BYTES);
}

export function validateContentLength(contentLength: number | null | undefined, maxBytes: number): void {
  if (contentLength === undefined || contentLength === null) return;
  // A non-finite or negative declared length used to return silently, so the
  // pre-gate never fired and the reservation was skipped; the per-chunk cap
  // still bounded writes, but the declared-size check existed for this and
  // never ran. Treat junk as a refusal.
  if (!Number.isFinite(contentLength) || contentLength < 0) throw new MediaLimitError(contentLength, maxBytes);
  if (contentLength > maxBytes) throw new MediaLimitError(contentLength, maxBytes);
}

export function initialReservation(contentLength: number | null | undefined, maxBytes: number): number {
  if (contentLength !== undefined && contentLength !== null && Number.isFinite(contentLength) && contentLength > 0) {
    return Math.min(Math.ceil(contentLength), maxBytes);
  }
  // Unknown length (a chunked response, which many CDNs send): reserve a small
  // amount and let `MediaStorage.saveMediaStream` take more as bytes actually
  // arrive. Reserving the full cap meant a single chunked download held the
  // whole 200 MiB budget and starved every other media download.
  return Math.min(maxBytes, 1024 * 1024);
}

export function normalizeFallbackMime(mimeType?: string): string {
  const normalized = normalizeMime(mimeType);
  return /^[\w.+-]+\/[\w.+-]+$/.test(normalized) ? normalized : 'application/octet-stream';
}

export function extensionForMime(mimeType: string): string {
  const subtype = mimeType.split('/')[1]?.split('+')[0] || 'bin';
  const normalized = subtype.replace(/[^a-z0-9]/g, '').slice(0, 12);
  return normalized || 'bin';
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw toError(signal.reason ?? new Error('Media download aborted.'));
}

export class MediaLimitError extends Error {
  readonly actual: number;
  readonly limit: number;

  constructor(actual: number, limit: number) {
    super(`Media size ${actual} bytes exceeds limit ${limit} bytes`);
    this.name = 'MediaLimitError';
    this.actual = actual;
    this.limit = limit;
  }
}

export async function reconcileMediaQuota(incomingBytes = 0, excludedPath?: string, incomingFiles = 1): Promise<MediaQuotaResult> {
  const quotaBytes = storageQuotaBytes();
  const maxFiles = storageMaxFiles();
  const now = Date.now();

  // Fast path: use in-memory cache when under quota, avoiding an O(n) directory scan on every save.
  const cache = mediaDirCache;
  // Only use the cache when an excludedPath is provided (production callers
  // always pass tempPath). Tests call without it and mock the filesystem,
  // so a shared cache would return stale data across tests.
  if (excludedPath && cache && now - cache.at < MEDIA_DIR_CACHE_TTL_MS) {
    const projectedBytes = cache.totalBytes + incomingBytes;
    const projectedFiles = cache.fileCount + incomingFiles;
    if (projectedBytes <= quotaBytes && projectedFiles <= maxFiles) {
      return { bytes: projectedBytes, files: projectedFiles, deleted: [] };
    }
  }

  let entries: string[];
  try {
    entries = await mediaStorageDeps.readdir(MEDIA_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (incomingBytes > quotaBytes && quotaBytes >= 0) throw new MediaLimitError(incomingBytes, quotaBytes);
      mediaDirCache = { totalBytes: incomingBytes, fileCount: incomingFiles, at: now };
      return { bytes: incomingBytes, files: incomingFiles, deleted: [] };
    }
    throw error;
  }
  const excluded = excludedPath ? resolve(excludedPath) : undefined;
  const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const name of entries) {
    const candidate = resolve(join(MEDIA_DIR, name));
    if (excluded && candidate === excluded) continue;
    if (name.startsWith('.media-') && name.endsWith('.tmp')) {
      const tempPath = join(MEDIA_DIR, name);
      let ageMs: number;
      try {
        ageMs = Date.now() - (await mediaStorageDeps.stat(tempPath)).mtimeMs;
      } catch {
        continue;
      }
      if (ageMs >= TEMP_FILE_GRACE_MS) {
        await mediaStorageDeps.unlink(tempPath).catch(() => undefined);
      }
      continue;
    }
    try {
      const info = await mediaStorageDeps.stat(join(MEDIA_DIR, name));
      if (info.isFile()) files.push({ path: join(MEDIA_DIR, name), size: info.size, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }
  if (incomingBytes > quotaBytes && quotaBytes >= 0) throw new MediaLimitError(incomingBytes, quotaBytes);
  if (incomingFiles > maxFiles) throw new Error(`Media storage file quota exceeded (${maxFiles} files).`);
  let bytes = files.reduce((sum, file) => sum + file.size, 0);
  let fileCount = files.length;
  const deleted: string[] = [];
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const file of files) {
    const overBytes = quotaBytes >= 0 && bytes + incomingBytes > quotaBytes;
    const overFiles = fileCount + incomingFiles > maxFiles;
    if (!overBytes && !overFiles) break;
    try {
      await mediaStorageDeps.unlink(file.path);
      deleted.push(file.path);
      bytes -= file.size;
      fileCount--;
    } catch {
      continue;
    }
  }
  if (quotaBytes >= 0 && bytes + incomingBytes > quotaBytes) {
    throw new Error(`Media storage quota exceeded (${bytes + incomingBytes} > ${quotaBytes} bytes).`);
  }
  if (fileCount + incomingFiles > maxFiles) throw new Error(`Media storage file quota exceeded (${maxFiles} files).`);
  mediaDirCache = { totalBytes: bytes, fileCount: fileCount, at: now };
  return { bytes, files: fileCount, deleted };
}