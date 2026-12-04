import { describe, expect, test } from 'bun:test';
import { exponentialBackoff } from '../src/utils/backoff';

describe('exponentialBackoff', () => {
  test('grows base * 2^(attempt-1) from a 1-based attempt', () => {
    expect(exponentialBackoff(1, { baseMs: 50, maxMs: 1_000 })).toBe(50);
    expect(exponentialBackoff(2, { baseMs: 50, maxMs: 1_000 })).toBe(100);
    expect(exponentialBackoff(3, { baseMs: 50, maxMs: 1_000 })).toBe(200);
    expect(exponentialBackoff(4, { baseMs: 50, maxMs: 1_000 })).toBe(400);
  });

  test('never exceeds maxMs', () => {
    expect(exponentialBackoff(10, { baseMs: 50, maxMs: 1_000 })).toBe(1_000);
    expect(exponentialBackoff(1, { baseMs: 5_000, maxMs: 300_000 })).toBe(5_000);
    expect(exponentialBackoff(20, { baseMs: 1_500, maxMs: 300_000 })).toBe(300_000);
  });

  test('maxExponent caps the growth', () => {
    // Without the cap, attempt 5 = base * 16; with maxExponent 2 it stops at base*4.
    expect(exponentialBackoff(5, { baseMs: 100, maxMs: 1_000_000, maxExponent: 2 })).toBe(400);
  });

  test('defaults are 5s base and 1h ceiling', () => {
    expect(exponentialBackoff(1)).toBe(5_000);
    expect(exponentialBackoff(100)).toBe(60 * 60_000);
  });
});