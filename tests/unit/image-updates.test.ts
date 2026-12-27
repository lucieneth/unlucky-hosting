import { expect, test } from 'vitest';
import { isNewer } from '../../src/server/image-updates.ts';

test('compares versions by their numbers', () => {
  expect(isNewer('v0.10.0', '0.9.9')).toBe(true);
  expect(isNewer('0.9.9', '0.10.0')).toBe(false);
  expect(isNewer('1.0.0', '1.0.0')).toBe(false);
  expect(isNewer('1.0.0', '1.0.0-beta.1')).toBe(true);
  expect(isNewer('1.0.0-beta.2', '1.0.0')).toBe(false);
  expect(isNewer('nightly', '1.0.0')).toBe(false);
});
