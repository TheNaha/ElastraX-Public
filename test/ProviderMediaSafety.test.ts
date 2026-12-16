import { afterEach, describe, expect, mock, test } from 'bun:test';
import { get as httpGet } from 'node:http';
import net from 'node:net';
import {
  createLazyPromise,
  evaluateInlineMediaMetadata,
  HARD_MEDIA_MAX_BYTES,
  INLINE_MEDIA_MAX_BYTES,
  INLINE_MEDIA_MAX_PIXELS,
} from '../src/providers/media';
import { CancellableSemaphore } from '../src/providers/semaphore';
import { isPublicIp, SsrfSafeProxy, ssrfDeps, validateSsrfUrlWithLookup } from '../src/providers/ssrf';
import { chunkWhatsAppText } from '../src/providers/whatsapp';
import { activeProcessCount, minimalProcessEnv, runBoundedProcess } from '../src/providers/process';
import { withCancellableTimeout } from '../src/utils/withTimeout';

const originalLookup = ssrfDeps.lookup;

afterEach(() => {
  ssrfDeps.lookup = originalLookup;
});

describe('provider media safety helpers', () => {
  test('inline eligibility is limited to 10 MiB and 20 megapixels', () => {
    expect(evaluateInlineMediaMetadata({ sizeBytes: INLINE_MEDIA_MAX_BYTES, mimeType: 'image/png', width: 5000, height: 4000 })).toEqual({
      eligible: true,
      sizeBytes: INLINE_MEDIA_MAX_BYTES,
      mimeType: 'image/png',
      width: 5000,
      height: 4000,
      pixels: INLINE_MEDIA_MAX_PIXELS,
    });
    expect(evaluateInlineMediaMetadata({ sizeBytes: INLINE_MEDIA_MAX_BYTES + 1, mimeType: 'image/png', width: 100, height: 100 })).toMatchObject({ eligible: false, reason: 'too-large' });
    expect(evaluateInlineMediaMetadata({ sizeBytes: 100, mimeType: 'image/png', width: 5001, height: 4000 })).toMatchObject({ eligible: false, reason: 'dimensions-too-large' });
    expect(evaluateInlineMediaMetadata({ sizeBytes: 100, mimeType: 'audio/ogg', width: 100, height: 100 })).toMatchObject({ eligible: false, reason: 'not-image' });
  });

  test('lazy promises do not start acquisition until awaited', async () => {
    const operation = mock(async () => 42);
    const lazy = createLazyPromise(operation);
    await Promise.resolve();
    expect(operation).not.toHaveBeenCalled();
    const result = await lazy;
    expect(result).toBe(42);
    await lazy;
    expect(operation).toHaveBeenCalledTimes(1);
  });

  test('semaphore waiters are cancellable and release permits', async () => {
    const semaphore = new CancellableSemaphore(1);
    const first = semaphore.acquire();
    const controller = new AbortController();
    const cancelled = semaphore.acquire(1, controller.signal);
    controller.abort(new Error('cancel'));
    await expect(cancelled).rejects.toThrow('cancel');
    (await first)();
    const release = await semaphore.acquire();
    expect(semaphore.activePermits).toBe(1);
    release();
    expect(semaphore.activePermits).toBe(0);
  });

  test('a small request does not jump a queued large reservation', async () => {
    // `drain` is FIFO by permits, but `acquire` tried the fast path first, so
    // while a large reservation waited, a steady trickle of `acquire(1)` calls
    // took every freed permit — unbounded starvation of the large request.
    const semaphore = new CancellableSemaphore(4);
    const releaseThree = await semaphore.acquire(3);
    const order: string[] = [];
    const large = semaphore.acquire(3).then(release => {
      order.push('large');
      return release;
    });
    // The waiter is queued synchronously by the `acquire` call above.
    const small = semaphore.acquire(1).then(release => {
      order.push('small');
      return release;
    });
    await Promise.resolve();
    expect(order).toEqual([]);

    releaseThree();
    const [releaseLarge, releaseSmall] = await Promise.all([large, small]);
    expect(order).toEqual(['large', 'small']);
    releaseLarge();
    releaseSmall();
    expect(semaphore.activePermits).toBe(0);
  });

  test('acquire rejects a permit count above capacity instead of hanging', async () => {
    const semaphore = new CancellableSemaphore(2);
    await expect(semaphore.acquire(3)).rejects.toThrow('exceeds capacity');
  });

  test('SSRF validation rejects private, mixed, credential, and unusual-port targets', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await expect(validateSsrfUrlWithLookup('https://example.com/video', publicLookup)).resolves.toMatchObject({ address: '93.184.216.34', family: 4 });
    await expect(validateSsrfUrlWithLookup('https://example.com/video', async () => [{ address: '10.0.0.1', family: 4 }])).rejects.toThrow('blocked network');
    await expect(validateSsrfUrlWithLookup('https://example.com/video', async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ])).rejects.toThrow('blocked network');
    await expect(validateSsrfUrlWithLookup('https://user:secret@example.com/video', publicLookup)).rejects.toThrow('Credential');
    await expect(validateSsrfUrlWithLookup('https://example.com:8080/video', publicLookup)).rejects.toThrow('port');
    expect(isPublicIp('169.254.169.254')).toBe(false);
    expect(isPublicIp('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIp('fd00::1')).toBe(false);
  });

  test('the validating proxy rechecks each forwarded request', async () => {
    let lookupCount = 0;
    ssrfDeps.lookup = async () => {
      lookupCount++;
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const proxy = await new SsrfSafeProxy().start();
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const request = httpGet({ host: '127.0.0.1', port: proxy.port, path: 'http://example.com/video' }, response => {
          response.resume();
          response.once('end', () => resolve(response.statusCode || 0));
        });
        request.once('error', reject);
      });
      expect(status).toBe(403);
      expect(lookupCount).toBeGreaterThan(0);
    } finally {
      await proxy.close();
    }
  });

  test('close() does not hang on a rejected CONNECT socket', async () => {
    // The rejected branch ended the client socket without tracking it, so
    // `close()` never destroyed it and `server.close()`'s callback could wait on
    // a peer that never closes. DownloadTool awaits `close()`, so the hang
    // reached the turn.
    ssrfDeps.lookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const proxy = await new SsrfSafeProxy().start();
    const client = net.connect({ host: '127.0.0.1', port: proxy.port });
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('connect', () => {
          // A CONNECT to a private address is refused with 403.
          client.write('CONNECT 10.0.0.1:443 HTTP/1.1\r\nHost: 10.0.0.1:443\r\n\r\n');
          resolve();
        });
        client.once('error', reject);
      });
      await new Promise(resolve => setTimeout(resolve, 25));
      // Bounded: close() resolves even while the peer keeps the socket open.
      await Promise.race([
        proxy.close(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close() hung')), 1_000)),
      ]);
    } finally {
      client.destroy();
    }
  });

  test('WhatsApp chunking preserves Unicode code points', () => {
    const chunks = chunkWhatsAppText('😀'.repeat(3), 2);
    expect(chunks).toEqual(['😀😀', '😀']);
  });

  test('WhatsApp chunking yields nothing for an empty reply', () => {
    // Sending `{ text: '' }` to Baileys raised a provider error; the send loops
    // now have no chunk to send at all.
    expect(chunkWhatsAppText('')).toEqual([]);
    // Whitespace-only is empty too: the ctx senders refuse it as UNSUPPORTED
    // instead of delivering a blank message (pass 28 P1/verifier finding).
    expect(chunkWhatsAppText('   ')).toEqual([]);
  });

  test('process environments omit unrelated secrets', () => {
    const env = minimalProcessEnv({ CUSTOM: 'yes' }, { PATH: '/bin', OPENAI_API_KEY: 'secret', DISCORD_BOT_TOKEN: 'secret' });
    expect(env).toEqual({ PATH: '/bin', CUSTOM: 'yes' });
  });

  test('process abort kills the process group and is reaped', async () => {
    // activeProcessCount is process-global, so compare against the count observed
    // before this test instead of assuming no other bounded process is running.
    const baseline = activeProcessCount();
    const controller = new AbortController();
    const running = runBoundedProcess({
      command: 'sh',
      args: ['-c', 'sleep 30'],
      kind: 'ffmpeg',
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('test abort')), 30);
    await expect(running).rejects.toMatchObject({ code: 'PROCESS_ABORTED' });
    expect(activeProcessCount()).toBeLessThanOrEqual(baseline);
  });

  test('cancellable timeout aborts its operation signal', async () => {
    let observed: AbortSignal | undefined;
    await expect(withCancellableTimeout(async signal => {
      observed = signal;
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }, 5, 'test')).rejects.toThrow('timed out');
    expect(observed?.aborted).toBe(true);
  });

  test('hard media cap remains exactly 200 MiB', () => {
    expect(HARD_MEDIA_MAX_BYTES).toBe(200 * 1024 * 1024);
  });
});
