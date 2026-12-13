import { expect, test, describe } from 'bun:test';
import {
  stripControlChars,
  sanitizeErrorMessage,
  safeErrorMessage,
  redactSecrets,
  toError,
  getErrorMessage,
} from '../src/utils/errorUtils';

describe('stripControlChars', () => {
  test('leaves printable text unchanged', () => {
    expect(stripControlChars('hello world')).toBe('hello world');
  });

  test('replaces control characters (code < 32) with spaces', () => {
    expect(stripControlChars('a\u0001b\u001fc')).toBe('a b c');
  });

  test('replaces DEL (code 127) with a space', () => {
    expect(stripControlChars('a\u007fc')).toBe('a c');
  });

  test('replaces newlines, tabs, and carriage returns', () => {
    expect(stripControlChars('a\nb\tc\rd')).toBe('a b c d');
  });

  test('replaces the ESC control character in ANSI sequences', () => {
    expect(stripControlChars('\u001b[31mred\u001b[0m')).toBe(' [31mred [0m');
  });

  test('uses a custom replacement character', () => {
    expect(stripControlChars('a\u0001b', '_')).toBe('a_b');
  });

  test('returns empty string for empty input', () => {
    expect(stripControlChars('')).toBe('');
  });
});

describe('redactSecrets', () => {
  // Pass 26, CB-1: the key match is a substring rule. Requiring the key to
  // equal the label shipped `access_token` et al. verbatim on the
  // webhook-template path, which renders the raw payload.
  test('redacts JSON string values under prefixed secret keys', () => {
    expect(redactSecrets('{"access_token":"supersecret"}')).toBe('{"access_token":"[redacted]"}');
    expect(redactSecrets('{"client_secret":"supersecret"}')).toBe('{"client_secret":"[redacted]"}');
    expect(redactSecrets('{"refresh_token":"supersecret"}')).toBe('{"refresh_token":"[redacted]"}');
    expect(redactSecrets('{"x-api-key":"supersecret"}')).toBe('{"x-api-key":"[redacted]"}');
    expect(redactSecrets('{"token":"supersecret"}')).toBe('{"token":"[redacted]"}');
  });

  test('redacts JSON non-string values and escaped-quote tails', () => {
    expect(redactSecrets('{"token":12345678}')).toBe('{"token":"[redacted]"}');
    expect(redactSecrets('{"token":true}')).toBe('{"token":"[redacted]"}');
    const out = redactSecrets('{"token":"abc\\"defREST"}');
    expect(out).not.toContain('defREST');
    expect(out).toContain('[redacted]');
  });

  test('redacts bare key=value under prefixed secret keys', () => {
    expect(redactSecrets('access_token=supersecret')).toBe('access_token=[redacted]');
    expect(redactSecrets('api_key: supersecret')).toBe('api_key: [redacted]');
  });

  test('redacts the credential after Bearer, not the word Bearer', () => {
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer [redacted]');
    expect(redactSecrets('Bearer abcdefghij')).toBe('Bearer [redacted]');
  });

  test('redacts array and object JSON values whole (no tail leak)', () => {
    expect(redactSecrets('{"token":["abcLEAK","defLEAK"]}')).toBe('{"token":"[redacted]"}');
    expect(redactSecrets('{"tokens":["LEAK1","LEAK2"]}')).toBe('{"tokens":"[redacted]"}');
    expect(redactSecrets('{"token":{"nested":"LEAK"}}')).toBe('{"token":"[redacted]"}');
    expect(redactSecrets('{"token":null}')).toBe('{"token":"[redacted]"}');
  });

  test('redacts dotted and spaced secret keys', () => {
    expect(redactSecrets('{"db.password":"LEAK"}')).toBe('{"db.password":"[redacted]"}');
    expect(redactSecrets('{"api key":"LEAK"}')).toBe('{"api key":"[redacted]"}');
  });

  test('redacts Basic and Digest authorization credentials', () => {
    expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: Basic [redacted]');
    const digest = redactSecrets('Authorization: Digest username=u, response=LEAK99');
    expect(digest).not.toContain('LEAK99');
    expect(digest).toContain('[redacted]');
  });

  test('stays linear on long adversarial inputs (no backtracking)', () => {
    // The regex version took >20 s on 100 k chars; the scan must stay fast.
    const runs = [
      'a'.repeat(100_000) + '=x',
      '{"x": "' + 'a'.repeat(100_000) + '"}',
      'token'.repeat(20_000) + '=x',
    ];
    for (const run of runs) {
      const start = performance.now();
      redactSecrets(run);
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });

  test('redacts a bare JWT whole', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3AAAAA';
    expect(redactSecrets(`leaked ${jwt} end`)).toBe('leaked [redacted] end');
  });

  test('leaves non-credential text untouched', () => {
    expect(redactSecrets('deploy by ops, token count ok')).toBe('deploy by ops, token count ok');
    expect(redactSecrets('{"name":"ci","count":3}')).toBe('{"name":"ci","count":3}');
  });
});

describe('sanitizeErrorMessage', () => {
  test('replaces control characters with spaces', () => {
    expect(sanitizeErrorMessage('err\u0001msg')).toBe('err msg');
  });

  test('truncates to the default max length of 500', () => {
    const long = 'x'.repeat(1000);
    expect(sanitizeErrorMessage(long).length).toBe(500);
  });

  test('truncates to a custom max length', () => {
    expect(sanitizeErrorMessage('abcdef', 3)).toBe('abc');
  });

  test('returns the input unchanged when under the limit and free of control characters', () => {
    expect(sanitizeErrorMessage('short error')).toBe('short error');
  });

  test('handles empty input', () => {
    expect(sanitizeErrorMessage('')).toBe('');
  });
});

describe('safeErrorMessage', () => {
  test('returns the message from an Error instance', () => {
    expect(safeErrorMessage(new Error('boom'))).toBe('boom');
  });

  test('sanitizes control characters in an Error message', () => {
    expect(safeErrorMessage(new Error('err\u0001msg'))).toBe('err msg');
  });

  test('returns a plain string as-is', () => {
    expect(safeErrorMessage('plain string')).toBe('plain string');
  });

  test('stringifies an unknown non-Error value', () => {
    expect(safeErrorMessage({ code: 500 } as unknown)).toBe('[object Object]');
  });

  test('handles null and undefined gracefully', () => {
    expect(safeErrorMessage(null)).toBe('null');
    expect(safeErrorMessage(undefined)).toBe('undefined');
  });

  test('respects a custom max length', () => {
    expect(safeErrorMessage(new Error('this is a long message'), 5)).toBe('this ');
  });
});

describe('toError', () => {
  test('returns an Error instance unchanged', () => {
    const original = new Error('original');
    expect(toError(original)).toBe(original);
  });

  test('wraps a string in an Error', () => {
    const err = toError('failure');
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('failure');
  });

  test('wraps an unknown value in an Error', () => {
    const err = toError(42 as unknown);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('42');
  });
});

describe('getErrorMessage', () => {
  test('returns the message from an Error with a non-empty message', () => {
    expect(getErrorMessage(new Error('real error'))).toBe('real error');
  });

  test('falls back when an Error has an empty message', () => {
    expect(getErrorMessage(new Error(''), 'fallback')).toBe('fallback');
  });

  test('returns a non-empty string as-is', () => {
    expect(getErrorMessage('just a string', 'fallback')).toBe('just a string');
  });

  test('falls back for an empty string', () => {
    expect(getErrorMessage('', 'fallback')).toBe('fallback');
  });

  test('falls back for unknown values', () => {
    expect(getErrorMessage(null, 'fallback')).toBe('fallback');
    expect(getErrorMessage(undefined, 'fallback')).toBe('fallback');
    expect(getErrorMessage({} as unknown, 'fallback')).toBe('fallback');
  });

  test('uses "Unknown error" as the default fallback', () => {
    expect(getErrorMessage(null)).toBe('Unknown error');
    expect(getErrorMessage(new Error(''))).toBe('Unknown error');
  });
});
