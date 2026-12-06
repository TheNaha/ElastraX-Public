import { describe, expect, test, afterEach } from 'bun:test';
import { PairTool, renderQrPng } from '../src/tools/PairTool';
import { registerPairingProvider, resetPairingProvider } from '../src/providers/pairingRegistry';
import type { MessageContext } from '../src/core/MessageContext';

function fakePairingProvider(qr: string | null, code = 'ABCD-EFGH') {
  return {
    getPairingQr: () => (qr ? { qr, at: Date.now() } : null),
    requestPairingCode: async (phone: string) => {
      if (phone !== '628123456789') throw new Error('bad phone');
      return code;
    },
  };
}

function fakeCtx(overrides: Partial<MessageContext> = {}) {
  const sent: Array<{ buffer: Buffer; options?: unknown }> = [];
  const ctx = {
    platform: 'whatsapp',
    language: 'en',
    sendMedia: async (buffer: Buffer, options?: unknown) => {
      sent.push({ buffer, options });
    },
    ...overrides,
  } as unknown as MessageContext;
  return { ctx, sent };
}

afterEach(() => resetPairingProvider());

describe('PairTool', () => {
  test('qr action sends a PNG image when a QR is pending', async () => {
    registerPairingProvider(fakePairingProvider('wa-pairing-payload-123'));
    const { ctx, sent } = fakeCtx();
    const result = await new PairTool().execute({ action: 'qr' }, ctx);
    expect(result).toContain('scan');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.buffer.subarray(1, 4).toString()).toBe('PNG');
    expect(sent[0]!.options).toMatchObject({ mimetype: 'image/png' });
  });

  test('qr action reports already-connected when no QR is pending', async () => {
    registerPairingProvider(fakePairingProvider(null));
    const { ctx, sent } = fakeCtx();
    const result = await new PairTool().execute({ action: 'qr' }, ctx);
    expect(result).toContain('already connected');
    expect(sent).toHaveLength(0);
  });

  test('qr action refuses a stale QR', async () => {
    registerPairingProvider({
      getPairingQr: () => ({ qr: 'expired-payload', at: Date.now() - 60_000 }),
      requestPairingCode: async () => 'unused',
    });
    const { ctx, sent } = fakeCtx();
    const result = await new PairTool().execute({ action: 'qr' }, ctx);
    expect(result).toContain('expired');
    expect(sent).toHaveLength(0);
  });

  test('code action returns the pairing code', async () => {
    registerPairingProvider(fakePairingProvider(null));
    const { ctx } = fakeCtx();
    const result = await new PairTool().execute({ action: 'code', phone: '+62 812-3456-789' }, ctx);
    expect(result).toContain('ABCD-EFGH');
  });

  test('non-WhatsApp platforms are refused', async () => {
    registerPairingProvider(fakePairingProvider('x'));
    const { ctx } = fakeCtx({ platform: 'discord' } as Partial<MessageContext>);
    const result = await new PairTool().execute({ action: 'qr' }, ctx);
    expect(result).toContain('only available on WhatsApp');
  });

  test('renders a valid PNG for a typical payload', async () => {
    const png = await renderQrPng('2@abc,def,ghi,jkl,mno,pqr,stu,vwx,yz');
    expect(png[0]).toBe(0x89);
    expect(png.toString('ascii', 1, 4)).toBe('PNG');
    expect(png.length).toBeGreaterThan(1000);
  });
});
