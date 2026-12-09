import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { calendarItems, chatRooms } from '../src/db/schema';
import { Scheduler } from '../src/utils/Scheduler';

const ROOM_ID = 'cal-due-chat-1';
const ROOM_KEY = `room:whatsapp:${ROOM_ID}`;

type CalendarSweep = { processCalendarDue(): Promise<void> };

async function clearRows(): Promise<void> {
  await db.delete(calendarItems).where(eq(calendarItems.roomKey, ROOM_KEY));
  await db.delete(chatRooms).where(eq(chatRooms.id, ROOM_ID));
}

async function seedRoom(language: 'en' | 'id'): Promise<void> {
  await db.insert(chatRooms).values({
    id: ROOM_ID,
    platform: 'whatsapp',
    language,
    roomKey: ROOM_KEY,
    created_at: new Date(),
  });
}

async function seedItem(overrides: Partial<typeof calendarItems.$inferInsert> = {}): Promise<number> {
  const now = new Date();
  const inserted = await db.insert(calendarItems).values({
    roomKey: ROOM_KEY,
    platform: 'whatsapp',
    title: 'Bayar sewa',
    dueAt: new Date(now.getTime() - 60_000),
    createdBy: 'user-1',
    created_at: now,
    updatedAt: now,
    ...overrides,
  }).returning({ id: calendarItems.id });
  return inserted[0]!.id;
}

beforeEach(async () => {
  Scheduler.stop();
  const internals = Scheduler as unknown as { stopped: boolean; processing: boolean };
  internals.stopped = false;
  internals.processing = false;
  await clearRows();
});
afterEach(async () => {
  Scheduler.stop();
  await clearRows();
});

describe('Scheduler calendar due notifications', () => {
  test('sends once in the room language and marks the item notified', async () => {
    await seedRoom('id');
    const id = await seedItem();
    const sent: Array<{ room: string; text: string }> = [];
    Scheduler.registerSender('whatsapp', async (room, text) => { sent.push({ room, text }); });

    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.room).toBe(ROOM_ID);
      expect(sent[0]?.text).toContain('sudah jatuh tempo');
      expect(sent[0]?.text).toContain('Bayar sewa');

      const row = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(row?.notifiedAt).toBeInstanceOf(Date);

      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sent).toHaveLength(1);
    } finally {
      Scheduler.unregisterSender('whatsapp');
    }
  });

  test('never notifies a completed item', async () => {
    await seedRoom('en');
    const id = await seedItem({ doneAt: new Date() });
    const sender = mock(async () => {});
    Scheduler.registerSender('whatsapp', sender);

    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sender).not.toHaveBeenCalled();
      const row = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(row?.notifiedAt ?? null).toBeNull();
    } finally {
      Scheduler.unregisterSender('whatsapp');
    }
  });

  test('with no sender registered the item is deferred, not burned, and delivers once one appears', async () => {
    await seedRoom('en');
    const id = await seedItem({ title: 'Deferred' });
    // No sender for whatsapp registered: the claim must be cleared so a
    // later sweep (once the provider registers) can still deliver.
    await (Scheduler as unknown as CalendarSweep).processCalendarDue();
    const afterDefer = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
    expect(afterDefer?.notifiedAt ?? null).toBeNull();

    const sent: string[] = [];
    Scheduler.registerSender('whatsapp', async (_room, text) => { sent.push(text); });
    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sent).toHaveLength(1);
      const afterSend = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(afterSend?.notifiedAt).toBeInstanceOf(Date);
    } finally {
      Scheduler.unregisterSender('whatsapp');
    }
  });

  test('an item deferred past the cap stays retryable instead of being marked notified forever', async () => {
    // Regression (pass-23 C1): after CALENDAR_MAX_DEFERRALS (720) deferrals
    // the claim used to stay set permanently — a provider outage longer
    // than ~6h silently swallowed the ping. The item must remain
    // retryable (notifiedAt cleared) and deliver once a sender appears.
    await seedRoom('en');
    const id = await seedItem({ title: 'Long outage ping' });
    // Drive deferrals past the cap with no sender registered. Each sweep
    // defers once; 725 sweeps is cheap (one row) and exercises the reset.
    for (let i = 0; i < 725; i++) {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
    }
    const afterCap = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
    expect(afterCap?.notifiedAt ?? null).toBeNull();

    const sent: string[] = [];
    Scheduler.registerSender('whatsapp', async (_room, text) => { sent.push(text); });
    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('Long outage ping');
      const afterSend = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(afterSend?.notifiedAt).toBeInstanceOf(Date);
    } finally {
      Scheduler.unregisterSender('whatsapp');
    }
  });

  test('dead items do not starve newer due items past the batch bound', async () => {
    // Pass-23 review: ≥50 permanently unroutable items (no sender for
    // their platform) used to occupy every oldest-first batch forever
    // once they stayed retryable past the cap. Selection must page
    // past dead items so a live item behind them still delivers.
    await seedRoom('en');
    const deadRoom = 'room:telegram:cal-due-dead-1';
    await db.insert(chatRooms).values({
      id: 'cal-due-dead-1', platform: 'telegram', language: 'en', roomKey: deadRoom, created_at: new Date(),
    }).catch(() => undefined);
    const past = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 55; i++) {
      await db.insert(calendarItems).values({
        roomKey: deadRoom, platform: 'telegram', title: `Dead ${i}`,
        dueAt: past, createdBy: 'user-1', created_at: past, updatedAt: past,
      });
    }
    await seedItem({ title: 'Live behind the dead' });

    const sent: string[] = [];
    Scheduler.registerSender('whatsapp', async (_room, text) => { sent.push(text); });
    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(sent.some(text => text.includes('Live behind the dead'))).toBe(true);
    } finally {
      Scheduler.unregisterSender('whatsapp');
      await db.delete(calendarItems).where(eq(calendarItems.roomKey, deadRoom));
      await db.delete(chatRooms).where(eq(chatRooms.id, 'cal-due-dead-1'));
    }
  });

  test('a failed send is retried on the next sweep', async () => {
    await seedRoom('en');
    const id = await seedItem({ title: 'Retry me' });
    let attempts = 0;
    Scheduler.registerSender('whatsapp', async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('provider down');
    });

    try {
      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      const afterFailure = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(afterFailure?.notifiedAt ?? null).toBeNull();

      await (Scheduler as unknown as CalendarSweep).processCalendarDue();
      expect(attempts).toBe(2);
      const afterRetry = (await db.select().from(calendarItems).where(eq(calendarItems.id, id)))[0];
      expect(afterRetry?.notifiedAt).toBeInstanceOf(Date);
    } finally {
      Scheduler.unregisterSender('whatsapp');
    }
  });
});
