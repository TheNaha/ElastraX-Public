import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { renderWebhookTemplate, isValidTemplate } from '../src/webhooks/template';
import { renderWebhookText } from '../src/webhooks/utils';
import { getWebhookTemplate, setWebhookTemplate, deleteWebhookTemplate } from '../src/db/webhookTemplates';
import type { WebhookDeliveryJob } from '../src/webhooks/types';

const ROOM = 'room:whatsapp:template-test-1';

describe('renderWebhookTemplate', () => {
  test('substitutes flat, nested, and array-indexed fields', () => {
    const out = renderWebhookTemplate(
      '🚨 {{alert.name}} ({{alert.severity}}) fired {{count}} times: {{items.0.title}}',
      { alert: { name: 'disk-full', severity: 'critical' }, count: 3, items: [{ title: 'root volume' }] },
    );
    expect(out).toBe('🚨 disk-full (critical) fired 3 times: root volume');
  });

  test('missing fields render empty instead of throwing', () => {
    expect(renderWebhookTemplate('[{{nope.deep}}]', { a: 1 })).toBe('[]');
  });

  test('values are never re-scanned for placeholders', () => {
    expect(renderWebhookTemplate('{{x}}', { x: '{{y}}', y: 'injected' })).toBe('{{y}}');
  });

  test('objects stringify as JSON', () => {
    expect(renderWebhookTemplate('{{meta}}', { meta: { a: 1 } })).toBe('{"a":1}');
  });

  test('prototype-chain segments never walk the chain (pass 27, B-4)', () => {
    expect(renderWebhookTemplate('{{__proto__}}', {})).toBe('');
    expect(renderWebhookTemplate('{{a.__proto__}}', { a: {} })).toBe('');
    expect(renderWebhookTemplate('{{a.constructor}}', { a: {} })).toBe('');
    expect(renderWebhookTemplate('{{a.prototype}}', { a: {} })).toBe('');
  });
});

describe('webhook template store', () => {
  beforeEach(async () => { deleteWebhookTemplate(ROOM); });
  afterEach(async () => { deleteWebhookTemplate(ROOM); });

  test('set/get/delete round trip', () => {
    expect(getWebhookTemplate(ROOM)).toBeNull();
    expect(setWebhookTemplate(ROOM, 'hi {{name}}')).toBe(true);
    expect(getWebhookTemplate(ROOM)).toBe('hi {{name}}');
    expect(deleteWebhookTemplate(ROOM)).toBe(true);
    expect(getWebhookTemplate(ROOM)).toBeNull();
    expect(deleteWebhookTemplate(ROOM)).toBe(false);
  });

  test('upsert replaces the template', () => {
    setWebhookTemplate(ROOM, 'one');
    setWebhookTemplate(ROOM, 'two');
    expect(getWebhookTemplate(ROOM)).toBe('two');
  });

  // ─── renderWebhookText (pass 25, IG-2/CB-2): the shared dispatch renderer ─

  const jobWithPayload = (payload: Record<string, unknown>): WebhookDeliveryJob => ({
    eventId: null,
    route: 'generic',
    source: 'test',
    text: 'adapter text',
    payload,
    destinations: [{ chatRoomId: 'room-1', platform: 'whatsapp', roomKey: ROOM }],
    receivedAt: new Date().toISOString(),
  });

  test('template output is secret-redacted before delivery', () => {
    setWebhookTemplate(ROOM, 'deploy by {{user}}');
    const job = jobWithPayload({ user: { name: 'ops', token: 'supersecretvalue' } });
    const out = renderWebhookText(job, job.destinations[0]!);
    expect(out).not.toContain('supersecretvalue');
    expect(out).toContain('[redacted]');
  });

  test('a stored template wins over adapter text; no template falls back to it', () => {
    const job = jobWithPayload({ name: 'ci' });
    expect(renderWebhookText(job, job.destinations[0]!)).toBe('adapter text');
    setWebhookTemplate(ROOM, 'hi {{name}}');
    expect(renderWebhookText(job, job.destinations[0]!)).toBe('hi ci');
  });

  test('destination without platform or roomKey renders adapter text', () => {
    const job = jobWithPayload({ name: 'ci' });
    setWebhookTemplate(ROOM, 'hi {{name}}');
    expect(renderWebhookText(job, { chatRoomId: 'nowhere' })).toBe('adapter text');
  });

  test('adapter text without a template is secret-redacted (pass 27, B-1)', () => {
    const job = jobWithPayload({});
    job.text = 'deploy access_token=ghp_SECRET123 done';
    const out = renderWebhookText(job, job.destinations[0]!);
    expect(out).not.toContain('ghp_SECRET123');
    expect(out).toContain('[redacted]');
  });

  test('invalid templates are rejected', () => {
    expect(isValidTemplate('')).toBe(false);
    expect(isValidTemplate('   ')).toBe(false);
    expect(isValidTemplate('x'.repeat(4_001))).toBe(false);
    expect(setWebhookTemplate(ROOM, '')).toBe(false);
  });
});
