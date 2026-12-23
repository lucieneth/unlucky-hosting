import { describe, expect, it } from 'vitest';
import { formatDateIn } from '../../src/shared/dates.ts';
import { deviceName } from '../../src/web/lib/format.ts';

describe('dates', () => {
  it('shows a date in the zone of the server', () => {
    const at = Date.UTC(2026, 8, 3, 22, 5, 7);
    expect(formatDateIn('Europe/Prague', at)).toBe('4 Sep 2026, 00:05');
    expect(formatDateIn('UTC', at, true)).toBe('3 Sep 2026, 22:05:07');
  });
});

describe('names of devices', () => {
  it.each([
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', 'Firefox on Linux'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36', 'Chrome on Android'],
    ['curl/8.5.0', 'curl/8.5.0'],
    ['', 'Unknown device'],
  ])('%s', (userAgent, name) => expect(deviceName(userAgent)).toBe(name));
});
