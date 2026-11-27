import { describe, expect, test } from 'bun:test';
import { assistantMessageText, clampTextEnd, stripPartialThinkTags, stripThinkTags } from '../src/utils/textUtils';

// Built from parts so the literal tags below cannot be reformatted or lost.
const OPEN = '<' + 'think>';
const CLOSE = '<' + '/think>';

describe('clampTextEnd', () => {
  test('returns the input unchanged when it fits', () => {
    expect(clampTextEnd('hello', 5)).toBe('hello');
    expect(clampTextEnd('hello', 10)).toBe('hello');
  });

  test('never splits a surrogate pair', () => {
    // '😀' is one code point but two UTF-16 units.
    expect(clampTextEnd('ab😀cd', 3)).toBe('ab');
    expect(clampTextEnd('ab😀cd', 4)).toBe('ab😀');
  });

  test('returns empty for a non-positive limit', () => {
    expect(clampTextEnd('abc', 0)).toBe('');
    expect(clampTextEnd('abc', -1)).toBe('');
  });
});

describe('stripThinkTags', () => {
  test('removes a closed think block', () => {
    expect(stripThinkTags(`a\n${OPEN}hidden${CLOSE}b`)).toBe('a\nb');
  });

  test('keeps an unterminated block, because it is not yet a complete block', () => {
    expect(stripThinkTags(`a\n${OPEN}still thinking`)).toBe(`a\n${OPEN}still thinking`);
  });
});

describe('stripPartialThinkTags', () => {
  test('removes an unterminated block that is still being streamed', () => {
    expect(stripPartialThinkTags(`answer so far\n${OPEN}here is my reasoning`)).toBe('answer so far');
  });

  test('removes complete and trailing open blocks together', () => {
    expect(stripPartialThinkTags(`a\n${OPEN}closed${CLOSE}b\n${OPEN}still thinking`)).toBe('a\nb');
  });

  test('is empty while only reasoning has arrived', () => {
    expect(stripPartialThinkTags(`\n${OPEN}only reasoning so far`)).toBe('');
  });

  test('leaves ordinary text untouched', () => {
    expect(stripPartialThinkTags('  plain answer  ')).toBe('plain answer');
  });
});

describe('assistantMessageText', () => {
  test('reads a string content', () => {
    expect(assistantMessageText({ content: 'hello' })).toBe('hello');
  });

  test('joins content parts', () => {
    expect(assistantMessageText({ content: [{ text: 'a' }, { text: 'b' }] })).toBe('a\nb');
  });

  test('falls back to refusal, then output_text', () => {
    expect(assistantMessageText({ content: null, refusal: 'cannot help' })).toBe('cannot help');
    expect(assistantMessageText({ content: null, output_text: 'from output_text' })).toBe('from output_text');
  });

  test('strips a partial think block from any shape', () => {
    expect(assistantMessageText({ content: `answer\n${OPEN}reasoning` })).toBe('answer');
    expect(assistantMessageText({ content: null, output_text: `${OPEN}only reasoning` })).toBe('');
  });

  test('returns empty for a message with no usable text', () => {
    expect(assistantMessageText(null)).toBe('');
    expect(assistantMessageText({ content: null })).toBe('');
  });
});
