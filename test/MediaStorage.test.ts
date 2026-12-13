import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import {
  isAudioMagic,
  mediaStorageDeps,
  reconcileMediaQuota,
  saveMediaBuffer,
  saveMediaResponse,
  saveMediaStream,
} from '../src/utils/MediaStorage';
import { HARD_MEDIA_MAX_BYTES, NORMAL_MEDIA_MAX_BYTES } from '../src/providers/media';
import { resolveToolTempRoot, TEMP_DIR } from '../src/utils/mediaShared';
import { join } from 'node:path';

const original = { ...mediaStorageDeps };
const mocks = {
  mkdir: mock(async () => {}),
  chmod: mock(async () => {}),
  writeFile: mock(async (_path: string, _data: Uint8Array, _options?: { mode?: number; flag?: string }) => {}),
  readdir: mock(async () => [] as string[]),
  stat: mock(async (_file: string) => ({ isFile: () => true, size: 0, mtimeMs: Date.now() })),
  unlink: mock(async () => {}),
  rename: mock(async () => {}),
};

describe('resolveToolTempRoot (pass 26, IG-2)', () => {
  const KEYS = ['ELASTRAX_FFMPEG_DIR', 'ELASTRAX_TEST_FFMPEG_DIR', 'ELASTRAX_TEMP_DIR'] as const;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const key of KEYS) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test('specific var wins over test var and shared root', () => {
    process.env.ELASTRAX_TEMP_DIR = '/shared';
    process.env.ELASTRAX_TEST_FFMPEG_DIR = '/testroot';
    process.env.ELASTRAX_FFMPEG_DIR = '/specific';
    expect(resolveToolTempRoot('ELASTRAX_FFMPEG_DIR', 'ELASTRAX_TEST_FFMPEG_DIR', 'elastrax-ffmpeg', '/fallback')).toBe('/specific');
  });

  test('test var wins over shared root', () => {
    process.env.ELASTRAX_TEMP_DIR = '/shared';
    process.env.ELASTRAX_TEST_FFMPEG_DIR = '/testroot';
    expect(resolveToolTempRoot('ELASTRAX_FFMPEG_DIR', 'ELASTRAX_TEST_FFMPEG_DIR', 'elastrax-ffmpeg', '/fallback')).toBe('/testroot');
  });

  // The harness pins ELASTRAX_TEST_FFMPEG_DIR (and other ELASTRAX_* keys)
  // behind its env guard, so the shared-root and fallback cases use var
  // names nothing else sets — the resolver is generic over the key names.
  test('falls back to the shared TEMP_DIR subdir when only ELASTRAX_TEMP_DIR is set', () => {
    const prior = process.env.ELASTRAX_TEMP_DIR;
    try {
      process.env.ELASTRAX_TEMP_DIR = '/shared';
      // TEMP_DIR is resolved at module load; expect the join against it, not /shared.
      expect(resolveToolTempRoot('ELASTRAX_UNIT_SPECIFIC', 'ELASTRAX_UNIT_TEST', 'unit-sub', '/fallback'))
        .toBe(join(TEMP_DIR, 'unit-sub'));
    } finally {
      if (prior === undefined) delete process.env.ELASTRAX_TEMP_DIR;
      else process.env.ELASTRAX_TEMP_DIR = prior;
    }
  });

  test('returns the historical fallback when nothing is set', () => {
    const prior = process.env.ELASTRAX_TEMP_DIR;
    try {
      delete process.env.ELASTRAX_UNIT_SPECIFIC;
      delete process.env.ELASTRAX_UNIT_TEST;
      delete process.env.ELASTRAX_TEMP_DIR;
      expect(resolveToolTempRoot('ELASTRAX_UNIT_SPECIFIC', 'ELASTRAX_UNIT_TEST', 'unit-sub', '/fallback')).toBe('/fallback');
    } finally {
      if (prior === undefined) delete process.env.ELASTRAX_TEMP_DIR;
      else process.env.ELASTRAX_TEMP_DIR = prior;
    }
  });
});

describe('MediaStorage', () => {
  beforeEach(() => {
    for (const value of Object.values(mocks)) value.mockClear();
    mocks.readdir.mockImplementation(async () => []);
    mocks.stat.mockImplementation(async () => ({ isFile: () => true, size: 0, mtimeMs: Date.now() }));
    mediaStorageDeps.mkdir = mocks.mkdir as never;
    mediaStorageDeps.chmod = mocks.chmod as never;
    mediaStorageDeps.writeFile = mocks.writeFile as never;
    mediaStorageDeps.readdir = mocks.readdir as never;
    mediaStorageDeps.stat = mocks.stat as never;
    mediaStorageDeps.unlink = mocks.unlink as never;
    mediaStorageDeps.rename = mocks.rename as never;
    mediaStorageDeps.randomUUID = () => 'test-uuid-1234' as ReturnType<typeof mediaStorageDeps.randomUUID>;
  });

  afterEach(() => {
    Object.assign(mediaStorageDeps, original);
  });

  test('saveMediaBuffer returns path and mime with private modes', async () => {
    const result = await saveMediaBuffer(Buffer.from('fake-image-data'));
    expect(result).not.toBeNull();
    expect(result!.path).toContain('test-uuid-1234');
    expect(result!.mime).toBeString();
    expect(mocks.mkdir).toHaveBeenCalledWith(expect.any(String), { recursive: true, mode: 0o700 });
    expect(mocks.chmod).toHaveBeenCalledWith(expect.any(String), 0o700);
    const writeOptions = mocks.writeFile.mock.calls[0]?.[2] as { mode?: number; flag?: string };
    expect(writeOptions.mode).toBe(0o600);
    expect(writeOptions.flag).toBe('wx');
  });

  test('returns null on write error', async () => {
    mocks.writeFile.mockRejectedValueOnce(new Error('disk full'));
    expect(await saveMediaBuffer(Buffer.from('fake-image-data'))).toBeNull();
  });

  test('enforces the normal and hard streaming caps before writing', async () => {
    const stream = (async function* () { yield Buffer.alloc(1); })();
    await expect(saveMediaStream(stream, { maxBytes: NORMAL_MEDIA_MAX_BYTES, contentLength: NORMAL_MEDIA_MAX_BYTES + 1 })).rejects.toThrow('limit');
    const oversized = (async function* () { yield Buffer.alloc(1); })();
    await expect(saveMediaStream(oversized, { contentLength: HARD_MEDIA_MAX_BYTES + 1 })).rejects.toThrow('limit');
  });

  test('accepts recognized audio magic without trusting MIME alone', () => {
    expect(isAudioMagic(Buffer.from([0x4f, 0x67, 0x67, 0x53]), 'application/octet-stream')).toBe(true);
    expect(isAudioMagic(Buffer.from('%PDF-1.7'), 'audio/ogg')).toBe(false);
  });

  test('cancels the body of a failed media response', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('nope')); },
      cancel() { cancelled = true; },
    });
    await expect(saveMediaResponse(new Response(body, { status: 502 }))).rejects.toThrow('HTTP 502');
    expect(cancelled).toBe(true);
  });

  test('quota reconciliation evicts the oldest files before accepting new media', async () => {
    const previous = process.env.MEDIA_STORAGE_MAX_MB;
    process.env.MEDIA_STORAGE_MAX_MB = '0.001024';
    mocks.readdir.mockImplementation(async () => ['new.bin', 'old.bin']);
    mocks.stat.mockImplementation(async file => ({
      isFile: () => true,
      size: 600,
      mtimeMs: String(file).endsWith('old.bin') ? 1 : 2,
    }) as never);
    try {
      const result = await reconcileMediaQuota(100);
      expect(result.deleted).toHaveLength(1);
      expect(result.deleted[0]).toContain('old.bin');
      expect(mocks.unlink).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.MEDIA_STORAGE_MAX_MB;
      else process.env.MEDIA_STORAGE_MAX_MB = previous;
    }
  });
});

describe('media quota cache accounting', () => {
  test('counts a saved file in later fast-path quota checks', async () => {
    // reconcileMediaQuota records totals that exclude the file being saved, and
    // nothing added it back, so every save inside the 60 s TTL checked
    // `cache + thisFile` and a burst could overshoot the quota.
    const { invalidateMediaDirCache, noteMediaSaved } = await import('../src/utils/mediaShared');
    invalidateMediaDirCache();
    const before = await reconcileMediaQuota(100, '/tmp/media-temp-a');
    noteMediaSaved(100);
    const after = await reconcileMediaQuota(50, '/tmp/media-temp-b');
    // Delta, not absolute: the shared test media dir may already hold files.
    expect(after.bytes - before.bytes).toBe(150);
    expect(after.files - before.files).toBe(2);
    invalidateMediaDirCache();
  });
});
