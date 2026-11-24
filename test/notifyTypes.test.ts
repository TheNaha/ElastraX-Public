import { describe, expect, test } from 'bun:test';
import { parseNotifyTypes, wantsNotifyType } from '../src/utils/notifyTypes';

describe('parseNotifyTypes', () => {
  test('null and empty values mean every type', () => {
    expect(parseNotifyTypes(null)).toBeNull();
    expect(parseNotifyTypes(undefined)).toBeNull();
    expect(parseNotifyTypes('')).toBeNull();
    expect(parseNotifyTypes('[]')).toBeNull();
    expect(parseNotifyTypes('["all"]')).toBeNull();
    expect(parseNotifyTypes('*')).toBeNull();
  });

  test('reads a JSON array and a comma list the same way', () => {
    expect(parseNotifyTypes('["added","play"]')).toEqual(['added', 'play']);
    expect(parseNotifyTypes('added, play')).toEqual(['added', 'play']);
  });

  test('lower-cases and de-duplicates', () => {
    expect(parseNotifyTypes('["Added","ADDED"]')).toEqual(['added']);
  });

  test('a JSON scalar string is one value, not a quoted token', () => {
    expect(parseNotifyTypes(JSON.stringify('all'))).toBeNull();
    expect(parseNotifyTypes(JSON.stringify('digest'))).toEqual(['digest']);
  });
});

describe('wantsNotifyType', () => {
  test('an unrestricted subscription wants every event, digests included', () => {
    expect(wantsNotifyType('["all"]', 'digest')).toBe(true);
    expect(wantsNotifyType(null, 'digest')).toBe(true);
    expect(wantsNotifyType('*', 'digest')).toBe(true);
  });

  test('a narrowed subscription only wants its listed types', () => {
    expect(wantsNotifyType('["added","play"]', 'digest')).toBe(false);
    expect(wantsNotifyType('["digest"]', 'digest')).toBe(true);
  });

  test('no event filter matches', () => {
    expect(wantsNotifyType('["added"]', undefined)).toBe(true);
  });
});
