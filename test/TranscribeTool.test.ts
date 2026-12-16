import { expect, test, describe, mock, beforeEach, afterEach } from 'bun:test';
import { MessageContext } from '../src/core/MessageContext';
import { TranscribeTool } from '../src/tools/TranscribeTool';
import { mediaStorageDeps } from '../src/utils/MediaStorage';
import { mediaResolveDeps } from '../src/utils/mediaResolve';

// Captured from the seam itself. The deps are patched by plain assignment, not
// `spyOn`: spying on Bun's native `fs/promises` function and restoring it left
// the property pointing at a stub that returned `undefined` for the rest of the
// process, so every later file that read media through `mediaStorageDeps`
// failed. Plain assignment round-trips the original function intact.
const originalMediaStorageStat = mediaStorageDeps.stat;
const originalMediaStorageOpen = mediaStorageDeps.open;

describe('TranscribeTool', () => {
  const originalFetch = global.fetch;
  const savedEndpoint = process.env.TRANSCRIBE_ENDPOINT;
  const savedApiKey = process.env.TRANSCRIBE_API_KEY;
  const originalResolveExists = mediaResolveDeps.existsSync;
  let mediaReadCount: number;

  beforeEach(() => {
    global.fetch = originalFetch;
    process.env.TRANSCRIBE_ENDPOINT = savedEndpoint;
    process.env.TRANSCRIBE_API_KEY = savedApiKey;
    mediaResolveDeps.existsSync = () => true;
    mediaStorageDeps.stat = (async () => ({ isFile: () => true, size: 8 })) as never;
    mediaReadCount = 0;
    mediaStorageDeps.open = (async () => ({
      read: async (buffer: Buffer) => {
        if (mediaReadCount++ > 0) return { bytesRead: 0 };
        buffer.set(Buffer.from([0x4f, 0x67, 0x67, 0x53, 0, 2, 0, 0]));
        return { bytesRead: 8 };
      },
      close: async () => undefined,
    })) as never;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env.TRANSCRIBE_ENDPOINT = savedEndpoint;
    process.env.TRANSCRIBE_API_KEY = savedApiKey;
    mediaResolveDeps.existsSync = originalResolveExists;
    mediaStorageDeps.stat = originalMediaStorageStat;
    mediaStorageDeps.open = originalMediaStorageOpen;
  });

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
    reply: mock(async () => {}),
    react: mock(async () => {}),
    mediaReady: Promise.resolve(),
    mediaPath: '/tmp/audio.ogg',
    mimeType: 'audio/ogg',
    rawMessage: {},
    ...overrides,
  } as MessageContext);

  test('should have basic properties', () => {
    const tool = new TranscribeTool();
    expect(tool.name).toBe('transcribe_audio');
    expect(tool.description).toBeString();
    expect(tool.aliases).toContain('transcribe');
    expect(tool.aliases).toContain('stt');
    expect(tool.category).toBe('utility');
    expect(tool.permissions).toBe('user');
  });

  test('definition should match OpenAI schema', () => {
    const tool = new TranscribeTool();
    const def = tool.definition;

    expect(def.type).toBe('function');
    expect(def.function.name).toBe('transcribe_audio');
    expect(def.function.parameters.type).toBe('object');
  });

  test('should return not_supported when TRANSCRIBE_ENDPOINT is not set', async () => {
    delete process.env.TRANSCRIBE_ENDPOINT;
    const tool = new TranscribeTool();
    const ctx = createMockCtx();
    const result = await tool.execute({}, ctx);

    expect(result).toContain('not configured');
  });

  test('should return transcription when endpoint is configured', async () => {
    process.env.TRANSCRIBE_ENDPOINT = 'https://api.example.com/transcribe';
    // A real Response always carries headers and a body; the transcription client
    // reads the body through the shared bounded reader, so the double has to
    // model a response rather than just `json()`.
    global.fetch = mock(async () => new Response(JSON.stringify({ text: 'hello world' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;

    const tool = new TranscribeTool();
    const ctx = createMockCtx();
    const result = await tool.execute({}, ctx);

    expect(result).toContain('hello world');
  });

  test('should return error when fetch fails', async () => {
    process.env.TRANSCRIBE_ENDPOINT = 'https://api.example.com/transcribe';
    global.fetch = mock(async () => ({
      ok: false,
      status: 500,
    })) as unknown as typeof fetch;

    const tool = new TranscribeTool();
    const ctx = createMockCtx();
    const result = await tool.execute({}, ctx);

    expect(result).toContain('failed');
  });

  test('should return no_media when no media path is available', async () => {
    process.env.TRANSCRIBE_ENDPOINT = 'https://api.example.com/transcribe';
    mediaResolveDeps.existsSync = () => false;

    const tool = new TranscribeTool();
    const ctx = createMockCtx({
      mediaPath: undefined,
      quoted: undefined,
    });
    const result = await tool.execute({}, ctx);

    expect(result).toContain('attach');
  });
});
