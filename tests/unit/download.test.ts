import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { downloadFile } from '../../src/server/download.ts';
import { tempDir } from '../helpers.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let temp: ReturnType<typeof tempDir>;
let agents: (string | null)[];
beforeEach(() => {
  temp = tempDir();
  agents = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    agents.push(new Headers(init.headers).get('user-agent'));
    return new Response('content of the file');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  temp.remove();
});

test('a file is kept only when its checksum matches', async () => {
  const target = path.join(temp.dir, 'file');
  const options = { url: 'https://example.test/file', maxBytes: 1000 };
  await expect(downloadFile(target, { ...options, sha256: sha256('something else') })).rejects.toThrow(/checksum/);
  await expect(downloadFile(target, { ...options, sha256: sha256('content of the file'), maxBytes: 5 })).rejects.toThrow(/larger/);
  expect(readdirSync(temp.dir)).toEqual([]);
  await downloadFile(target, { ...options, sha256: sha256('content of the file') });
  expect(readFileSync(target, 'utf8')).toBe('content of the file');
  expect(agents.every((agent) => /^lucieneth\/unlucky-hosting\/\d/.test(agent ?? ''))).toBe(true);
});

test('only secure addresses are used', async () => {
  const target = path.join(temp.dir, 'file');
  await expect(downloadFile(target, { url: 'http://example.test/file', sha256: '', maxBytes: 1000 })).rejects.toThrow();
  expect(existsSync(target)).toBe(false);
  expect(agents).toEqual([]);
});
