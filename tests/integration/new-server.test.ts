import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { NewServerDefaults, PortOverview } from '../../src/shared/api.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { serverFiles } from '../server-files.ts';
import { softwareSources } from '../software-sources.ts';

let app: TestApp;
const { read, run } = serverFiles(() => app);
const wanted = (body: Record<string, unknown> = {}) => ({ software: 'vanilla', mcVersion: '26.4.1', name: 'Weekend SMP', memoryMb: 2048, port: app.firstPort, acceptEula: true, ...body });

/** Everything a failed installation could leave. */
const leftovers = async () => ({
  folders: readdirSync(app.config.serversDir).sort(),
  servers: (await app.admin('GET', '/servers')).body.map((server: { id: string }) => server.id).sort(),
  port: (await app.admin<NewServerDefaults>('GET', '/new-server')).body.port,
});

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const answer = softwareSources.answer(url);
    if (!answer) throw new Error(`Unexpected request: ${url}`);
    return answer;
  });
  app = await startTestApp();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

test('only an admin installs servers, and only after accepting the EULA', async () => {
  const person = await app.person('Somebody', []);
  expect((await person('POST', '/servers', wanted())).status).toBe(403);
  expect((await app.admin('POST', '/servers', wanted({ acceptEula: false }))).body).toMatchObject({ error: { code: 'eula' } });
  expect(await leftovers()).toEqual({ folders: [], servers: [], port: app.firstPort });
});

test('an installation that fails leaves nothing behind', async () => {
  softwareSources.isBroken = true;
  expect(await run('POST', '/servers', wanted())).toMatchObject({ status: 'failed' });
  softwareSources.isBroken = false;
  expect(await leftovers()).toEqual({ folders: [], servers: [], port: app.firstPort });

  const crashed = await run('POST', '/servers', wanted({ mcVersion: '26.66' }));
  expect(crashed).toMatchObject({ status: 'failed', error: expect.stringContaining('The world is too new') });
  expect(await leftovers()).toEqual({ folders: [], servers: [], port: app.firstPort });
});

test('a new server is installed, started and ready to play', async () => {
  expect(await run('POST', '/servers', wanted({ name: 'Víkend & přátelé' }))).toMatchObject({ status: 'done', message: 'Víkend & přátelé is ready.' });
  expect((await app.admin('GET', '/servers/vikend-pratele')).body).toMatchObject({ state: 'running', software: 'vanilla', mcVersion: '26.4.1', memoryMb: 2048 });
  expect(read('vikend-pratele', 'eula.txt')).toContain('eula=true');
  expect((await app.admin('POST', '/servers', wanted({ name: 'Another one' }))).status).toBe(409);
});

test('NeoForge is put together by its own installer', async () => {
  const versions = (await app.admin('GET', '/software/neoforge/versions')).body;
  expect(versions).toEqual([{ mcVersion: '1.21.2', stable: false }, { mcVersion: '1.21.1', stable: true }]);
  expect(await run('POST', '/servers', wanted({ software: 'neoforge', mcVersion: '1.21.1', name: 'Modded', port: app.firstPort + 1 }))).toMatchObject({ status: 'done' });
  const dir = path.join(app.config.serversDir, 'modded');
  expect(existsSync(path.join(dir, 'libraries/net/neoforged/neoforge/21.1.233/unix_args.txt'))).toBe(true);
  expect(readdirSync(dir).filter((file) => file.includes('installer'))).toEqual([]);
  expect(readFileSync(path.join(dir, 'user_jvm_args.txt'), 'utf8')).toContain('-Xmx2048M');
  const ports = (await app.admin<PortOverview>('GET', '/ports')).body;
  expect(JSON.stringify(ports)).toContain(String(app.firstPort + 1));
});
