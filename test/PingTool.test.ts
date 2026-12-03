import { expect, test, describe, mock } from 'bun:test';
import { PingTool, formatUptime } from '../src/tools/PingTool';
import { MessageContext } from '../src/core/MessageContext';

describe('PingTool', () => {
  const createMockCtx = (overrides: Partial<MessageContext> = {}): MessageContext => ({
    platform: 'whatsapp',
    chatId: 'chat-1',
    senderId: 'user-1',
    senderName: 'User',
    text: '',
    isGroup: false,
    isBotMentioned: false,
    hasMedia: false,
    receivedAt: Date.now() - 100,
    language: 'en',
    reply: mock(async () => {}),
    react: mock(async () => {}),
    rawMessage: {},
    ...overrides,
  } as MessageContext);

  test('should have basic properties', () => {
    const tool = new PingTool();
    expect(tool.name).toBe('ping');
    expect(tool.description).toBeString();
    expect(tool.aliases).toContain('status');
    expect(tool.aliases).toContain('uptime');
    expect(tool.category).toBe('utility');
    expect(tool.permissions).toBe('user');
  });

  test('definition should match OpenAI schema', () => {
    const tool = new PingTool();
    const def = tool.definition;

    expect(def.type).toBe('function');
    expect(def.function.name).toBe('ping');
    expect(def.function.parameters.type).toBe('object');
  });

  test('execute returns string containing latency and uptime', async () => {
    const tool = new PingTool();
    const ctx = createMockCtx({ receivedAt: Date.now() - 100 });
    const result = await tool.execute({}, ctx);

    expect(result).toBeString();
    expect(result).toContain('ms');
    expect(result).toContain('Uptime');
  });

  test('execute with no receivedAt still works', async () => {
    const tool = new PingTool();
    const ctx = createMockCtx({ receivedAt: undefined });
    const result = await tool.execute({}, ctx);

    expect(result).toBeString();
    expect(result).toContain('ms');
  });
});

describe('formatUptime', () => {
  // D-10: OwnerTool used to keep a second `formatUptime(seconds)` with a
  // different output shape. Both now take milliseconds; pin the unit so a
  // future caller cannot reintroduce the 1000x mismatch.
  test('takes milliseconds, not seconds', () => {
    expect(formatUptime(0)).toBe('0s');
    expect(formatUptime(999)).toBe('0s');
    expect(formatUptime(1_000)).toBe('1s');
    expect(formatUptime(61_000)).toBe('1m 1s');
    expect(formatUptime(3_661_000)).toBe('1h 1m 1s');
    expect(formatUptime(90_061_000)).toBe('1d 1h 1m');
  });
});
