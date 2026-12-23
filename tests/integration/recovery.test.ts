import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startTestApp, type TestApp } from '../app.ts';
import { waitFor } from '../helpers.ts';
import { serverFiles } from '../server-files.ts';

/** Lets a test decide which rename the disk refuses. */
const disk = vi.hoisted(() => ({ refuses: (_target: string): boolean => false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const rename: typeof real.rename = async (from, to) => {
    if (disk.refuses(String(to))) throw new Error('No space left on device.');
    await real.rename(from, to);
  };
  return { ...real, rename, default: { ...real, rename } };
});

let test: TestApp;
const { file, overview, run, write, read, start } = serverFiles(() => test);

function interrupted(serverId: string, kind: string, data: Record<string, unknown>) {
  test.app.services.db
    .prepare("INSERT INTO jobs (id, server_id, kind, title, status, data, started_at) VALUES (?, ?, ?, 'Interrupted work', 'running', ?, ?)")
    .run(crypto.randomUUID(), serverId, kind, JSON.stringify(data), Date.now());
}

beforeAll(async () => {
  test = await startTestApp();
  await test.useRestic();
  await test.importServer('alpha');
  await start('alpha');
}, 120_000);
afterAll(() => test.close());

describe('interrupted work', () => {
  it('turns saving on again after a backup was cut off', async () => {
    await test.admin('POST', '/servers/alpha/command', { command: 'save-off' });
    await waitFor(async () => (await test.console('alpha')).trimEnd().endsWith('Automatic saving is now disabled'), 'saving to be off');
    interrupted('alpha', 'backup', { savingOff: true });
    await test.restartWeb();
    await waitFor(async () => (await test.console('alpha')).trimEnd().endsWith('Automatic saving is now enabled'), 'saving to be on');
    expect((await overview('alpha')).error).toMatch(/interrupted/);
  });

  it('finishes a restore that was cut off between renames', async () => {
    const id = await test.importServer('halfway', { port: test.firstPort + 2 });
    write(id, 'world/level.dat', 'restored');
    write(id, 'logs/latest.log', 'kept');
    const { serversDir } = test.config;
    // The moment when the old folder is away and the restored one is not in place yet.
    renameSync(file(id), path.join(serversDir, '.restore-halfway'));
    mkdirSync(path.join(serversDir, '.old-halfway/world'), { recursive: true });
    mkdirSync(path.join(serversDir, '.old-halfway/logs'));
    writeFileSync(path.join(serversDir, '.old-halfway/world/level.dat'), 'old');
    rmSync(path.join(serversDir, '.restore-halfway/logs'), { recursive: true });
    writeFileSync(path.join(serversDir, '.old-halfway/logs/latest.log'), 'kept');
    interrupted(id, 'restore', { scope: 'server', wasUp: true, swapping: true, worlds: [], restored: [] });
    await test.restartWeb();
    expect(read(id, 'world/level.dat')).toBe('restored');
    expect(existsSync(file(id, 'logs/latest.log'))).toBe(true);
    await test.state(id, 'running');
    expect(readdirSync(serversDir).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('throws away a restore that did not get to the renames', async () => {
    const { serversDir } = test.config;
    await test.admin('POST', '/servers/halfway/stop', {});
    await test.state('halfway', 'stopped');
    mkdirSync(path.join(serversDir, '.restore-halfway'));
    interrupted('halfway', 'restore', { scope: 'server', wasUp: false, swapping: false, worlds: [], restored: [] });
    await test.restartWeb();
    expect(read('halfway', 'world/level.dat')).toBe('restored');
    expect(readdirSync(serversDir).filter((name) => name.startsWith('.'))).toEqual([]);
  });
});

describe('a disk that refuses to swap the files', () => {
  it.each(['server', 'world'] as const)('keeps the files as they were and starts the server again (%s)', async (scope) => {
    const id = await test.importServer(`full-${scope}`, { port: test.firstPort + (scope === 'server' ? 3 : 4), properties: { 'level-name': 'world' } });
    write(id, 'world/level.dat', 'level 1');
    write(id, 'world_nether/DIM-1/a.mca', 'nether 1');
    expect(await run('POST', `/servers/${id}/backups`, { note: '' })).toMatchObject({ status: 'done' });
    const backup = (await overview(id)).backups[0]!;
    write(id, 'world/level.dat', 'level 2');
    write(id, 'world_nether/DIM-1/a.mca', 'nether 2');
    await start(id);

    let refused = 0;
    const target = scope === 'server' ? file(id) : file(id, 'world_nether');
    disk.refuses = (to) => path.resolve(to) === path.resolve(target) && refused++ === 0;
    try {
      expect(await run('POST', `/servers/${id}/backups/${backup.id}/restore`, { scope })).toMatchObject({ status: 'failed', error: 'No space left on device.' });
    } finally {
      disk.refuses = () => false;
    }
    expect(refused).toBeGreaterThan(0);
    expect(read(id, 'world/level.dat')).toBe('level 2');
    expect(read(id, 'world_nether/DIM-1/a.mca')).toBe('nether 2');
    await test.state(id, 'running');

    expect(await run('POST', `/servers/${id}/backups/${backup.id}/restore`, { scope })).toMatchObject({ status: 'done' });
    expect(read(id, 'world/level.dat')).toBe('level 1');
    expect(read(id, 'world_nether/DIM-1/a.mca')).toBe('nether 1');
    expect(readdirSync(test.config.serversDir).filter((name) => name.startsWith('.'))).toEqual([]);
    await test.state(id, 'running');
    await test.admin('POST', `/servers/${id}/stop`, {});
    await test.state(id, 'stopped');
  });
});

describe('deleting a server', () => {
  it('needs the exact name', async () => {
    expect((await test.admin('DELETE', '/servers/halfway', { confirmName: 'Halfway' })).body.error.code).toBe('name-mismatch');
  });

  it('deletes nothing when the last backup fails', async () => {
    const { restic } = test.app.services;
    const original = restic.backup;
    restic.backup = async () => {
      throw new Error('No space.');
    };
    await start('halfway');
    try {
      expect(await run('DELETE', '/servers/halfway', { confirmName: 'halfway' })).toMatchObject({ status: 'failed', error: 'No space.' });
    } finally {
      restic.backup = original;
    }
    expect(read('halfway', 'world/level.dat')).toBe('restored');
    await test.state('halfway', 'running');
  });

  it('keeps a backup, from which the folder can be brought back and imported', async () => {
    expect(await run('DELETE', '/servers/halfway', { confirmName: 'halfway' })).toMatchObject({ status: 'done' });
    expect(existsSync(file('halfway'))).toBe(false);
    expect((await test.admin('GET', '/servers/halfway')).status).toBe(404);
    expect(readdirSync(test.config.serversDir).filter((name) => name.startsWith('.'))).toEqual([]);

    const deleted = (await test.admin('GET', '/deleted-servers')).body;
    expect(deleted).toMatchObject([{ serverId: 'halfway', serverName: 'halfway', folderExists: false, backup: { reason: 'before-delete' } }]);
    expect((await test.admin('POST', `/deleted-servers/alpha/${deleted[0].backup.id}/restore`)).status).toBe(409);
    expect((await test.admin('POST', `/deleted-servers/..%2Fescape/${deleted[0].backup.id}/restore`)).status).toBe(400);
    expect(await run('POST', `/deleted-servers/halfway/${deleted[0].backup.id}/restore`)).toMatchObject({ status: 'done' });
    expect(read('halfway', 'world/level.dat')).toBe('restored');
    await test.importServer('halfway');
    expect((await overview('halfway')).backups[0]!.reason).toBe('before-delete');
  });
});
