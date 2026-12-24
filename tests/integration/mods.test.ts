import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { ModList, ModPlan, ModSearch, Server } from '../../src/shared/api.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { serverFiles } from '../server-files.ts';
import { makeZip } from '../zip.ts';

let app: TestApp;
const { file, run, start } = serverFiles(() => app);
const API = 'https://api.modrinth.com/v2';

const jar = (id: string, version: string) => makeZip([{ name: 'fabric.mod.json', content: JSON.stringify({ id, name: `Local ${id}`, version }) }]);

interface Release {
  project: string;
  number: string;
  content: Buffer;
  needs?: string;
}
const lithium1: Release = { project: 'lithium', number: '1.0', content: jar('lithium', '1.0') };
const lithium2: Release = { project: 'lithium', number: '2.0', content: jar('lithium', '2.0') };
const api1: Release = { project: 'fabric-api', number: '1.0', content: jar('fabric-api', '1.0') };
const api2: Release = { project: 'fabric-api', number: '2.0', content: jar('fabric-api', '2.0') };
const map: Release = { project: 'map', number: '1.0', content: jar('map', '1.0'), needs: 'library' };
const library: Release = { project: 'library', number: '1.0', content: jar('library', '1.0') };
const releases = [lithium1, lithium2, api1, api2, map, library];

const sha512 = (content: Buffer) => createHash('sha512').update(content).digest('hex');
const nameOf = ({ project, number }: Release) => `${project}-${number}.jar`;
const versionOf = (release: Release) => ({
  id: `${release.project}@${release.number}`,
  project_id: release.project,
  version_number: release.number,
  version_type: 'release',
  date_published: `2026-0${release.number[0]}-01T00:00:00Z`,
  loaders: ['fabric'],
  game_versions: ['26.4.1'],
  dependencies: release.needs ? [{ project_id: release.needs, dependency_type: 'required' }] : [],
  files: [{ hashes: { sha512: sha512(release.content) }, url: `https://cdn.modrinth.com/${nameOf(release)}`, filename: nameOf(release), primary: true }],
});
const newestOf = (project: string) => releases.filter((release) => release.project === project).at(-1)!;

/** Files that arrive different from what the catalogue promised. */
let broken: string[] = [];

function modrinth(url: string, body: { hashes: string[] } | null): unknown {
  const { pathname, searchParams } = new URL(url);
  const route = pathname.replace('/v2', '');
  const known = (body?.hashes ?? []).flatMap((hash) => releases.filter((release) => sha512(release.content) === hash).map((release) => [hash, release] as const));
  if (route === '/version_files') return Object.fromEntries(known.map(([hash, release]) => [hash, versionOf(release)]));
  if (route === '/version_files/update') return Object.fromEntries(known.map(([hash, release]) => [hash, versionOf(newestOf(release.project))]));
  if (route === '/projects') return (JSON.parse(searchParams.get('ids')!) as string[]).map((id) => ({ id, slug: id, title: `The ${id}` }));
  if (route === '/search') return { total_hits: 1, hits: [{ project_id: 'map', slug: 'map', title: 'The map', author: 'someone', description: 'A map', downloads: 5 }] };
  const version = /^\/version\/(.+)$/.exec(route);
  if (version) return versionOf(releases.find((release) => versionOf(release).id === decodeURIComponent(version[1]!))!);
  const project = /^\/project\/(.+)\/version$/.exec(route);
  if (project) return [versionOf(newestOf(project[1]!))];
  throw new Error(`Unexpected request: ${url}`);
}

const list = async () => (await app.admin<ModList>('GET', '/servers/alpha/mods')).body;
const card = async () => (await app.admin<Server>('GET', '/servers/alpha')).body;
const files = () => readdirSync(file('alpha', 'mods')).sort();
const put = (release: Release) => writeFileSync(file('alpha', 'mods', nameOf(release)), release.content);

beforeAll(async () => {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith(API)) return Response.json(modrinth(url, init?.body ? JSON.parse(String(init.body)) : null));
    const name = url.replace('https://cdn.modrinth.com/', '');
    return new Response(new Uint8Array(broken.includes(name) ? Buffer.from('something else') : releases.find((release) => nameOf(release) === name)!.content));
  });
  app = await startTestApp();
  const dir = app.folder('alpha');
  const manifest = 'Manifest-Version: 1.0\r\nMain-Class: net.fabricmc.installer.ServerLauncher\r\n';
  writeFileSync(
    path.join(dir, 'server.jar'),
    makeZip([{ name: 'META-INF/MANIFEST.MF', content: manifest }, { name: 'install.properties', content: 'fabric-loader-version=0.20.1\ngame-version=26.4.1\n' }]),
  );
  await app.importServer('alpha');
});
beforeEach(() => {
  broken = [];
  mkdirSync(file('alpha', 'mods'), { recursive: true });
  for (const name of files()) unlinkSync(file('alpha', 'mods', name));
});
afterAll(async () => {
  await app.close();
  vi.unstubAllGlobals();
});

test('files are recognised, counted on the card, and hidden from an operator', async () => {
  put(lithium1);
  put(api2);
  writeFileSync(file('alpha', 'mods', 'own.jar'), jar('own', '0.1'));
  const { items } = (await app.admin<ModList>('POST', '/servers/alpha/mods/check', {})).body;
  expect(items.map(({ name, version, source, update }) => [name, version, source, update])).toEqual([
    ['Local own', '0.1', 'manual', null],
    ['The fabric-api', '2.0', 'modrinth', null],
    ['The lithium', '1.0', 'modrinth', '2.0'],
  ]);
  expect((await card()).modUpdates).toBe(1);

  const operator = await app.person('Operator', [{ serverId: 'alpha', role: 'operator' }]);
  expect((await operator<Server>('GET', '/servers/alpha')).body.modUpdates).toBe(0);
  for (const [method, url, body] of [
    ['GET', '/mods', undefined],
    ['GET', '/mods/search?source=modrinth', undefined],
    ['POST', '/mods/update', { files: null }],
    ['POST', '/mods/install', { source: 'modrinth', items: [{ projectId: 'map', versionId: 'map@1.0' }] }],
    ['PATCH', '/mods', { file: 'own.jar', enabled: false }],
    ['DELETE', '/mods?file=own.jar', undefined],
    ['POST', '/mods/upload?name=bad.jar', jar('bad', '1')],
  ] as const) {
    expect((await operator(method, `/servers/alpha${url}`, body)).status, `${method} ${url}`).toBe(403);
  }
  expect(files()).toEqual([nameOf(api2), nameOf(lithium1), 'own.jar']);
});

test('a mod comes with what it needs, but not when the file is a different one', async () => {
  expect((await app.admin<ModSearch>('GET', '/servers/alpha/mods/search?source=modrinth&query=map')).body.hits).toMatchObject([{ projectId: 'map', installed: false }]);
  const plan = (await app.admin<ModPlan>('GET', '/servers/alpha/mods/plan?source=modrinth&projectId=map')).body;
  expect(plan).toMatchObject({ items: [{ projectId: 'map' }, { projectId: 'library' }], missing: [] });
  const body = { source: 'modrinth', items: plan.items.map(({ projectId, versionId }) => ({ projectId, versionId })) };

  broken = [nameOf(library)];
  expect(await run('POST', '/servers/alpha/mods/install', body)).toMatchObject({ status: 'failed', error: expect.stringMatching(/checksum/) });
  expect(files()).toEqual([]);

  broken = [];
  expect(await run('POST', '/servers/alpha/mods/install', body)).toMatchObject({ status: 'done' });
  expect(files()).toEqual([nameOf(library), nameOf(map)]);
  expect((await app.admin('POST', '/servers/alpha/mods/install', body)).status).toBe(409);
});

test('everything is updated at once and can be taken back, also after a crash in the middle', async () => {
  put(lithium1);
  put(api1);
  await list();
  await app.admin('PATCH', '/servers/alpha/mods', { file: nameOf(api1), enabled: false });
  const before = [`${nameOf(api1)}.disabled`, nameOf(lithium1)];
  expect(files()).toEqual(before);
  await app.admin('POST', '/servers/alpha/mods/check', {});

  // One file that fails leaves all of them as they were.
  broken = [nameOf(lithium2)];
  expect(await run('POST', '/servers/alpha/mods/update', { files: null })).toMatchObject({ status: 'failed' });
  expect(files()).toEqual(before);

  broken = [];
  expect(await run('POST', '/servers/alpha/mods/update', { files: null })).toMatchObject({ status: 'done' });
  expect(files()).toEqual([`${nameOf(api2)}.disabled`, nameOf(lithium2)]);
  expect(await list()).toMatchObject({ undo: { count: 2 }, items: [{ version: '2.0', update: null }, { version: '2.0', update: null }] });

  expect(await run('POST', '/servers/alpha/mods/undo', {})).toMatchObject({ status: 'done' });
  expect(files()).toEqual(before);
  expect(readFileSync(file('alpha', 'mods', nameOf(lithium1)))).toEqual(lithium1.content);
  expect((await list()).undo).toBeNull();

  await app.admin('POST', '/servers/alpha/mods/check', {});
  const { body } = await app.admin('POST', '/servers/alpha/mods/update', { files: null });
  await app.job(body.jobId);
  // As if the web ended after the first file was replaced and before the second one.
  unlinkSync(file('alpha', 'mods', nameOf(lithium2)));
  app.app.services.db.prepare("UPDATE jobs SET status = 'running' WHERE id = ?").run(body.jobId);
  await app.restartWeb();
  expect(files()).toEqual(before);
});

test('a change of a running server waits for its restart', async () => {
  put(lithium1);
  await start('alpha');
  expect((await card()).needsRestart).toBe(false);
  expect((await app.admin('POST', '/servers/alpha/mods/upload?name=notes.txt', Buffer.from('text'))).status).toBe(400);
  expect((await app.admin('POST', '/servers/alpha/mods/upload?name=fake.jar', Buffer.from('text'))).status).toBe(400);
  expect((await card()).needsRestart).toBe(false);
  expect((await app.admin('POST', '/servers/alpha/mods/upload?name=own.jar', jar('own', '0.1'))).status).toBe(200);
  expect((await app.admin('POST', '/servers/alpha/mods/upload?name=own.jar', jar('own', '0.2'))).status).toBe(409);
  expect((await card()).needsRestart).toBe(true);
  expect((await app.admin('DELETE', `/servers/alpha/mods?file=${encodeURIComponent('../server.jar')}`)).status).toBe(404);
  expect(existsSync(file('alpha', 'server.jar'))).toBe(true);
});
