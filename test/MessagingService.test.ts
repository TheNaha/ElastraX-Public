import { describe, expect, test, beforeEach } from 'bun:test';
import * as schema from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { OutboxService } from '../src/messaging/OutboxService';
import { outboxKeyParts } from '../src/agent';
import { InboxService } from '../src/messaging/InboxService';

const { messageOutbox, messageInbox } = schema;

const NOW = Date.now();
const OLD_TS = NOW - 200_000;
const RECENT_TS = NOW;

describe('OutboxService.prune', () => {
  beforeEach(() => {
    db.delete(messageOutbox).run();
  });

  test('removes only terminal rows older than cutoff', async () => {
    await db.insert(messageOutbox).values({
      id: 'old-dead-letter', platform: 'whatsapp', chatRoomId: 'room-1',
      idempotencyKey: 'key-old-dl', payload: JSON.stringify({ text: 'old' }),
      state: 'dead_letter', attemptCount: 0, availableAt: OLD_TS,
      createdAt: OLD_TS, updatedAt: OLD_TS,
    }).run();
    await db.insert(messageOutbox).values({
      id: 'old-failed', platform: 'whatsapp', chatRoomId: 'room-1',
      idempotencyKey: 'key-old-failed', payload: JSON.stringify({ text: 'old' }),
      state: 'failed', attemptCount: 0, availableAt: OLD_TS,
      createdAt: OLD_TS, updatedAt: OLD_TS,
    }).run();
    await db.insert(messageOutbox).values({
      id: 'recent-dead-letter', platform: 'whatsapp', chatRoomId: 'room-1',
      idempotencyKey: 'key-recent-dl', payload: JSON.stringify({ text: 'recent' }),
      state: 'dead_letter', attemptCount: 0, availableAt: RECENT_TS,
      createdAt: RECENT_TS, updatedAt: RECENT_TS,
    }).run();
    await db.insert(messageOutbox).values({
      id: 'old-sent', platform: 'whatsapp', chatRoomId: 'room-1',
      idempotencyKey: 'key-old-sent', payload: JSON.stringify({ text: 'old' }),
      state: 'sent', attemptCount: 0, availableAt: OLD_TS,
      sentAt: OLD_TS, createdAt: OLD_TS, updatedAt: OLD_TS,
    }).run();

    const pruned = OutboxService.prune(100_000);
    // `failed` rows are still claimable (claim() has no age predicate), so only
    // the dead-letter row is terminal. Pruning `failed` here silently dropped a
    // queued reply whenever its platform was not operational for the window.
    expect(pruned).toBe(1);

    const remaining = db.select().from(messageOutbox).all().map(r => r.id);
    expect(remaining).toEqual(expect.arrayContaining(['recent-dead-letter', 'old-sent', 'old-failed']));
    expect(remaining).not.toEqual(expect.arrayContaining(['old-dead-letter']));
  });

  // Provider message ids are only unique within a chat (a Telegram message_id is
  // a per-chat counter). The agent's outbox key used to omit the room, so two
  // chats that both received message 100 hashed to one row; the conflict clause
  // then repointed it at the second chat and both replies went to dead_letter.
  test('the same provider message id in two rooms keeps two rows', () => {
    const first = OutboxService.enqueueDirectText('telegram', 'chat-a', 'answer A', ['100', 'user', 'chat-a']);
    const second = OutboxService.enqueueDirectText('telegram', 'chat-b', 'answer B', ['100', 'user', 'chat-b']);

    expect(second).not.toBe(first);
    const rows = db.select().from(messageOutbox).all();
    expect(rows).toHaveLength(2);
    const byChat = new Map(rows.map(row => [row.chatRoomId, row]));
    expect(byChat.get('chat-a')?.payload).toContain('answer A');
    expect(byChat.get('chat-b')?.payload).toContain('answer B');
  });

  test('the agent key includes the room', () => {
    expect(outboxKeyParts('100', 'user', 'chat-a')).not.toEqual(outboxKeyParts('100', 'user', 'chat-b'));
    // A provider that supplied no usable id still gets a distinct row per reply.
    expect(outboxKeyParts('unknown', 'assistant', 'chat-a')).not.toEqual(outboxKeyParts('unknown', 'assistant', 'chat-a'));
  });

  test('markEnqueuedSent records a delivered reply even when the provider id collides', () => {
    const now = Date.now();
    db.insert(messageOutbox).values({
      id: 'already-delivered',
      platform: 'telegram',
      chatRoomId: 'chat-collide',
      idempotencyKey: 'key-delivered',
      payload: JSON.stringify({ text: 'first' }),
      state: 'sent',
      attemptCount: 0,
      availableAt: now,
      providerMessageId: 'dup-1',
      sentAt: now,
      createdAt: now,
      updatedAt: now,
    }).run();

    const pendingId = OutboxService.enqueueDirectText('telegram', 'chat-collide', 'second', outboxKeyParts('2', 'assistant', 'chat-collide'));
    // The provider id is already recorded for this room, so the unique index
    // would reject the write. That must not throw (the caller would treat it as
    // a send failure and re-send a reply that was already delivered).
    expect(OutboxService.markEnqueuedSent(pendingId, 'dup-1')).toBe(true);

    const row = db.select().from(messageOutbox).all().find(entry => entry.id === pendingId)!;
    expect(row.state).toBe('sent');
    expect(row.providerMessageId).toBeNull();
  });

  test('does nothing when there are no terminal rows', async () => {
    const pruned = OutboxService.prune(100_000);
    expect(pruned).toBe(0);
  });

  test('does not treat a seconds-valued timestamp as 1970', async () => {
    // A row written through a path that stores seconds must survive a normal
    // age window; the raw comparison would see ~1.7e9 < cutoff and delete it.
    const secondsNow = Math.floor(Date.now() / 1000);
    const { sqlite } = await import('../src/db');
    sqlite.exec(
      `INSERT INTO message_outbox
         (id, platform, chat_room_id, room_key, idempotency_key, payload, state,
          available_at, created_at, updated_at)
       VALUES ('seconds-row', 'whatsapp', 'room-1', 'room:whatsapp:room-1', 'key-seconds', '{}',
               'dead_letter', ${secondsNow}, ${secondsNow}, ${secondsNow})`,
    );
    expect(OutboxService.prune(60_000)).toBe(0);
    // A ten-year window still leaves a "now" row alone.
    expect(OutboxService.prune(10 * 365 * 86_400_000)).toBe(0);
  });
});

describe('OutboxService.claim expired lease handling', () => {
  beforeEach(() => {
    db.delete(messageOutbox).run();
  });

  test('transitions expired leased rows with max attempts to dead_letter', async () => {
    const now = Date.now();
    await db.insert(messageOutbox).values({
      id: 'outbox-expired-max',
      platform: 'whatsapp',
      chatRoomId: 'room-1',
      roomKey: 'room:whatsapp:room-1',
      idempotencyKey: 'key-expired-max',
      payload: JSON.stringify({ text: 'test' }),
      state: 'leased',
      attemptCount: 5,
      availableAt: now - 100_000,
      leaseOwner: 'worker-old',
      leaseExpiresAt: now - 50_000,
      createdAt: now - 100_000,
      updatedAt: now - 50_000,
    }).run();

    const claimed = OutboxService.claim('worker-new', ['whatsapp'], 10);
    expect(claimed.find(c => c.id === 'outbox-expired-max')).toBeUndefined();

    const row = db.select().from(messageOutbox).where(eq(messageOutbox.id, 'outbox-expired-max')).all();
    expect(row[0]!.state).toBe('dead_letter');
    expect(row[0]!.lastError).toContain('max attempts reached');
  });
});

describe('InboxService.recoverStranded', () => {
  beforeEach(() => {
    db.delete(messageInbox).run();
  });

  test('marks old received rows as failed and releases expired processing leases', async () => {
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-1', eventKey: 'event-old-received', payload: '{}',
      state: 'received', attemptCount: 0, availableAt: OLD_TS, receivedAt: OLD_TS, createdAt: OLD_TS, updatedAt: OLD_TS,
    }).run();
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-1', eventKey: 'event-recent-received', payload: '{}',
      state: 'received', attemptCount: 0, availableAt: RECENT_TS, receivedAt: RECENT_TS, createdAt: RECENT_TS, updatedAt: RECENT_TS,
    }).run();
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-1', eventKey: 'event-expired-processing', payload: '{}',
      state: 'processing', attemptCount: 1, availableAt: RECENT_TS, receivedAt: OLD_TS, createdAt: OLD_TS, updatedAt: OLD_TS,
      leaseOwner: 'worker-1', leaseExpiresAt: OLD_TS, lastError: 'timeout',
    }).run();
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-1', eventKey: 'event-active-processing', payload: '{}',
      state: 'processing', attemptCount: 1, availableAt: RECENT_TS, receivedAt: RECENT_TS, createdAt: RECENT_TS, updatedAt: RECENT_TS,
      leaseOwner: 'worker-2', leaseExpiresAt: NOW + 100_000,
    }).run();

    const recovered = InboxService.recoverStranded(100_000);
    expect(recovered.received).toBe(1);
    expect(recovered.processing).toBe(1);

    const oldReceived = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-old-received')).all();
    expect(oldReceived[0]!.state).toBe('failed');
    expect(oldReceived[0]!.lastError).toBe('stranded: never claimed');

    const recentReceived = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-recent-received')).all();
    expect(recentReceived[0]!.state).toBe('received');

    const expiredProcessing = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-expired-processing')).all();
    expect(expiredProcessing[0]!.state).toBe('received');
    expect(expiredProcessing[0]!.leaseOwner).toBeNull();

    const activeProcessing = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-active-processing')).all();
    expect(activeProcessing[0]!.state).toBe('processing');
  });

  test('transitions to dead_letter when expired processing lease reaches max attempts', async () => {
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-1', eventKey: 'event-max-attempts-processing', payload: '{}',
      state: 'processing', attemptCount: 5, availableAt: RECENT_TS, receivedAt: OLD_TS, createdAt: OLD_TS, updatedAt: OLD_TS,
      leaseOwner: 'worker-1', leaseExpiresAt: OLD_TS, lastError: 'timeout',
    }).run();

    const recovered = InboxService.recoverStranded(100_000);
    expect(recovered.processing).toBe(1);

    const deadLetterRow = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-max-attempts-processing')).all();
    expect(deadLetterRow[0]!.state).toBe('dead_letter');
    expect(deadLetterRow[0]!.attemptCount).toBe(5);
    expect(deadLetterRow[0]!.lastError).toContain('max attempts exceeded');
  });

  test('does nothing when there are no stranded rows', async () => {
    const recovered = InboxService.recoverStranded(100_000);
    expect(recovered.received).toBe(0);
    expect(recovered.processing).toBe(0);
  });
});


describe('InboxService.admit', () => {
  const ctx = (messageId: string, chatId: string) => ({
    platform: 'whatsapp',
    chatId,
    senderId: 'user-1',
    messageId,
  }) as Parameters<typeof InboxService.admit>[0];

  beforeEach(() => {
    db.delete(messageInbox).run();
  });

  test('the same provider event is only admitted once', () => {
    const chatId = 'admit-same-event';
    const first = InboxService.admit(ctx('MSG-1', chatId));
    expect(first.accepted).toBe(true);

    const second = InboxService.admit(ctx('MSG-1', chatId));
    expect(second.id).toBe(first.id);
    expect(second.reason).toBe('duplicate');
    expect(db.select().from(messageInbox).where(eq(messageInbox.chatRoomId, chatId)).all()).toHaveLength(1);
  });
});

describe('InboxService.claim backoff', () => {
  beforeEach(() => {
    db.delete(messageInbox).run();
  });

  async function seedFailedInBackoff(): Promise<number> {
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-backoff', eventKey: 'event-backoff', payload: '{}',
      state: 'failed', attemptCount: 2, availableAt: Date.now() + 60_000,
      receivedAt: RECENT_TS, createdAt: RECENT_TS, updatedAt: RECENT_TS, lastError: 'provider error',
    }).run();
    const row = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-backoff')).all()[0]!;
    return Number(row.id);
  }

  test('a row inside its backoff window is not claimable by the normal path', async () => {
    const id = await seedFailedInBackoff();
    expect(InboxService.claim(id, 'worker-a')).toBe(false);
    const row = db.select().from(messageInbox).where(eq(messageInbox.id, id)).all()[0]!;
    expect(row.state).toBe('failed');
    expect(row.attemptCount).toBe(2);
  });

  test('a live redelivery may preempt the backoff (allowBackoff)', async () => {
    const id = await seedFailedInBackoff();
    expect(InboxService.claim(id, 'worker-a', { allowBackoff: true })).toBe(true);
    const row = db.select().from(messageInbox).where(eq(messageInbox.id, id)).all()[0]!;
    expect(row.state).toBe('processing');
    expect(row.attemptCount).toBe(3);
    expect(row.leaseOwner).toBe('worker-a');
  });

  test('allowBackoff never preempts a turn that is still running', async () => {
    await db.insert(messageInbox).values({
      platform: 'whatsapp', chatRoomId: 'room-backoff', eventKey: 'event-running', payload: '{}',
      state: 'processing', attemptCount: 1, availableAt: RECENT_TS,
      receivedAt: RECENT_TS, createdAt: RECENT_TS, updatedAt: RECENT_TS,
      leaseOwner: 'worker-live', leaseExpiresAt: Date.now() + 60_000,
    }).run();
    const row = db.select().from(messageInbox).where(eq(messageInbox.eventKey, 'event-running')).all()[0]!;
    expect(InboxService.claim(Number(row.id), 'worker-b', { allowBackoff: true })).toBe(false);
  });
});

describe('OutboxService idempotency conflicts', () => {
  const row = (id: string) => db.select().from(messageOutbox).where(eq(messageOutbox.id, id)).all()[0]!;

  beforeEach(() => {
    db.delete(messageOutbox).run();
  });

  /**
   * `enqueueDirectText` parks the row for `DIRECT_SEND_GRACE_MS` so the 1 s
   * poller cannot deliver it while the agent sends the message itself. That only
   * worked when the insert actually landed: a re-run of the same event found the
   * row already in `failed` with a past `available_at`, `DO NOTHING` left it
   * claimable, and the outbox delivered the previous text while the agent sent
   * the new one.
   */
  test('a retried direct send re-parks an existing failed row instead of leaving it claimable', () => {
    const key = ['message-without-id', 'assistant'];
    const id = OutboxService.enqueueDirectText('whatsapp', 'room-conflict', 'first draft', key);
    db.update(messageOutbox).set({ state: 'failed', availableAt: 0 }).where(eq(messageOutbox.id, id)).run();

    const again = OutboxService.enqueueDirectText('whatsapp', 'room-conflict', 'second draft', key);

    expect(again).toBe(id);
    const stored = row(id);
    expect(stored.availableAt).toBeGreaterThan(Date.now() + 5_000);
    expect(JSON.parse(stored.payload).text).toBe('second draft');
    expect(OutboxService.claim('worker-conflict', ['whatsapp'], 10).some(message => message.id === id)).toBe(false);
  });

  /**
   * A turn whose first attempt left a `failed` row can succeed by streaming.
   * `recordTextDelivered` said "delivered" only in a fresh row, so the leftover
   * `failed` row stayed claimable and the same text went out a second time.
   */
  test('recordTextDelivered promotes an existing retryable row so it is never re-sent', () => {
    const key = ['message-streamed', 'assistant'];
    const id = OutboxService.enqueueText('whatsapp', 'room-streamed', 'streamed answer', key);
    db.update(messageOutbox).set({ state: 'failed', availableAt: 0 }).where(eq(messageOutbox.id, id)).run();

    const recorded = OutboxService.recordTextDelivered('whatsapp', 'room-streamed', 'streamed answer', key);

    expect(recorded).toBe(id);
    expect(row(id).state).toBe('sent');
    expect(OutboxService.claim('worker-streamed', ['whatsapp'], 10).some(message => message.id === id)).toBe(false);
  });

  test('recordTextDelivered leaves a row that a worker is currently leased on', () => {
    // `leased` means the poller is delivering this row right now. Promoting it to
    // `sent` cleared the lease under that worker, whose own markSent then reported
    // "not owned" while the provider call was still in flight.
    const key = ['message-leased', 'assistant'];
    const id = OutboxService.enqueueText('whatsapp', 'room-leased', 'answer', key);
    const [claimed] = OutboxService.claim('worker-leased', ['whatsapp'], 10).filter(message => message.id === id);
    expect(claimed).toBeDefined();
    expect(row(id).state).toBe('leased');

    OutboxService.recordTextDelivered('whatsapp', 'room-leased', 'answer', key);

    const stored = row(id);
    expect(stored.state).toBe('leased');
  });

  test('a terminal row is not resurrected by a later enqueue', () => {
    const key = ['message-terminal', 'assistant'];
    const id = OutboxService.enqueueText('whatsapp', 'room-terminal', 'done', key);
    OutboxService.markEnqueuedSent(id, 'provider-1');

    const again = OutboxService.enqueueText('whatsapp', 'room-terminal', 'done', key);

    expect(again).toBe(id);
    expect(row(id).state).toBe('sent');
  });
});
