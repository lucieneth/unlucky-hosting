import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { UpdateStatus } from '../../src/shared/api.ts';
import { readCurrentRelease, releaseDir, releasesDir, writeCurrentRelease } from '../../src/supervisor/releases.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { tempDir, waitFor } from '../helpers.ts';

/**
 * A tiny stand-in for the repository of this application. Its build copies `main.js`, so every
 * commit can behave differently. The real thing is built by the check of the container.
 */
const temp = tempDir();
const remote = path.join(temp.dir, 'remote.git');
const author = path.join(temp.dir, 'author');
const appDir = path.join(temp.dir, 'app');

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const WORKING = `
import http from 'node:http';
import { existsSync } from 'node:fs';
import path from 'node:path';
if (process.env.UH_TRIAL !== '1') throw new Error('not a trial');
if (!existsSync(path.join(process.env.DATA_DIR, 'db.sqlite'))) throw new Error('no copy of the database');
if (process.env.HOST !== '127.0.0.1') throw new Error('reachable from outside');
process.on('disconnect', () => process.exit(0));
process.on('message', () => process.exit(0));
// Like the real one: pages are only for those who ask for HTML.
http.createServer((request, response) => {
  const isApi = request.url === '/api/v1/health';
  const isPage = request.url === '/' && String(request.headers.accept).includes('text/html');
  response.writeHead(isApi || isPage ? 200 : 404, { 'content-type': isPage ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8' }).end('{}');
}).listen(Number(process.env.PORT), process.env.HOST);
`;

function publish(summary: string, files: Record<string, string>): string {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(author, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  git(author, 'add', '-A');
  git(author, 'commit', '-q', '-m', summary);
  git(author, 'push', '-q', 'origin', 'main');
  return git(author, 'rev-parse', 'HEAD');
}

const manifest = { name: 'stand-in', version: '1.0.0', type: 'module', scripts: { build: 'node build.js' } };
const lock = { name: 'stand-in', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'stand-in', version: '1.0.0' } } };
const BUILD = `
import { cpSync } from 'node:fs';
cpSync('main.js', 'dist/server/main.js');
cpSync('supervisor.js', 'dist/supervisor/main.js');
`;

let app: TestApp;
let first: string;

const status = async (): Promise<UpdateStatus> => (await app.admin('POST', '/update/check')).body;
async function update() {
  const answer = await app.admin('POST', '/update');
  expect(answer.status).toBe(200);
  return app.job(answer.body.jobId);
}

beforeAll(async () => {
  mkdirSync(author, { recursive: true });
  git(temp.dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(author, 'init', '-q', '-b', 'main');
  git(author, 'remote', 'add', 'origin', remote);
  first = publish('First version', {
    'package.json': JSON.stringify(manifest),
    'package-lock.json': JSON.stringify(lock),
    'build.js': BUILD,
    'main.js': WORKING,
    'supervisor.js': '// one',
    'secret-notes.txt': 'only needed while building',
  });
  git(temp.dir, 'clone', '-q', '-c', 'core.autocrlf=false', remote, appDir);
  app = await startTestApp({ appDir, release: first });
  const dir = releaseDir(app.config.dataDir, first);
  mkdirSync(path.join(dir, 'dist', 'supervisor'), { recursive: true });
  writeFileSync(path.join(dir, 'dist', 'supervisor', 'main.js'), '// one');
  writeCurrentRelease(app.config.dataDir, { sha: first, previous: null });
});

afterAll(async () => {
  await app.close();
  temp.remove();
});

describe('updating the application', () => {
  test('only an admin sees and starts it', async () => {
    const manager = await app.person('Manager', []);
    expect((await manager('GET', '/update')).status).toBe(403);
    expect((await manager('POST', '/update')).status).toBe(403);
  });

  test('says when there is nothing new', async () => {
    expect(await status()).toMatchObject({ supported: true, current: first, available: null, changes: [], error: null });
    expect((await app.admin('POST', '/update')).status).toBe(409);
  });

  test('a version that cannot be built changes nothing', async () => {
    const broken = publish('Break the build', { 'build.js': 'process.exit(1);' });
    expect(await status()).toMatchObject({ available: broken, changes: [{ sha: broken, summary: 'Break the build' }] });
    const job = await update();
    expect(job).toMatchObject({ status: 'failed', error: expect.stringContaining('could not be built, so nothing changed') });
    expect(readCurrentRelease(app.config.dataDir)).toEqual({ sha: first, previous: null });
    expect(readdirSync(releasesDir(app.config.dataDir))).toEqual([first]);
  });

  test('a version that does not start changes nothing', async () => {
    publish('Break the start', { 'build.js': BUILD, 'main.js': 'throw new Error("broken on purpose");' });
    await status();
    const job = await update();
    expect(job).toMatchObject({ status: 'failed', error: expect.stringContaining('did not start properly, so nothing changed') });
    expect(app.logs.join('\n')).toContain('broken on purpose');
    expect(readCurrentRelease(app.config.dataDir)).toEqual({ sha: first, previous: null });
    expect(readdirSync(releasesDir(app.config.dataDir))).toEqual([first]);
    expect(git(appDir, 'rev-parse', 'HEAD')).toBe(first);
    expect(app.webRestarts).toBe(0);
    // Nothing stays locked after a failure.
    expect((await app.admin('GET', '/servers')).status).toBe(200);
    expect(app.app.services.jobs.anyActive()).toBeNull();
  });

  test('keeps the last known answer when GitHub cannot be reached', async () => {
    git(appDir, 'remote', 'set-url', 'origin', path.join(temp.dir, 'nowhere.git'));
    const answer = await status();
    git(appDir, 'remote', 'set-url', 'origin', remote);
    expect(answer.error).toMatch(/could not be reached/);
    expect(answer.changes).toHaveLength(2);
  });

  test('switches to a version that works, after a running job ends', async () => {
    const good = publish('Fix everything', { 'main.js': WORKING });
    expect((await status()).changes.map((change) => change.summary)).toEqual(['Fix everything', 'Break the start', 'Break the build']);

    const { jobs } = app.app.services;
    const answer = await app.admin('POST', '/update');
    let finish = () => {};
    const backup = jobs.start({ serverId: 'smp', kind: 'backup', title: 'Backing up' }, () => new Promise<void>((resolve) => (finish = resolve)));
    await waitFor(() => jobs.get(answer.body.jobId)?.message?.startsWith('Waiting until this finishes'), 'the update to wait', 60_000);
    expect(readCurrentRelease(app.config.dataDir)?.sha).toBe(first);
    expect((await app.admin('GET', '/update')).body.job).toMatchObject({ kind: 'app-update', status: 'running' });
    finish();
    await jobs.finished(backup.id);

    expect(await app.job(answer.body.jobId)).toMatchObject({ status: 'done', message: null });
    expect(readCurrentRelease(app.config.dataDir)).toEqual({ sha: good, previous: first });
    expect(existsSync(path.join(releaseDir(app.config.dataDir, good), 'package.json'))).toBe(true);
    expect(existsSync(path.join(releaseDir(app.config.dataDir, good), 'secret-notes.txt'))).toBe(false);
    expect(readFileSync(path.join(releaseDir(app.config.dataDir, good), 'dist', 'server', 'main.js'), 'utf8')).toBe(WORKING);
    expect(git(appDir, 'rev-parse', 'HEAD')).toBe(good);
    await waitFor(() => app.webRestarts === 1, 'the web process to be replaced');
    expect((await app.admin('GET', '/audit')).body[0]).toMatchObject({ userName: 'Owner', summary: `Updated the application to ${good.slice(0, 7)}` });
    // The old process waits for its replacement and starts nothing new.
    expect(() => jobs.start({ serverId: 'smp', kind: 'backup', title: 'Backing up' }, async () => undefined)).toThrow(/switching to a new version/);
    jobs.close(null);
  });

  test('a version that needs a newer supervisor waits for a restart of the container', async () => {
    const next = publish('Change the supervisor', { 'main.js': 'process.exit(3);', 'supervisor.js': '// two' });
    await status();
    const job = await update();
    expect(job).toMatchObject({ status: 'done', message: expect.stringContaining('Restart the app in TrueNAS') });
    expect(readCurrentRelease(app.config.dataDir)?.sha).toBe(next);
    expect(app.webRestarts).toBe(1);
    app.app.services.supervisor.info!.release = first;
    expect(await status()).toMatchObject({ available: null, supervisorOutdated: true });
  });
});

test('a copy started by hand does not offer updates', async () => {
  const other = await startTestApp();
  try {
    expect((await other.admin('GET', '/update')).body).toMatchObject({ supported: false, available: null });
    expect((await other.admin('POST', '/update')).status).toBe(409);
  } finally {
    await other.close();
  }
});
