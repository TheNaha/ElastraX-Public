import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/db';
import { chatRooms, webhookRules } from '../src/db/schema';
import {
  createWebhookRule,
  deleteWebhookRule,
  listEnabledRules,
  parseRuleFilter,
  setWebhookRuleEnabled,
} from '../src/db/webhookRules';
import { matchesFilter } from '../src/webhooks/template';
import { matchWebhookRule, runWebhookAgentRule } from '../src/webhooks/agentRules';
import { Scheduler } from '../src/utils/Scheduler';
import {
  actionCreateWebhookRule,
  actionDeleteWebhookRule,
  actionSetWebhookRuleEnabled,
  webhookRuleInventory,
} from '../src/admin/data';
import { WebhookServer } from '../src/webhooks/WebhookServer';
import { parseWebhookConfig } from '../src/webhooks/config';
import { setWebhookTemplate } from '../src/db/webhookTemplates';
import type { WebhookDeliveryJob, WebhookDestination } from '../src/webhooks/types';

const ROOM_ID = 'rule-room-1';
const ROOM_KEY = `room:whatsapp:${ROOM_ID}`;

async function clearRows(): Promise<void> {
  await db.delete(webhookRules).where(eq(webhookRules.roomKey, ROOM_KEY));
  await db.delete(chatRooms).where(inArray(chatRooms.id, [ROOM_ID]));
}

beforeEach(async () => {
  await clearRows();
  await db.insert(chatRooms).values({
    id: ROOM_ID,
    platform: 'whatsapp',
    language: 'en',
    roomKey: ROOM_KEY,
    created_at: new Date(),
  });
});

afterEach(async () => {
  // `Scheduler` is a process-global singleton: a runner left registered here
  // leaks into later files in the same worker.
  Scheduler.registerTaskRunner(null);
  await clearRows();
});

describe('rule filter parsing and matching', () => {
  test('parses {field, equals} and rejects malformed shapes', () => {
    expect(parseRuleFilter(JSON.stringify({ field: 'repo.name', equals: 'x' }))).toEqual({ field: 'repo.name', equals: 'x' });
    expect(parseRuleFilter('')).toBeNull();
    expect(parseRuleFilter('not json')).toBeNull();
    expect(parseRuleFilter(JSON.stringify({ field: '', equals: 'x' }))).toBeNull();
    expect(parseRuleFilter(JSON.stringify({ field: 'a' }))).toBeNull();
    expect(parseRuleFilter(null)).toBeNull();
  });

  test('matches a nested dotted path and never a missing one', () => {
    const payload = { repository: { full_name: 'owner/repo' }, count: 3 };
    expect(matchesFilter(payload, { field: 'repository.full_name', equals: 'owner/repo' })).toBe(true);
    expect(matchesFilter(payload, { field: 'repository.full_name', equals: 'other/repo' })).toBe(false);
    expect(matchesFilter(payload, { field: 'repository.missing', equals: 'x' })).toBe(false);
    expect(matchesFilter(payload, { field: 'count', equals: '3' })).toBe(true);
  });
});

describe('webhook rules store', () => {
  test('create, list, disable, delete', () => {
    const id = createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize', filter: { field: 'event', equals: 'push' } });
    expect(id).toBeGreaterThan(0);
    expect(listEnabledRules(ROOM_KEY, 'github')).toHaveLength(1);
    expect(listEnabledRules(ROOM_KEY, 'seerr')).toHaveLength(0);

    expect(setWebhookRuleEnabled(id, false)).toBe(true);
    expect(listEnabledRules(ROOM_KEY, 'github')).toHaveLength(0);
    expect(setWebhookRuleEnabled(id, true)).toBe(true);
    expect(listEnabledRules(ROOM_KEY, 'github')).toHaveLength(1);

    expect(deleteWebhookRule(id)).toBe(true);
    expect(deleteWebhookRule(id)).toBe(false);
  });

  test('malformed stored filter is skipped, not matched against everything', () => {
    db.insert(webhookRules).values({
      roomKey: ROOM_KEY,
      source: 'github',
      eventFilter: 'not json',
      instruction: 'x',
      enabled: true,
      created_at: new Date(),
      updatedAt: new Date(),
    }).run();
    expect(matchWebhookRule(ROOM_KEY, 'github', { event: 'push' })).toBeNull();
  });
});

describe('runWebhookAgentRule', () => {
  test('runs the registered runner with sanitized payload and no secrets', async () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize the push.' });
    const seen: Array<{ instruction: string; roomKey: string; platform: string }> = [];
    Scheduler.registerTaskRunner(async request => {
      seen.push({ instruction: request.instruction, roomKey: request.roomKey, platform: request.platform });
    });

    const ran = await runWebhookAgentRule({
      roomKey: ROOM_KEY,
      platform: 'whatsapp',
      remoteRoomId: ROOM_ID,
      language: 'en',
      source: 'github',
      payload: { event: 'push', api_key: 'super-secret', commit: { message: 'fix' } },
    });

    expect(ran).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.instruction).toContain('Summarize the push.');
    expect(seen[0]?.instruction).toContain('untrusted');
    expect(seen[0]?.instruction).not.toContain('super-secret');
    expect(seen[0]?.roomKey).toBe(ROOM_KEY);
  });

  test('returns false without a runner so the caller can fall back', async () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize.' });
    const ran = await runWebhookAgentRule({
      roomKey: ROOM_KEY,
      platform: 'whatsapp',
      remoteRoomId: ROOM_ID,
      language: 'en',
      source: 'github',
      payload: { event: 'push' },
    });
    expect(ran).toBe(false);
  });

  test('returns false when no rule matches', async () => {
    Scheduler.registerTaskRunner(async () => { throw new Error('must not run'); });
    const ran = await runWebhookAgentRule({
      roomKey: ROOM_KEY,
      platform: 'whatsapp',
      remoteRoomId: ROOM_ID,
      language: 'en',
      source: 'seerr',
      payload: { event: 'push' },
    });
    expect(ran).toBe(false);
  });

  test('a throwing runner falls back instead of propagating', async () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize.' });
    Scheduler.registerTaskRunner(async () => { throw new Error('provider down'); });
    const ran = await runWebhookAgentRule({
      roomKey: ROOM_KEY,
      platform: 'whatsapp',
      remoteRoomId: ROOM_ID,
      language: 'en',
      source: 'github',
      payload: { event: 'push' },
    });
    expect(ran).toBe(false);
  });
});

describe('admin webhook rule actions', () => {
  test('create validates input and lists the rule', () => {
    expect(actionCreateWebhookRule({ roomKey: '', source: 'github', instruction: 'x' }).ok).toBe(false);
    expect(actionCreateWebhookRule({ roomKey: ROOM_KEY, source: 'nope', instruction: 'x' }).ok).toBe(false);
    expect(actionCreateWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: '' }).ok).toBe(false);
    expect(actionCreateWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'x', field: 'a', equals: '' }).ok).toBe(false);
    expect(actionCreateWebhookRule({ roomKey: 'room:whatsapp:nobody', source: 'github', instruction: 'x' }).ok).toBe(false);

    const created = actionCreateWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize', field: 'event', equals: 'push' });
    expect(created.ok).toBe(true);
    const inv = webhookRuleInventory();
    const row = inv.rules.find(r => r.roomKey === ROOM_KEY);
    expect(row?.filter).toEqual({ field: 'event', equals: 'push' });
    expect(row?.enabled).toBe(true);
    expect(inv.sources).toContain('github');
  });

  test('toggle and delete report unknown ids', () => {
    const id = createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize' });
    expect(actionSetWebhookRuleEnabled(id, false).ok).toBe(true);
    expect(actionSetWebhookRuleEnabled(999_999, false).ok).toBe(false);
    expect(actionDeleteWebhookRule(id).ok).toBe(true);
    expect(actionDeleteWebhookRule(id).ok).toBe(false);
    expect(actionDeleteWebhookRule('abc').ok).toBe(false);
  });
});

describe('dispatch partitioning', () => {
  type PartitionHelpers = {
    splitRuleDestinations(job: WebhookDeliveryJob): {
      ruleTargets: Array<{ destination: WebhookDestination; roomKey: string; platform: string; rule: { id: number } }>;
      remaining: WebhookDestination[];
    };
    runRuleOrDeliver(
      job: WebhookDeliveryJob,
      target: { destination: WebhookDestination; platform: string; roomKey: string; rule: { id: number } },
      completeReplay?: () => void,
    ): Promise<void>;
  };
  const helpers = new WebhookServer() as unknown as PartitionHelpers;

  function job(payload: Record<string, unknown>): WebhookDeliveryJob {
    return {
      eventId: 'evt-1',
      route: 'github',
      source: 'github',
      text: 'adapter text',
      payload,
      destinations: [{ chatRoomId: ROOM_ID, platform: 'whatsapp', roomKey: ROOM_KEY, language: 'en' }],
      receivedAt: new Date().toISOString(),
    };
  }

  test('a matching rule claims its destination and leaves nothing to deliver', () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize', filter: { field: 'event', equals: 'push' } });
    Scheduler.registerTaskRunner(async () => {});
    const { ruleTargets, remaining } = helpers.splitRuleDestinations(job({ event: 'push' }));
    expect(ruleTargets).toHaveLength(1);
    expect(remaining).toHaveLength(0);
  });

  test('a non-matching payload keeps every destination on the template path', () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize', filter: { field: 'event', equals: 'push' } });
    Scheduler.registerTaskRunner(async () => {});
    const { ruleTargets, remaining } = helpers.splitRuleDestinations(job({ event: 'issues' }));
    expect(ruleTargets).toHaveLength(0);
    expect(remaining).toHaveLength(1);
  });

  test('without a runner nothing is claimed, so templates still deliver', () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize' });
    const { ruleTargets, remaining } = helpers.splitRuleDestinations(job({ event: 'push' }));
    expect(ruleTargets).toHaveLength(0);
    expect(remaining).toHaveLength(1);
  });

  test('a failed run falls back through the enqueuer when one is configured', async () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize' });
    Scheduler.registerTaskRunner(async () => { throw new Error('provider down'); });
    const server = new WebhookServer();
    // The fallback reads `enqueueTimeoutMs` via requireConfig(); production
    // sets this in start(), which the test does not run.
    (server as unknown as { config: unknown }).config = parseWebhookConfig(process.env, Date.now());
    const enqueued: unknown[] = [];
    server.registerEnqueuer(async (job) => {
      enqueued.push(job);
      return { accepted: true, deliveryId: 'd1', acceptedAt: new Date().toISOString() };
    });
    const { ruleTargets } = (server as unknown as PartitionHelpers).splitRuleDestinations(job({ repository: { full_name: 'o/r' } }));
    expect(ruleTargets).toHaveLength(1);
    await (server as unknown as PartitionHelpers).runRuleOrDeliver(job({ repository: { full_name: 'o/r' } }), ruleTargets[0]!);
    expect(enqueued).toHaveLength(1);
    const fallbackJob = enqueued[0] as WebhookDeliveryJob;
    expect(fallbackJob.destinations).toHaveLength(1);
    expect(fallbackJob.destinations[0]?.chatRoomId).toBe(ROOM_ID);
  });

  test('fallback completes the replay only AFTER an accepted enqueue', async () => {
    // Pass-23 review regression: completing before the enqueue lost the
    // event silently when the enqueue threw (completed key, no row).
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize' });
    Scheduler.registerTaskRunner(async () => { throw new Error('provider down'); });

    // Success path: completion flag must be set, and only after the
    // enqueuer ran (order proven by pushing both into one array).
    const okServer = new WebhookServer();
    (okServer as unknown as { config: unknown }).config = parseWebhookConfig(process.env, Date.now());
    const order: string[] = [];
    okServer.registerEnqueuer(async () => {
      order.push('enqueue');
      return { accepted: true, deliveryId: 'd1', acceptedAt: new Date().toISOString() };
    });
    const okHelpers = okServer as unknown as PartitionHelpers;
    const { ruleTargets: okTargets } = okHelpers.splitRuleDestinations(job({}));
    await okHelpers.runRuleOrDeliver(job({}), okTargets[0]!, () => { order.push('complete'); });
    expect(order).toEqual(['enqueue', 'complete']);

    // Failure path: a throwing enqueuer must NOT complete the replay —
    // the reservation stays pending/releasable for the sender's retry.
    const failServer = new WebhookServer();
    (failServer as unknown as { config: unknown }).config = parseWebhookConfig(process.env, Date.now());
    let completed = false;
    failServer.registerEnqueuer(async () => { throw new Error('outbox down'); });
    const failHelpers = failServer as unknown as PartitionHelpers;
    const { ruleTargets: failTargets } = failHelpers.splitRuleDestinations(job({}));
    await failHelpers.runRuleOrDeliver(job({}), failTargets[0]!, () => { completed = true; });
    expect(completed).toBe(false);
  });

  test('a failed run falls back to sending the template text', async () => {
    createWebhookRule({ roomKey: ROOM_KEY, source: 'github', instruction: 'Summarize' });
    Scheduler.registerTaskRunner(async () => { throw new Error('provider down'); });
    const sent: Array<{ roomId: string; text: string }> = [];
    const server = new WebhookServer();
    server.registerSender('whatsapp', async (roomId, text) => { sent.push({ roomId, text }); });
    setWebhookTemplate(ROOM_KEY, 'push from {{repository.full_name}}');
    const { ruleTargets } = (server as unknown as PartitionHelpers).splitRuleDestinations(job({ repository: { full_name: 'o/r' } }));
    expect(ruleTargets).toHaveLength(1);
    await (server as unknown as PartitionHelpers).runRuleOrDeliver(job({ repository: { full_name: 'o/r' } }), ruleTargets[0]!);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe('push from o/r');
  });
});
