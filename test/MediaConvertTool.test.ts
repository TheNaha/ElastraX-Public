import { expect, test, describe, mock, spyOn, afterEach } from 'bun:test';
import { MessageContext } from '../src/core/MessageContext';
import { MediaConvertTool } from '../src/tools/MediaConvertTool';
import { FFmpegConverter } from '../src/utils/FFmpegConverter';
import { mediaResolveDeps } from '../src/utils/mediaResolve';

// `mediaResolveDeps` is patched by plain assignment, never `spyOn(fs, …)`:
// restoring a stub on the shared native module leaks into other files (see
// test/TranscribeTool.test.ts). The originals are captured from the seam
// itself and restored in afterEach.
const originalExistsSync = mediaResolveDeps.existsSync;
const originalReadFile = mediaResolveDeps.readFile;

afterEach(() => {
  mediaResolveDeps.existsSync = originalExistsSync;
  mediaResolveDeps.readFile = originalReadFile;
});

function stubMediaOnDisk(): void {
  mediaResolveDeps.existsSync = () => true;
  mediaResolveDeps.readFile = (async () => Buffer.from('input-data')) as never;
}

describe('MediaConvertTool', () => {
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
    rawMessage: {},
    ...overrides,
  } as MessageContext);

  test('should have basic properties', () => {
    const tool = new MediaConvertTool();
    expect(tool.name).toBe('convert_media');
    expect(tool.description).toBeString();
    expect(tool.aliases).toContain('convert');
    expect(tool.aliases).toContain('cv');
    expect(tool.category).toBe('media');
    expect(tool.permissions).toBe('user');
  });

  test('definition should match OpenAI schema', () => {
    const tool = new MediaConvertTool();
    const def = tool.definition;

    expect(def.type).toBe('function');
    expect(def.function.name).toBe('convert_media');
    expect(def.function.parameters.required).toContain('format');
  });

  describe('execute', () => {
    test('should return error for unsupported format', async () => {
      const tool = new MediaConvertTool();
      const ctx = createMockCtx({ sendMedia: mock(async () => {}) });
      const result = await tool.execute({ format: 'xyz' }, ctx);

      expect(result).toContain('Unsupported');
    });

    test('should return not_supported when sendMedia is not available', async () => {
      const tool = new MediaConvertTool();
      const ctx = createMockCtx({ sendMedia: undefined });
      const result = await tool.execute({ format: 'mp3' }, ctx);

      expect(result).toContain('not supported');
    });

    test('should return no_media when no media and no downloadMedia', async () => {
      const tool = new MediaConvertTool();
      const ctx = createMockCtx({
        sendMedia: mock(async () => {}),
        mediaPath: undefined,
        downloadMedia: undefined,
      });
      const result = await tool.execute({ format: 'mp3' }, ctx);

      expect(result).toContain('attach');
    });

    test('should call FFmpegConverter.convertPath and sendMedia with valid media', async () => {
      const tool = new MediaConvertTool();
      const convertSpy = spyOn(FFmpegConverter, 'convertPath').mockResolvedValue('/tmp/out.mp3');
      stubMediaOnDisk();
      const mockSendMedia = mock(async () => {});
      const ctx = createMockCtx({
        sendMedia: mockSendMedia,
        mediaPath: '/tmp/test.mp4',
        mimeType: 'video/mp4',
      });
      const result = await tool.execute({ format: 'mp3' }, ctx);

      expect(convertSpy).toHaveBeenCalled();
      expect(mockSendMedia).toHaveBeenCalled();
      expect(result).toContain('complete');
      convertSpy.mockRestore();
    });

    test('folds a resolution override into the format filter chain instead of adding a second -vf', async () => {
      const tool = new MediaConvertTool();
      const convertSpy = spyOn(FFmpegConverter, 'convertPath').mockResolvedValue('/tmp/out.gif');
      stubMediaOnDisk();
      const ctx = createMockCtx({
        sendMedia: mock(async () => {}),
        mediaPath: '/tmp/test.mp4',
        mimeType: 'video/mp4',
      });

      await tool.execute({ format: 'gif', resolution: '720p' }, ctx);

      const args = convertSpy.mock.calls[0]![2] as string[];
      // ffmpeg keeps only the last -vf; a second one dropped the gif palette chain.
      expect(args.filter(arg => arg === '-vf')).toHaveLength(1);
      const filterChain = args[args.indexOf('-vf') + 1]!;
      expect(filterChain).toContain('fps=10');
      expect(filterChain).toContain('scale=-2:720');

      convertSpy.mockRestore();
    });
  });
});
