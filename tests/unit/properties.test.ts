import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { parseProperties, readProperties, updateProperties, writeProperties } from '../../src/server/properties.ts';
import { tempDir } from '../helpers.ts';

const FILE = '#Minecraft server properties\n#Mon Dec 21 10:00:00 CET 2026\nmotd=\\u00a7aHello\\: world\nserver-port=25565\nlevel-name=my world\nempty=\nlevel-seed=-4\n';

test('values are read with their escapes', () => {
  expect(parseProperties(FILE)).toEqual({ motd: '§aHello: world', 'server-port': '25565', 'level-name': 'my world', empty: '', 'level-seed': '-4' });
  expect(parseProperties('a = b\r\n! note\r\nc:d\r\ne f\nlong=one \\\n   two')).toEqual({ a: 'b', c: 'd', e: 'f', long: 'one two' });
});

test('only changed lines are rewritten, comments and order stay', () => {
  const changed = updateProperties(FILE, { 'server-port': '25570', difficulty: 'hard' });
  expect(changed).toBe(`${FILE.replace('25565', '25570')}difficulty=hard\n`);
  expect(updateProperties(FILE, { motd: '§aHello: world' })).toBe(FILE);
});

test('any value survives writing and reading', () => {
  for (const value of ['§cČeský "server" = 1: #2 !3', '  leading', 'back\\slash', '日本語 🎮', '\ttab', '']) {
    expect(parseProperties(updateProperties(FILE, { motd: value }))['motd'], value).toBe(value);
  }
});

test('old files in Latin-1 are read', async () => {
  const temp = tempDir();
  const file = path.join(temp.dir, 'server.properties');
  writeFileSync(file, Buffer.from('motd=\xa7aCaf\xe9\nserver-port=25565\n', 'latin1'));
  expect((await readProperties(temp.dir))['motd']).toBe('§aCafé');
  await writeProperties(temp.dir, { 'server-port': '25566' });
  expect(await readProperties(temp.dir)).toEqual({ motd: '§aCafé', 'server-port': '25566' });
  expect(readFileSync(file).length).toBeGreaterThan(0);
  temp.remove();
});
