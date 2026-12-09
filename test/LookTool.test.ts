import { describe, expect, test, mock } from 'bun:test';
import { LookTool } from '../src/tools/LookTool';
import type { MessageContext } from '../src/core/MessageContext';

// 1x1 transparent PNG.
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

function fakeCtx(overrides: Partial<MessageContext> = {}): MessageContext {
  return {
    platform: 'whatsapp',
    chatId: 'look-chat-1',
    roomKey: 'room:whatsapp:look-chat-1',
    senderId: 'user-1',
    senderName: 'User',
    text: '',
    isGroup: false,
    isBotMentioned: false,
    hasMedia: true,
    mediaPath: '/tmp/look-test.png',
    mimeType: 'image/png',
    language: 'en',
    messageType: 'imageMessage',
    messageId: 'msg-1',
    mediaReady: Promise.resolve(),
    reply: mock(async () => {}),
    sendTyping: mock(async () => {}),
    react: mock(async () => {}),
    downloadMedia: mock(async () => PNG_1X1),
    sendMedia: mock(async () => {}),
    sendSticker: mock(async () => {}),
    deleteMessage: mock(async () => {}),
    ...overrides,
  } as unknown as MessageContext;
}

describe('LookTool', () => {
  const tool = new LookTool();

  test('basic properties', () => {
    expect(tool.name).toBe('look');
    expect(tool.aliases).toContain('describe');
  });


  test('refuses when media file is missing', async () => {
    const result = await tool.execute({}, fakeCtx());
    expect(result).toContain('No image');
  });

  test('refuses when no image is attached or quoted', async () => {
    const ctx = fakeCtx({ hasMedia: false, mediaPath: undefined });
    const result = await tool.execute({}, ctx);
    expect(result).toContain('No image');
  });

  test('refuses an oversize image before reading it (stat gate)', async () => {
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const bigPath = '/tmp/look-oversize-test.bin';
    writeFileSync(bigPath, Buffer.alloc(8 * 1024 * 1024 + 1, 1));
    try {
      const ctx = fakeCtx({ mediaPath: bigPath, mimeType: 'image/png' });
      const result = await tool.execute({}, ctx);
      expect(result).toContain('image too large');
    } finally {
      unlinkSync(bigPath);
    }
  });

  test('refuses when the carrier recorded no mime (pass-23 C4)', async () => {
    // `mediaResolve` returns `''` when the provider recorded no mime;
    // that is not evidence of an image, so the tool must refuse with
    // the no-image message instead of sending `data:;base64,…` bytes
    // to the vision provider.
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const path = '/tmp/look-nomime-test.bin';
    writeFileSync(path, Buffer.from('%PDF-1.4 fake'));
    try {
      const ctx = fakeCtx({ mediaPath: path, mimeType: undefined, messageType: 'documentMessage' });
      const result = await tool.execute({}, ctx);
      expect(result).toContain('No image');
    } finally {
      unlinkSync(path);
    }
  });

  test('refuses a non-image attachment (PDF mime gate)', async () => {
    const { writeFileSync, unlinkSync } = await import('node:fs');
    const pdfPath = '/tmp/look-pdf-test.pdf';
    writeFileSync(pdfPath, Buffer.from('%PDF-1.4 fake'));
    try {
      const ctx = fakeCtx({ mediaPath: pdfPath, mimeType: 'application/pdf' });
      const result = await tool.execute({}, ctx);
      expect(result).toContain('No image');
    } finally {
      unlinkSync(pdfPath);
    }
  });
});
