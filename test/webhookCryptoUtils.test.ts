import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { safeSecretCompare, verifyGitHubSignature, truncateText } from '../src/webhooks/utils';

describe('truncateText', () => {
  test('leaves short text untouched and appends an ellipsis past the cap', () => {
    expect(truncateText('short', 200)).toBe('short');
    const long = 'a'.repeat(300);
    const out = truncateText(long, 200);
    expect(out.endsWith('…')).toBe(true);
    expect(out).toBe(`${'a'.repeat(199)}…`);
  });

  test('does not split a surrogate pair at the cut point', () => {
    // boundedLength 200 -> cut at 199 units (indices 0..198). Place the astral
    // emoji so its HIGH surrogate is the last kept unit (index 198): 198 'a'
    // then the emoji. A plain slice(0,199) keeps the lone high surrogate.
    const input = `${'a'.repeat(198)}😀${'b'.repeat(50)}`;
    const out = truncateText(input, 200);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(out).toBe(`${'a'.repeat(198)}…`);
  });
});

describe('webhook constant-time comparison', () => {
  test('accepts identical secrets and rejects different values or lengths', () => {
    expect(safeSecretCompare('correct-secret', 'correct-secret')).toBe(true);
    expect(safeSecretCompare('correct-secre', 'correct-secret')).toBe(false);
    expect(safeSecretCompare('correct-secret-longer', 'correct-secret')).toBe(false);
    expect(safeSecretCompare('', 'correct-secret')).toBe(false);
  });

  test('verifies a GitHub signature over the exact payload', () => {
    const payload = '{"action":"opened"}';
    const secret = 'github-webhook-secret';
    const signature = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
    expect(verifyGitHubSignature(payload, secret, signature)).toBe(true);
    expect(verifyGitHubSignature(`${payload} `, secret, signature)).toBe(false);
  });
});
