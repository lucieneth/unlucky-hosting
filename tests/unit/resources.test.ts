import { expect, test } from 'vitest';
import { processCounters } from '../../src/server/resources.ts';

test('reads process CPU ticks, thread count and RSS even with parentheses in the name', () => {
  const stat = '531 (a java) worker) S 1 1 1 0 0 0 0 0 0 0 123 77 0 0 20 0 42 0 4096';
  expect(processCounters(stat, 'VmSize: 4000 kB\nVmRSS:\t2048 kB\n')).toEqual({
    ticks: 200, threads: 42, start: '4096', residentMb: 2,
  });
});
