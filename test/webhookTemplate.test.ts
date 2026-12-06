import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { renderWebhookTemplate, isValidTemplate } from '../src/webhooks/template';
import { getWebhookTemplate, setWebhookTemplate, deleteWebhookTemplate } from '../src/db/webhookTemplates';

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

  test('invalid templates are rejected', () => {
    expect(isValidTemplate('')).toBe(false);
    expect(isValidTemplate('   ')).toBe(false);
    expect(isValidTemplate('x'.repeat(4_001))).toBe(false);
    expect(setWebhookTemplate(ROOM, '')).toBe(false);
  });
});
