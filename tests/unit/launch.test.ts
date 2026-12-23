import { expect, test } from 'vitest';
import { recommendedJava } from '../../src/server/java.ts';
import { javaArguments, parseJvmArgs, readUserJvmArgs, setUserJvmExtra, setUserJvmMemory, splitArgs } from '../../src/server/launch.ts';

const NEOFORGE = [
  '# Xmx and Xms set the maximum and minimum RAM usage, respectively.',
  '# Uncomment the next line to set it.',
  '# -Xmx4G',
  '-Xms1G -Xmx6G',
  '-XX:+UseG1GC',
  '-Dname=value # not a comment for Java, but kept',
  '',
].join('\n');

test('changing memory touches only -Xmx', () => {
  const changed = setUserJvmMemory(NEOFORGE, 8192);
  expect(changed).toBe(NEOFORGE.replace('-Xmx6G', '-Xmx8192M'));
  expect(setUserJvmMemory(changed, 8192)).toBe(changed);
  expect(setUserJvmMemory(NEOFORGE, 6144)).toBe(NEOFORGE);
});

test('-Xms is lowered when it would be above the limit', () => {
  expect(setUserJvmMemory('-Xms4G -Xmx6G\n', 2048)).toBe('-Xms2048M -Xmx2048M\n');
});

test('memory is added when the file has none, also after a missing line end and with CRLF', () => {
  expect(setUserJvmMemory('', 4096)).toBe('-Xmx4096M\n');
  expect(setUserJvmMemory('# -Xmx4G', 4096)).toBe('# -Xmx4G\n-Xmx4096M\n');
  expect(setUserJvmMemory('# a\r\n-Xmx2G\r\n-XX:+UseZGC\r\n', 4096)).toBe('# a\r\n-Xmx4096M\r\n-XX:+UseZGC\r\n');
});

test('extra arguments are read and replaced without memory and comments', () => {
  expect(readUserJvmArgs(NEOFORGE).memoryMb).toBe(6144);
  expect(readUserJvmArgs(NEOFORGE).extra).toContain('-XX:+UseG1GC');
  const changed = setUserJvmExtra(NEOFORGE, '-XX:+UseZGC');
  expect(changed).toContain('# -Xmx4G\n-Xms1G -Xmx6G\n');
  expect(changed).not.toContain('UseG1GC');
  expect(readUserJvmArgs(changed)).toEqual({ memoryMb: 6144, extra: '-XX:+UseZGC' });
  expect(setUserJvmExtra(NEOFORGE, readUserJvmArgs(NEOFORGE).extra)).toBe(NEOFORGE);
});

test('arguments are split without a shell', () => {
  expect(splitArgs(`-Da="b c"  -Dd='e "f"' ""`)).toEqual(['-Da=b c', '-Dd=e "f"', '']);
  expect(splitArgs('-Da=$(rm) && echo')).toEqual(['-Da=$(rm)', '&&', 'echo']);
  expect(() => splitArgs('"open')).toThrow();
});

test('arguments that would change what runs are refused', () => {
  for (const bad of ['-Xmx4G', '-jar other.jar', 'Main', '-cp x']) expect(() => parseJvmArgs(bad), bad).toThrow();
  expect(parseJvmArgs('-XX:+UseG1GC -Dfoo=bar')).toEqual(['-XX:+UseG1GC', '-Dfoo=bar']);
});

test('the command line for a jar and for an argument file', () => {
  expect(javaArguments({ kind: 'jar', jar: 'server.jar' }, 4096, '-XX:+UseG1GC')).toEqual(['-Xms512M', '-Xmx4096M', '-XX:+UseG1GC', '-jar', 'server.jar', 'nogui']);
  expect(javaArguments({ kind: 'args', argsFile: 'libraries/x/unix_args.txt' }, 4096, 'ignored')).toEqual(['@user_jvm_args.txt', '@libraries/x/unix_args.txt', 'nogui']);
});

test('Java follows the Minecraft version', () => {
  const expected: [string, number][] = [
    ['1.7.10', 8], ['1.12.2', 8], ['1.16.5', 8], ['1.17', 17], ['1.18.2', 17], ['1.20.4', 17], ['1.20.5', 21], ['1.20.6', 21],
    ['1.21', 21], ['1.21.11', 21], ['26.1', 25], ['26.4.1', 25], ['27.1', 25],
  ];
  for (const [version, java] of expected) expect(recommendedJava(version), version).toBe(java);
  expect(recommendedJava('1.21.1', 21)).toBe(21);
  expect(recommendedJava('1.17.1', 16)).toBe(17);
  expect(recommendedJava('26.9', 26)).toBeNull();
  expect(recommendedJava(null)).toBeNull();
});
