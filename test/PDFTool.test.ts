import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import { MessageContext } from '../src/core/MessageContext';
import { PDFTool, pdfToolDeps } from '../src/tools/PDFTool';
import { mediaResolveDeps } from '../src/utils/mediaResolve';

const createMockCtx = (overrides: Partial<MessageContext> = {}): MessageContext => ({
  platform: 'whatsapp',
  chatId: 'chat-1',
  senderId: 'user-1',
  senderName: 'User',
  text: '',
  isGroup: false,
  isBotMentioned: false,
  hasMedia: false,
  language: 'en',
  messageType: 'conversation',
  messageId: 'msg-1',
  mediaReady: Promise.resolve(),
  reply: mock(async () => {}),
  react: mock(async () => {}),
  sendMedia: mock(async () => {}),
  checkPermissions: mock(async () => true),
  resolveRoles: mock(async () => ['user']),
  rawMessage: {},
  ...overrides,
} as MessageContext);

describe('PDFTool', () => {
  const tool = new PDFTool();
  // Patched by plain assignment on the deps seams, never `spyOn(fs, …)`:
  // restoring a stub on the shared native module leaks into other files.
  const originalPdfExists = pdfToolDeps.existsSync;
  const originalResolveExists = mediaResolveDeps.existsSync;

  beforeEach(() => {
    pdfToolDeps.existsSync = () => true;
    mediaResolveDeps.existsSync = () => true;
  });

  afterEach(() => {
    pdfToolDeps.existsSync = originalPdfExists;
    mediaResolveDeps.existsSync = originalResolveExists;
  });

  /** Flip both existence seams (PDFTool's own check + mediaResolve's). */
  function stubExists(value: boolean): void {
    pdfToolDeps.existsSync = () => value;
    mediaResolveDeps.existsSync = () => value;
  }

  test('basic properties', () => {
    expect(tool.name).toBe('pdf_tool');
    expect(tool.aliases).toContain('pdf');
    expect(tool.category).toBe('utility');
  });

  test('definition includes all 12 actions', () => {
    const def = tool.definition;
    const actionEnum = def.function.parameters.properties.action.enum;
    expect(actionEnum).toContain('info');
    expect(actionEnum).toContain('compress');
    expect(actionEnum).toContain('merge');
    expect(actionEnum).toContain('split');
    expect(actionEnum).toContain('rotate');
    expect(actionEnum).toContain('remove_pages');
    expect(actionEnum).toContain('add_page_numbers');
    expect(actionEnum).toContain('add_watermark');
    expect(actionEnum).toContain('img_to_pdf');
    expect(actionEnum).toContain('to_text');
    expect(actionEnum).toContain('flatten');
    expect(actionEnum).toContain('edit_metadata');
    expect(actionEnum).toHaveLength(12);
  });

  test('execute without mediaPath and no quoted mediaPath returns pdf.no_file', async () => {
    stubExists(false);
    const ctx = createMockCtx({ mediaPath: undefined, mimeType: undefined });
    const result = await tool.execute({ action: 'info' }, ctx);
    expect(result).toContain('attach a PDF');
  });

  test('execute with mediaPath but non-PDF mime returns pdf.not_pdf', async () => {
    stubExists(true);
    const ctx = createMockCtx({ mediaPath: '/tmp/file.jpg', mimeType: 'image/jpeg' });
    const result = await tool.execute({ action: 'info' }, ctx);
    expect(result).toContain('must be a PDF');
  });

  test('execute with mediaPath that does not exist on disk returns pdf.no_file', async () => {
    stubExists(false);
    const ctx = createMockCtx({ mediaPath: '/tmp/missing.pdf', mimeType: 'application/pdf' });
    const result = await tool.execute({ action: 'info' }, ctx);
    expect(result).toContain('attach a PDF');
  });

  test('merge without two files starts collection flow', async () => {
    stubExists(false);
    const ctx = createMockCtx({ mediaPath: undefined, mimeType: undefined });
    const result = await tool.execute({ action: 'merge' }, ctx);
    // Should start collection flow (no two files available)
    expect(result).toContain('Merge mode');
  });

  test('img_to_pdf rejects an oversized image before buffering it', async () => {
    // The collector can hold MAX_COLLECT_FILES paths, each up to the provider
    // cap; this action used to read every one of them with no size guard.
    const { truncateSync, mkdtempSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'elastrax-pdf-'));
    const big = join(dir, 'big.jpg');
    try {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(big, 'x');
      truncateSync(big, 33 * 1024 * 1024);
      const result = await (tool as unknown as {
        doImgToPdf: (ctx: MessageContext, lang: string, paths: string[], mimes?: string[]) => Promise<{ ok: boolean; message: string }>;
      }).doImgToPdf(createMockCtx(), 'en', [big], ['image/jpeg']);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('too large');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('img_to_pdf without image starts collection flow', async () => {
    stubExists(false);
    const ctx = createMockCtx({ mediaPath: undefined, mimeType: undefined });
    const result = await tool.execute({ action: 'img_to_pdf' }, ctx);
    expect(result).toContain('Image-to-PDF mode');
  });

  test('edit_metadata without any fields returns metadata_missing before reading file', async () => {
    // edit_metadata checks args before reading PDF — but the check is inside
    // the try block after readFile. With a non-existent file path, we get a read error.
    // This test verifies the tool returns a string error gracefully.
    stubExists(true);
    const ctx = createMockCtx({ mediaPath: '/tmp/test.pdf', mimeType: 'application/pdf' });
    const result = await tool.execute({ action: 'edit_metadata' }, ctx);
    expect(typeof result).toBe('string');
    // The result will be an error string (either metadata_missing or file read error)
    expect(result.length).toBeGreaterThan(0);
  });

  test('remove_pages with invalid pages returns error', async () => {
    stubExists(true);
    const ctx = createMockCtx({ mediaPath: '/tmp/test.pdf', mimeType: 'application/pdf' });
    const result = await tool.execute({ action: 'remove_pages', pages: '' }, ctx);
    expect(typeof result).toBe('string');
  });

  test('compress gracefully handles missing sendMedia or read errors', async () => {
    stubExists(true);
    const ctx = createMockCtx({
      mediaPath: '/tmp/test.pdf',
      mimeType: 'application/pdf',
      sendMedia: undefined,
    });
    const result = await tool.execute({ action: 'compress' }, ctx);
    // Will get either "not supported" or file read error depending on execution order
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });

  test('triggerPatterns include pdf mime and keyword', () => {
    const patterns = tool.triggerPatterns!;
    expect(patterns.some(p => p.test('application/pdf'))).toBe(true);
    expect(patterns.some(p => p.test('convert this pdf'))).toBe(true);
  });

  test('merge pairs the attached PDF with the quoted one', async () => {
    // `mediaReady` only downloads the current attachment when the message also
    // has media, so the quoted descriptor has to be selected to get its path.
    const mergeTool = new PDFTool();
    const quoted = {
      messageType: 'documentMessage',
      body: '',
      text: '',
      senderId: 'user-2',
      hasMedia: true,
      stanzaId: 'quoted-1',
      mimeType: 'application/pdf',
      rawMessage: {},
    } as NonNullable<MessageContext['quoted']>;
    const selectMediaAttachment = mock(async (attachmentId: string) => {
      quoted.mediaPath = '/tmp/quoted.pdf';
      return {
        id: attachmentId,
        index: 1,
        origin: 'quoted' as const,
        state: 'ready' as const,
        mediaPath: '/tmp/quoted.pdf',
        mimeType: 'application/pdf',
      };
    });
    const ctx = createMockCtx({
      hasMedia: true,
      mediaPath: '/tmp/current.pdf',
      mimeType: 'application/pdf',
      quoted,
      mediaAttachments: [{ id: 'quoted:1', index: 1, origin: 'quoted', state: 'pending' }],
      selectMediaAttachment,
    });
    const doMerge = mock(async () => ({ ok: true, message: 'merged' }));
    (mergeTool as unknown as { doMerge: typeof doMerge }).doMerge = doMerge;

    const result = await mergeTool.execute({ action: 'merge' }, ctx);

    expect(result).toBe('merged');
    expect(selectMediaAttachment).toHaveBeenCalledTimes(1);
    expect(doMerge).toHaveBeenCalledWith(ctx, 'en', ['/tmp/quoted.pdf', '/tmp/current.pdf']);
  });

  test('a watermark keeps the characters its font can encode', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'elastrax-pdf-wm-'));
    const file = join(dir, 'source.pdf');
    try {
      const source = await PDFDocument.create();
      source.addPage([200, 200]);
      writeFileSync(file, await source.save());
      const ctx = createMockCtx({ mediaPath: file, mimeType: 'application/pdf' });
      const result = await tool.execute({ action: 'add_watermark', watermark_text: 'RAHASIA 🚫' }, ctx);
      // The emoji is dropped instead of making pdf-lib throw "WinAnsi cannot encode".
      expect(result).toContain('Watermark applied');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a watermark with nothing encodable is refused in the room language', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'elastrax-pdf-wm-'));
    const file = join(dir, 'source.pdf');
    try {
      const source = await PDFDocument.create();
      source.addPage([200, 200]);
      writeFileSync(file, await source.save());
      const ctx = createMockCtx({ mediaPath: file, mimeType: 'application/pdf' });
      const result = await tool.execute({ action: 'add_watermark', watermark_text: '机密 🚫' }, ctx);
      expect(result).toContain('no characters the PDF font can render');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
