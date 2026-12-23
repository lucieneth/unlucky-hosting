import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as tar from 'tar';
import { extractTarGz, extractZip } from '../../src/server/archives.ts';
import { resolveInside } from '../../src/server/fs-utils.ts';
import { tempDir } from '../helpers.ts';
import { makeZip } from '../zip.ts';

const limits = { maxBytes: 1_000_000, maxEntries: 100 };
let temp: ReturnType<typeof tempDir>;
let root: string;
beforeEach(() => {
  temp = tempDir();
  root = path.join(temp.dir, 'out');
  mkdirSync(root);
});
afterEach(() => temp.remove());

const zip = (entries: Parameters<typeof makeZip>[0]) => {
  const file = path.join(temp.dir, 'a.zip');
  writeFileSync(file, makeZip(entries));
  return file;
};

test('a normal zip is unpacked, with leading folders dropped on request', async () => {
  await extractZip(zip([{ name: 'top/', mode: 0o040755 }, { name: 'top/a/b.txt', content: 'hello' }]), root, { ...limits, strip: 1 });
  expect(readFileSync(path.join(root, 'a', 'b.txt'), 'utf8')).toBe('hello');
});

test('a zip that reaches outside, has a link or is too big is refused', async () => {
  for (const name of ['../evil.txt', 'a/../../evil.txt', '/evil.txt', 'C:/evil.txt', '..\\evil.txt']) {
    await expect(extractZip(zip([{ name, content: 'x' }]), root, limits), name).rejects.toThrow();
  }
  await expect(extractZip(zip([{ name: 'link', content: '/etc', mode: 0o120777 }]), root, limits)).rejects.toThrow();
  await expect(extractZip(zip([{ name: 'big', content: 'x'.repeat(2000) }]), root, { ...limits, maxBytes: 1000 })).rejects.toThrow();
  await expect(extractZip(zip(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}` }))), root, { ...limits, maxEntries: 4 })).rejects.toThrow();
  expect(readdirSync(temp.dir).sort()).toEqual(['a.zip', 'out']);
});

test('tar.gz: files are unpacked, links and paths outside are refused', async () => {
  const source = path.join(temp.dir, 'source');
  mkdirSync(path.join(source, 'jdk', 'bin'), { recursive: true });
  writeFileSync(path.join(source, 'jdk', 'bin', 'java'), 'binary', { mode: 0o755 });
  const file = path.join(temp.dir, 'a.tgz');
  await tar.create({ gzip: true, file, cwd: source }, ['jdk']);
  await extractTarGz(file, root, { ...limits, strip: 1 });
  expect(readFileSync(path.join(root, 'bin', 'java'), 'utf8')).toBe('binary');

  const outside = path.join(temp.dir, 'b.tgz');
  await tar.create({ gzip: true, file: outside, cwd: path.join(source, 'jdk'), preservePaths: true }, ['../jdk/bin/java']);
  await expect(extractTarGz(outside, root, limits)).rejects.toThrow();

  symlinkSync(temp.dir, path.join(source, 'jdk', 'link'), 'junction');
  const withLink = path.join(temp.dir, 'c.tgz');
  await tar.create({ gzip: true, file: withLink, cwd: source }, ['jdk']);
  await expect(extractTarGz(withLink, root, limits)).rejects.toThrow();
  await extractTarGz(withLink, root, { ...limits, skipLinks: true });
  expect(existsSync(path.join(root, 'jdk', 'link'))).toBe(false);
  await expect(extractTarGz(withLink, root, { ...limits, skipLinks: true, maxBytes: 3 })).rejects.toThrow();
});

test('a path must end up in the folder after links are followed', async () => {
  writeFileSync(path.join(root, 'a.txt'), '');
  symlinkSync(temp.dir, path.join(root, 'up'), 'junction');
  mkdirSync(path.join(root, 'real'));
  symlinkSync(path.join(root, 'real'), path.join(root, 'inner'), 'junction');
  await expect(resolveInside(root, 'a.txt')).resolves.toContain('a.txt');
  await expect(resolveInside(root, 'inner')).resolves.toContain('real');
  await expect(resolveInside(root, 'inner/new.txt')).resolves.toContain('real');
  for (const bad of ['up', 'up/x', 'up/new/file', '../out2', '..', path.resolve(temp.dir)]) {
    await expect(resolveInside(root, bad), bad).rejects.toThrow();
  }
});
