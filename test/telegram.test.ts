/**
 * Tests for the Telegram provider and the platform-aware owner fix.
 *
 * The two behaviours worth pinning:
 *  - `start()` must not report ready before it has authenticated, since the
 *    runtime admits providers into the sender registry on that signal. The
 *    WhatsApp provider used to resolve while still `starting` and was dropped on
 *    every boot, so this is the exact regression to avoid.
 *  - a platform whose ids cannot match `BOT_OWNER_JID` must still resolve an
 *    owner, otherwise a fresh Telegram or Discord deployment has no `owner` and
 *    every owner-only tool is unreachable there.
 */
import { describe, test, expect, beforeEach, afterAll, spyOn } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { MessageContext } from '../src/core/MessageContext';

const { AuthService } = await import('../src/utils/AuthService');
const { Context: GrammyContext } = await import('grammy');
const { chunkTelegramText, TELEGRAM_TEXT_LIMIT } = await import('../src/providers/telegramText');
const { TelegramProvider, telegramProviderDeps } = await import('../src/providers/telegram');

const originalToken = process.env.TELEGRAM_BOT_TOKEN;
const originalOwnerJid = process.env.BOT_OWNER_JID;
const originalOwnerTelegram = process.env.BOT_OWNER_TELEGRAM_ID;
const originalOwnerDiscord = process.env.BOT_OWNER_DISCORD_ID;

function clearOwnerEnv(): void {
  delete process.env.BOT_OWNER_JID;
  delete process.env.BOT_OWNER_TELEGRAM_ID;
  delete process.env.BOT_OWNER_DISCORD_ID;
}

beforeEach(() => {
  telegramProviderDeps.createBot = undefined;
  clearOwnerEnv();
});

describe('platform-aware owner resolution', () => {
  test('falls back to BOT_OWNER_JID when no platform-specific id is set', () => {
    process.env.BOT_OWNER_JID = '628123@s.whatsapp.net';
    expect(AuthService.resolveOwnerId('whatsapp')).toBe('628123@s.whatsapp.net');
    // With nothing platform-specific configured, the shared variable is used.
    expect(AuthService.resolveOwnerId('discord')).toBe('628123@s.whatsapp.net');
    expect(AuthService.resolveOwnerId('telegram')).toBe('628123@s.whatsapp.net');
  });

  test('a Telegram id never matches the WhatsApp-shaped variable', () => {
    // The bug this replaces: a numeric snowflake can never equal a JID, so a
    // fresh Telegram deployment silently had zero owners.
    process.env.BOT_OWNER_JID = '628123@s.whatsapp.net';
    expect(AuthService.resolveOwnerId('telegram')).not.toBe('123456789');
    process.env.BOT_OWNER_TELEGRAM_ID = '123456789';
    expect(AuthService.resolveOwnerId('telegram')).toBe('123456789');
    // …and WhatsApp is unaffected by the Telegram variable.
    expect(AuthService.resolveOwnerId('whatsapp')).toBe('628123@s.whatsapp.net');
  });

  test('supports a platform-specific Discord id', () => {
    process.env.BOT_OWNER_JID = '628123@s.whatsapp.net';
    process.env.BOT_OWNER_DISCORD_ID = '222222222222222222';
    expect(AuthService.resolveOwnerId('discord')).toBe('222222222222222222');
    expect(AuthService.resolveOwnerId('whatsapp')).toBe('628123@s.whatsapp.net');
  });

  test('trims whitespace and treats blank as unset', () => {
    process.env.BOT_OWNER_TELEGRAM_ID = '   ';
    expect(AuthService.resolveOwnerId('telegram')).toBeUndefined();
    process.env.BOT_OWNER_TELEGRAM_ID = ' 999 ';
    expect(AuthService.resolveOwnerId('telegram')).toBe('999');
  });

  test('returns undefined when nothing is configured', () => {
    clearOwnerEnv();
    expect(AuthService.resolveOwnerId('whatsapp')).toBeUndefined();
  });
});

describe('chunkTelegramText', () => {
  test('passes short text through unchanged', () => {
    expect(chunkTelegramText('hello')).toEqual(['hello']);
  });

  test('returns nothing for empty input', () => {
    expect(chunkTelegramText('')).toEqual([]);
  });

  test('splits text over the limit and loses nothing', () => {
    const text = 'a'.repeat(TELEGRAM_TEXT_LIMIT * 2 + 100);
    const chunks = chunkTelegramText(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_TEXT_LIMIT);
    expect(chunks.join('').length).toBe(text.length);
  });

  test('prefers a paragraph boundary when one is available', () => {
    const paragraph = 'x'.repeat(4000);
    const chunks = chunkTelegramText(`${paragraph}\n\n${'y'.repeat(4000)}`);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.endsWith('x')).toBe(true);
  });

  test('hard-splits unbroken text with no whitespace', () => {
    const chunks = chunkTelegramText('z'.repeat(TELEGRAM_TEXT_LIMIT + 50));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.length).toBe(TELEGRAM_TEXT_LIMIT);
  });

  test('respects a custom limit', () => {
    const chunks = chunkTelegramText('a'.repeat(250), 100);
    expect(chunks.every(chunk => chunk.length <= 100)).toBe(true);
  });
});

describe('TelegramProvider lifecycle', () => {
  test('reports not_configured without a token instead of throwing', async () => {
    // A deployment need not run Telegram; the gap must be visible in readiness
    // rather than aborting boot.
    delete process.env.TELEGRAM_BOT_TOKEN;
    const provider = new TelegramProvider();
    await provider.start();
    expect(provider.status).toBe('not_configured');
    expect(provider.isOperational).toBe(false);
    expect(provider.lastError).toBeNull();
  });

  test('reports the platform name', () => {
    expect(new TelegramProvider().name).toBe('telegram');
  });

  test('does not report running until the API authenticates', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    let fireOnStart: (() => void) | undefined;
    telegramProviderDeps.createBot = () => ({
      on: () => undefined,
      api: {} as never,
      stop: () => undefined,
      catch: () => undefined,
      start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
        // Long polling blocks until the test releases it, then grammy would
        // report the authenticated bot through onStart.
        await new Promise<void>(resolve => { fireOnStart = resolve; });
        await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
      },
    }) as never;

    const provider = new TelegramProvider();
    const started = provider.start();
    // Give the start() body a tick to register handlers and enter polling.
    await new Promise(resolve => setTimeout(resolve, 10));
    // The whole point: still starting, so the runtime must not admit it yet.
    expect(provider.status).toBe('starting');
    expect(provider.isOperational).toBe(false);

    (fireOnStart as (() => void) | undefined)?.();
    await started;
    // Only after the API authenticated may the provider be considered usable.
    expect(provider.status).toBe('running');
    expect(provider.isOperational).toBe(true);
    await provider.stop();
    expect(provider.status).toBe('stopped');
  });

  test('stop() is safe when never started', async () => {
    const provider = new TelegramProvider();
    await provider.stop();
    expect(provider.status).toBe('stopped');
  });

  test('sendMessage before start throws a lifecycle error', async () => {
    const provider = new TelegramProvider();
    await expect(provider.sendMessage('123', 'hi')).rejects.toThrow(/telegram/i);
  });

  test('context reply chunks oversized text across multiple messages', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    const sentMessages: Array<{ chatId: string; text: string; options: unknown }> = [];
    let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
    telegramProviderDeps.createBot = () => ({
      on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
        if (event === 'message') messageCallback = handler;
      },
      api: {
        sendMessage: async (chatId: string, text: string, options: unknown) => {
          sentMessages.push({ chatId, text, options });
          return { message_id: 100 + sentMessages.length };
        },
      } as never,
      stop: () => undefined,
      catch: () => undefined,
      start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
        await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
      },
    }) as never;

    const provider = new TelegramProvider();
    let receivedContext: MessageContext | null = null;
    provider.onMessage(async ctx => {
      receivedContext = ctx;
    });

    await provider.start();
    expect(messageCallback).toBeDefined();

    await messageCallback!({
      chat: { id: 12345, type: 'private' },
      from: { id: 67890, first_name: 'TestUser', is_bot: false },
      message: { message_id: 42, text: 'hello', date: 1000, from: { id: 67890, first_name: 'TestUser' }, entities: [] },
      date: 1000,
    });

    expect(receivedContext).not.toBeNull();
    const longText = 'x'.repeat(TELEGRAM_TEXT_LIMIT * 2 + 50);
    await receivedContext!.reply(longText);

    expect(sentMessages.length).toBeGreaterThanOrEqual(3);
    const firstOpts = sentMessages[0]?.options as { reply_parameters?: { message_id?: number } } | undefined;
    const secondOpts = sentMessages[1]?.options as { reply_parameters?: { message_id?: number } } | undefined;
    expect(firstOpts?.reply_parameters).toEqual({ message_id: 42 });
    expect(secondOpts?.reply_parameters).toBeUndefined();

    // Cross-chat send via sendToChat should omit reply_parameters
    sentMessages.length = 0;
    const sendToChat = receivedContext!.sendToChat;
    expect(sendToChat).toBeDefined();
    await sendToChat!('other-chat-999', 'cross-chat message');
    expect(sentMessages[0]?.chatId).toBe('other-chat-999');
    const crossOpts = sentMessages[0]?.options as { reply_parameters?: { message_id?: number } } | undefined;
    expect(crossOpts?.reply_parameters).toBeUndefined();

    await provider.stop();
  });

  test('a malformed text_mention entity without user does not drop the message', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
    telegramProviderDeps.createBot = () => ({
      api: { sendMessage: async () => undefined, sendChatAction: async () => undefined },
      catch: () => undefined,
      webhookCallback: () => async () => undefined,
      on: (event: string, cb?: (ctx: unknown) => Promise<void>) => {
        if (event === 'message') messageCallback = cb;
      },
      start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
        options?.onStart?.({ id: 999001, username: 'elastrax_bot' });
      },
    }) as never;

    const provider = new TelegramProvider();
    let receivedContext: MessageContext | null = null;
    provider.onMessage(async ctx => {
      receivedContext = ctx;
    });

    await provider.start();
    expect(messageCallback).toBeDefined();

    await messageCallback!({
      chat: { id: 12345, type: 'private' },
      from: { id: 67890, first_name: 'TestUser', is_bot: false },
      message: {
        message_id: 42,
        text: 'hello @someone',
        date: 1000,
        from: { id: 67890, first_name: 'TestUser' },
        // Malformed: a text_mention entity with no `user` (the old unchecked
        // cast threw here and dropped the whole message).
        entities: [{ type: 'text_mention', offset: 6, length: 8 }],
      },
      date: 1000,
    });

    expect(receivedContext).not.toBeNull();
    expect(receivedContext!.text).toBe('hello @someone');
    expect(receivedContext!.mentionedIds ?? []).toEqual([]);

    await provider.stop();
  });

  /**
   * Telegram answers 400 "message to be replied not found" when the original is
   * deleted for everyone in the seconds before the answer. The whole reply used
   * to be lost; it must fall back to a plain send.
   */
  test('retries the first chunk without reply_parameters when the replied message is gone', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    const sent: Array<{ text: string; options: unknown }> = [];
    let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
    telegramProviderDeps.createBot = () => ({
      on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
        if (event === 'message') messageCallback = handler;
      },
      api: {
        sendMessage: async (_chatId: string, text: string, options?: unknown) => {
          const replyParameters = (options as { reply_parameters?: unknown } | undefined)?.reply_parameters;
          if (replyParameters) {
            throw Object.assign(new Error('Bad Request: message to be replied not found'), {
              description: 'Bad Request: message to be replied not found',
            });
          }
          sent.push({ text, options });
          return { message_id: 500 + sent.length };
        },
      } as never,
      stop: () => undefined,
      catch: () => undefined,
      start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
        await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
      },
    }) as never;

    const provider = new TelegramProvider();
    let receivedContext: MessageContext | null = null;
    provider.onMessage(async ctx => {
      receivedContext = ctx;
    });
    await provider.start();

    await messageCallback!({
      chat: { id: 12345, type: 'private' },
      from: { id: 67890, first_name: 'TestUser', is_bot: false },
      message: { message_id: 42, text: 'hello', date: 1000, from: { id: 67890, first_name: 'TestUser' }, entities: [] },
      date: 1000,
    });

    await receivedContext!.reply('the answer that must survive');

    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe('the answer that must survive');
    expect((sent[0]?.options as { reply_parameters?: unknown } | undefined)?.reply_parameters).toBeUndefined();
    await provider.stop();
  });

  /**
   * `editMessage` split the text with `String.slice`, which cuts a surrogate pair
   * when an astral character straddles the limit: both halves rendered as U+FFFD.
   */
  test('editMessage splits long text on UTF-16 units', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
    const edits: string[] = [];
    const continuations: string[] = [];
    telegramProviderDeps.createBot = () => ({
      on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
        if (event === 'message') messageCallback = handler;
      },
      api: {
        sendMessage: async (_chatId: string, text: string) => {
          continuations.push(text);
          return { message_id: 900 + continuations.length };
        },
        editMessageText: async (_chatId: number, _messageId: number, text: string) => {
          edits.push(text);
          return true;
        },
      } as never,
      stop: () => undefined,
      catch: () => undefined,
      start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
        await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
      },
    }) as never;

    const provider = new TelegramProvider();
    let receivedContext: MessageContext | null = null;
    provider.onMessage(async ctx => {
      receivedContext = ctx;
    });
    await provider.start();

    await messageCallback!({
      chat: { id: 12345, type: 'private' },
      from: { id: 67890, first_name: 'TestUser', is_bot: false },
      message: { message_id: 42, text: 'hello', date: 1000, from: { id: 67890, first_name: 'TestUser' }, entities: [] },
      date: 1000,
    });

    // The emoji sits exactly across the limit, where a UTF-16 slice would cut it.
    // Telegram counts UTF-16 units, so the head stops one unit short of the emoji
    // instead of including it (4095 'a' + a 2-unit emoji exceeds 4096).
    const sentKey = await receivedContext!.sendMessage!('placeholder');
    continuations.length = 0;
    const longText = `${'a'.repeat(TELEGRAM_TEXT_LIMIT - 1)}😀 b`;
    await receivedContext!.editMessage!(sentKey, longText);

    expect(edits).toHaveLength(1);
    expect(edits[0]!.endsWith('a')).toBe(true);
    expect(edits[0]!.length).toBe(TELEGRAM_TEXT_LIMIT - 1);
    expect(edits[0]!.includes('\uFFFD')).toBe(false);
    expect(continuations).toHaveLength(1);
    expect(continuations[0]!.startsWith('\u2026 ')).toBe(true);
    expect(`${edits[0]}${continuations[0]!.replace(/^\u2026 /, '')}`).toBe(longText);
    await provider.stop();
  });

  // These drive the handler with a real `grammy` `Context`, not a plain object.
  // The media fields (`photo`, `video`, `document`, …) live on the message, not
  // on the Context, so a plain-object stand-in silently hides the class of bug
  // where the provider reads them off the Context instead of the message: every
  // Telegram attachment then reports `hasMedia: false` and no tool can reach it.
  describe('real grammy Context', () => {
    function makeContext(update: Record<string, unknown>): InstanceType<typeof GrammyContext> {
      return new GrammyContext(
        update as never,
        { callApi: async () => ({}) } as never,
        { id: 777, is_bot: true, first_name: 'ElastraX', username: 'elastrax_bot' } as never,
      );
    }

    function stubBot(): void {
      telegramProviderDeps.createBot = () => ({
        on: () => undefined,
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;
    }

    test('a photo message is reported as media', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(makeContext({
        update_id: 1,
        message: {
          message_id: 42,
          date: 1000,
          chat: { id: 12345, type: 'private' },
          from: { id: 67890, first_name: 'TestUser', is_bot: false },
          photo: [{ file_id: 'p1', file_size: 1234, width: 800, height: 600 }],
          entities: [],
        },
      }));

      expect(received).not.toBeNull();
      expect(received!.hasMedia).toBe(true);
      expect(received!.messageType).toBe('imageMessage');
      expect(received!.mediaAttachments).toHaveLength(1);
      expect(received!.mediaAttachments?.[0]?.providerId).toBe('p1');
      await provider.stop();
    });

    test('a failed unban after removal is reported instead of a clean success', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
          banChatMember: async () => true,
          // The member is banned (so removed) but can never rejoin.
          unbanChatMember: async () => { throw new Error('not enough rights'); },
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(new GrammyContext(
        {
          update_id: 9,
          message: {
            message_id: 44,
            date: 1000,
            chat: { id: -100123, type: 'supergroup', title: 'Group' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            text: 'remove him',
            entities: [],
          },
        } as never,
        { callApi: async () => ({}) } as never,
        { id: 777, is_bot: true, first_name: 'ElastraX', username: 'elastrax_bot' } as never,
      ));

      expect(received).not.toBeNull();
      await expect(received!.updateGroupParticipants!('remove', ['67890']))
        .rejects.toThrow(/could not lift their ban/);
      await provider.stop();
    });

    test('a sticker message is reported as media', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'stickers/file_0.webp' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(makeContext({
        update_id: 1,
        message: {
          message_id: 43,
          date: 1000,
          chat: { id: 12345, type: 'private' },
          from: { id: 67890, first_name: 'TestUser', is_bot: false },
          sticker: { file_id: 'st-1', file_size: 2048, emoji: '🙂', width: 512, height: 512, is_animated: false, is_video: false },
        },
      }));

      expect(received).not.toBeNull();
      expect(received!.hasMedia).toBe(true);
      expect(received!.messageType).toBe('stickerMessage');
      expect(received!.mediaAttachments?.[0]?.providerId).toBe('st-1');
      await provider.stop();
    });

    test('an animation (GIF) is reported as media', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'animations/file_0.mp4' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(makeContext({
        update_id: 1,
        message: {
          message_id: 44,
          date: 1000,
          chat: { id: 12345, type: 'private' },
          from: { id: 67890, first_name: 'TestUser', is_bot: false },
          animation: { file_id: 'anim-1', file_size: 4096, mime_type: 'video/mp4', width: 320, height: 240, duration: 2 },
        },
      }));

      expect(received).not.toBeNull();
      expect(received!.hasMedia).toBe(true);
      expect(received!.messageType).toBe('videoMessage');
      expect(received!.mediaAttachments?.[0]?.providerId).toBe('anim-1');
      await provider.stop();
    });

    test('a group reply to the bot message carries a from-me key', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(makeContext({
        update_id: 1,
        message: {
          message_id: 45,
          date: 1000,
          chat: { id: -100123, type: 'group' },
          from: { id: 67890, first_name: 'TestUser', is_bot: false },
          text: 'nice answer',
          reply_to_message: {
            message_id: 40,
            date: 900,
            chat: { id: -100123, type: 'group' },
            from: { id: 777, first_name: 'ElastraX', is_bot: true },
            text: 'the bot answer',
          },
        },
      }));

      const quoted = (received as MessageContext | null)?.quoted;
      const raw = quoted?.rawMessage as { key?: { fromMe?: boolean; message_id?: number } } | undefined;
      expect(raw?.key?.fromMe).toBe(true);
      expect(raw?.key?.message_id).toBe(40);
      await provider.stop();
    });

    test('start() asks Telegram for message_reaction updates', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      let startOptions: { allowed_updates?: string[] } | undefined;
      telegramProviderDeps.createBot = () => ({
        on: () => undefined,
        api: {} as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { allowed_updates?: string[]; onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          startOptions = options;
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      await provider.start();
      // Telegram excludes message_reaction from the default allowed_updates, so
      // the reaction handler is unreachable without this.
      expect(startOptions?.allowed_updates).toContain('message_reaction');
      expect(startOptions?.allowed_updates).toContain('message');
      await provider.stop();
    });

    test('a quoted photo is reported as media on the quoted message', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      await messageCallback!(makeContext({
        update_id: 2,
        message: {
          message_id: 43,
          date: 1000,
          chat: { id: 12345, type: 'private' },
          from: { id: 67890, first_name: 'TestUser', is_bot: false },
          text: 'look at this',
          reply_to_message: {
            message_id: 41,
            date: 900,
            chat: { id: 12345, type: 'private' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            photo: [{ file_id: 'q1', file_size: 99, width: 80, height: 60 }],
          },
          entities: [],
        },
      }));

      expect(received).not.toBeNull();
      expect(received!.quoted?.hasMedia).toBe(true);
      expect(received!.quoted?.messageType).toBe('imageMessage');
      expect(received!.quoted?.stanzaId).toBe('41');
      await provider.stop();
    });

    test('a quoted attachment is downloadable and lands on ctx.quoted', async () => {
      // The descriptor and the loader used to describe only the current message,
      // so replying to an image with "what is this?" gave the model a media note
      // and every media tool "Attachment not found".
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const quotedPath = join(tmpdir(), `elastrax-quoted-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      writeFileSync(quotedPath, Buffer.from([1, 2, 3, 4]));

      const provider = new TelegramProvider();
      // The telegram download seam is stubbed rather than the global media store,
      // so this test cannot race another file's `mediaStorageDeps` spy.
      const downloadSpy = spyOn(
        provider as unknown as { downloadToStorage: (message: unknown) => Promise<{ mediaPath: string; mime: string } | null> },
        'downloadToStorage',
      ).mockResolvedValue({ mediaPath: quotedPath, mime: 'image/jpeg' });
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      try {
        await messageCallback!(makeContext({
          update_id: 3,
          message: {
            message_id: 44,
            date: 1000,
            chat: { id: 12345, type: 'private' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            text: 'what is this?',
            reply_to_message: {
              message_id: 41,
              date: 900,
              chat: { id: 12345, type: 'private' },
              from: { id: 67890, first_name: 'TestUser', is_bot: false },
              photo: [{ file_id: 'q1', file_size: 99, width: 80, height: 60 }],
            },
            entities: [],
          },
        }));

        const quotedDescriptor = received!.mediaAttachments?.find(entry => entry.origin === 'quoted');
        expect(quotedDescriptor).toBeDefined();

        const bytes = await received!.downloadMedia!(quotedDescriptor!.id);
        expect(bytes ? Array.from(bytes) : null).toEqual([1, 2, 3, 4]);
        // The load also reflects onto ctx.quoted for the tools that read
        // `quoted.mediaPath` instead of calling downloadMedia.
        expect(received!.quoted?.mediaPath).toBe(quotedPath);
        expect(quotedDescriptor!.state).toBe('ready');
      } finally {
        downloadSpy.mockRestore();
        rmSync(quotedPath, { force: true });
        await provider.stop();
      }
    });

    test('selecting the quoted attachment makes it the tool target', async () => {
      // The selection used to record only the id. `resolveTargetMedia` then found
      // the *current* message's cached path first, so a tool asked to process the
      // quoted image silently processed the current one.
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'photos/file_0.jpg' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const currentPath = join(tmpdir(), `elastrax-current-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      const quotedPath = join(tmpdir(), `elastrax-quoted-sel-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      writeFileSync(currentPath, Buffer.from([9, 9, 9]));
      writeFileSync(quotedPath, Buffer.from([1, 2, 3, 4]));

      const provider = new TelegramProvider();
      const downloadSpy = spyOn(
        provider as unknown as { downloadToStorage: (message: unknown) => Promise<{ mediaPath: string; mime: string } | null> },
        'downloadToStorage',
      ).mockImplementation(async (message: unknown) => {
        const id = (message as { message_id?: number }).message_id;
        return id === 41
          ? { mediaPath: quotedPath, mime: 'image/jpeg' }
          : { mediaPath: currentPath, mime: 'image/jpeg' };
      });
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();

      try {
        await messageCallback!(makeContext({
          update_id: 4,
          message: {
            message_id: 44,
            date: 1000,
            chat: { id: 12345, type: 'private' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            text: 'compare these',
            photo: [{ file_id: 'c1', file_size: 99, width: 80, height: 60 }],
            reply_to_message: {
              message_id: 41,
              date: 900,
              chat: { id: 12345, type: 'private' },
              from: { id: 67890, first_name: 'TestUser', is_bot: false },
              photo: [{ file_id: 'q1', file_size: 99, width: 80, height: 60 }],
            },
            entities: [],
          },
        }));

        const quotedDescriptor = received!.mediaAttachments?.find(entry => entry.origin === 'quoted');
        expect(quotedDescriptor).toBeDefined();

        await received!.selectMediaAttachment!(quotedDescriptor!.id);

        expect(received!.mediaPath).toBe(quotedPath);
        expect(received!.quoted?.mediaPath).toBe(quotedPath);
        expect(quotedDescriptor!.state).toBe('ready');
        // An id that matches nothing is a caller error, as on the other providers.
        await expect(received!.downloadMedia!('missing:telegram:1')).rejects.toThrow(/Attachment not found/);
      } finally {
        downloadSpy.mockRestore();
        rmSync(currentPath, { force: true });
        rmSync(quotedPath, { force: true });
        await provider.stop();
      }
    });

    test('a skipped oversized attachment is an error, not "no media"', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'documents/file_0.bin' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();
      try {
        await messageCallback!(makeContext({
          update_id: 9,
          message: {
            message_id: 90,
            date: 1000,
            chat: { id: 12345, type: 'private' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            document: {
              file_id: 'big',
              file_name: 'big.bin',
              mime_type: 'application/octet-stream',
              file_size: 201 * 1024 * 1024,
            },
            entities: [],
          },
        }));

        expect(received!.mediaAttachments?.[0]?.state).toBe('skipped');
        // WhatsApp and Discord raise for this case; returning null made a file
        // the bot refused to download look like a message with no attachment.
        await expect(received!.downloadMedia!()).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      } finally {
        await provider.stop();
      }
    });

    test('an explicitly selected oversized quoted attachment is an error, not null', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'test-token';
      stubBot();
      let messageCallback: ((ctx: unknown) => Promise<void>) | undefined;
      telegramProviderDeps.createBot = () => ({
        on: (event: string, handler: (ctx: unknown) => Promise<void>) => {
          if (event === 'message') messageCallback = handler;
        },
        api: {
          getFile: async () => ({ file_path: 'documents/file_0.bin' }),
          sendMessage: async () => ({ message_id: 1 }),
        } as never,
        stop: () => undefined,
        catch: () => undefined,
        start: async (options?: { onStart?: (info: { id: number; username: string }) => Promise<void> }) => {
          await options?.onStart?.({ id: 777, username: 'elastrax_bot' });
        },
      }) as never;

      const provider = new TelegramProvider();
      let received: MessageContext | null = null;
      provider.onMessage(async ctx => { received = ctx; });
      await provider.start();
      try {
        await messageCallback!(makeContext({
          update_id: 10,
          message: {
            message_id: 91,
            date: 1000,
            chat: { id: 12345, type: 'private' },
            from: { id: 67890, first_name: 'TestUser', is_bot: false },
            text: 'what is this?',
            reply_to_message: {
              message_id: 41,
              date: 900,
              chat: { id: 12345, type: 'private' },
              from: { id: 67890, first_name: 'TestUser', is_bot: false },
              document: {
                file_id: 'big-quoted',
                file_name: 'big-quoted.bin',
                mime_type: 'application/octet-stream',
                file_size: 201 * 1024 * 1024,
              },
            },
            entities: [],
          },
        }));

        const quoted = received!.mediaAttachments?.find(entry => entry.origin === 'quoted');
        expect(quoted?.state).toBe('skipped');
        await expect(received!.downloadMedia!(quoted!.id)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
      } finally {
        await provider.stop();
      }
    });
  });
});

afterAll(() => {
  if (originalToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalToken;
  if (originalOwnerJid === undefined) delete process.env.BOT_OWNER_JID;
  else process.env.BOT_OWNER_JID = originalOwnerJid;
  if (originalOwnerTelegram === undefined) delete process.env.BOT_OWNER_TELEGRAM_ID;
  else process.env.BOT_OWNER_TELEGRAM_ID = originalOwnerTelegram;
  if (originalOwnerDiscord === undefined) delete process.env.BOT_OWNER_DISCORD_ID;
  else process.env.BOT_OWNER_DISCORD_ID = originalOwnerDiscord;
});
