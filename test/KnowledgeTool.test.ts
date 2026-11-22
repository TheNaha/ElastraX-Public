import { expect, test, describe, mock } from 'bun:test';
import { KnowledgeTool } from '../src/tools/KnowledgeTool';
import { ParameterValidator } from '../src/tools/ParameterValidator';
import type { MessageContext } from '../src/core/MessageContext';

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

describe('KnowledgeTool', () => {
  test('should have basic properties', () => {
    const tool = new KnowledgeTool();
    expect(tool.name).toBe('knowledge');
    expect(tool.description).toBeString();
    expect(tool.aliases).toContain('kb');
    expect(tool.aliases).toContain('docs');
    expect(tool.category).toBe('productivity');
    expect(tool.permissions).toBe('user');
    expect(tool.groupOnly).toBe(true);
  });

  test('definition should match OpenAI schema', () => {
    const tool = new KnowledgeTool();
    const def = tool.definition;

    expect(def.type).toBe('function');
    expect(def.function.name).toBe('knowledge');
    expect(def.function.parameters.type).toBe('object');
    expect(def.function.parameters.required).toContain('action');
    expect(def.function.parameters.properties.action.enum).toEqual(['index', 'search', 'list', 'remove']);
  });

  test('execute without roomKey returns no_room error', async () => {
    const tool = new KnowledgeTool();
    const ctx = createMockCtx({ roomKey: undefined });
    const result = await tool.execute({ action: 'search', query: 'test' }, ctx);
    expect(result).toBeString();
    expect(result).toContain('room');
  });

  test('execute with search action and no query returns query_required', async () => {
    const tool = new KnowledgeTool();
    const ctx = createMockCtx({ roomKey: 'room:whatsapp:chat-1' });
    const result = await tool.execute({ action: 'search', query: '' }, ctx);
    expect(result).toBeString();
    expect(result).toContain('query');
  });

  test('execute with unknown action returns undefined gracefully', async () => {
    const tool = new KnowledgeTool();
    const ctx = createMockCtx({ roomKey: 'room:whatsapp:chat-1' });
    // @ts-expect-error: testing invalid action
    const result = await tool.execute({ action: 'invalid' }, ctx);
    expect(result).toBeString();
  });

  test('remove requires admin permission', async () => {
    const tool = new KnowledgeTool();
    const checkPermissions = mock(async () => false);
    const ctx = createMockCtx({
      roomKey: 'room:whatsapp:chat-1',
      isGroup: true,
      checkPermissions,
    });
    const result = await tool.execute({ action: 'remove' }, ctx);
    expect(checkPermissions).toHaveBeenCalledWith('admin');
    expect(result).toBeString();
    expect(result).toContain('admin');
  });

  test('index requires admin permission before touching media', async () => {
    const tool = new KnowledgeTool();
    const checkPermissions = mock(async () => false);
    const ctx = createMockCtx({
      roomKey: 'room:whatsapp:chat-1',
      isGroup: true,
      hasMedia: true,
      checkPermissions,
    });
    const result = await tool.execute({ action: 'index' }, ctx);
    expect(checkPermissions).toHaveBeenCalledWith('admin');
    expect(result).toContain('admin');
  });

  /**
   * An *omitted* `document_id` means "clear the whole knowledge base" and stays
   * that way, but a present-but-blank id used to collapse into the same branch —
   * a model that emitted `""` for "remove that one" wiped every document.
   */
  test('remove with a blank document_id refuses instead of clearing everything', async () => {
    const tool = new KnowledgeTool();
    const ctx = createMockCtx({
      roomKey: 'room:whatsapp:chat-1',
      isGroup: true,
      checkPermissions: mock(async () => true),
    });
    for (const documentId of ['', '   ']) {
      const result = await tool.execute({ action: 'remove', document_id: documentId }, ctx);
      expect(result).toBeString();
      expect(result).toContain('Use action index');
      expect(result).not.toContain('Cleared');
    }
  });

  // `/kb remove <id>` used to bind the id to `query` and leave `document_id`
  // undefined, and `removeRoomDocument(roomKey, undefined)` deletes every chunk
  // in the room. This is the most destructive slash-command bug in the tool.
  test('the slash parser binds a document id for remove', () => {
    const tool = new KnowledgeTool();
    const parsed = ParameterValidator.parseArgs(tool, 'remove abc123', 'kb');
    expect(parsed.action).toBe('remove');
    expect(parsed.document_id).toBe('abc123');
    expect(parsed.query).toBeUndefined();
  });

  test('the slash parser binds a search query', () => {
    const tool = new KnowledgeTool();
    const parsed = ParameterValidator.parseArgs(tool, 'search jellyfin tips', 'kb');
    expect(parsed.action).toBe('search');
    expect(parsed.query).toBe('jellyfin tips');
  });

  test('read-only actions do not require admin permission', async () => {
    const tool = new KnowledgeTool();
    const checkPermissions = mock(async () => false);
    const ctx = createMockCtx({
      roomKey: 'room:whatsapp:chat-1',
      isGroup: true,
      checkPermissions,
    });
    await tool.execute({ action: 'list' }, ctx);
    expect(checkPermissions).not.toHaveBeenCalled();
  });
});
