import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_TAG, UNCHANGED } from '../../src/server/backups.ts';
import { PASSWORD, startTestApp, type TestApp } from '../app.ts';
import { serverFiles } from '../server-files.ts';

let test: TestApp;
const { file, overview, run, write, read, backUp, restore, start } = serverFiles(() => test);

/** An automatic backup with the cleaning up that starts right after the last waiting one. */
const automatic = async (id: string) => {
  const { backups, jobs } = test.app.services;
  const result = await backups.scheduled(id);
  await jobs.whenIdle(id);
  const cleaning = jobs.active(null);
  if (cleaning) await jobs.finished(cleaning.id);
  return result;
};

beforeAll(async () => {
  test = await startTestApp();
  await test.useRestic();
}, 120_000);
afterAll(() => test.close());

describe('backup and restore', () => {
  it('backs up a running server and brings back a deleted part of the world', async () => {
    const id = await test.importServer('alpha', { port: test.firstPort, behaviour: { saveMs: 50 } }, { name: 'Plímbus, "test"' });
    write(id, 'world/region/r.5.5.mca', 'chunks');
    write(id, 'mods/some.jar', 'mod');
    write(id, 'logs/old.log', 'old log');
    await start(id);

    const backup = await backUp(id, 'Before the party, 100 %');
    const commands = await test.console(id);
    const order = ['Automatic saving is now disabled', 'Saved the game', 'Automatic saving is now enabled'].map((text) => commands.indexOf(text));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect((await overview(id)).backups[0]).toMatchObject({ reason: 'manual', note: 'Before the party, 100 %', mcVersion: '26.4.1' });

    rmSync(file(id, 'world/region'), { recursive: true });
    write(id, 'mods/some.jar', 'broken');
    write(id, 'mods/added.jar', 'added later');
    write(id, 'logs/new.log', 'new log');
    expect(await restore(id, backup)).toMatchObject({ status: 'done', message: 'Restored.' });

    expect(read(id, 'world/region/r.5.5.mca')).toBe('chunks');
    expect(read(id, 'mods/some.jar')).toBe('mod');
    expect(existsSync(file(id, 'mods/added.jar'))).toBe(false);
    // Logs are not in the backup, so the current ones stay.
    expect(read(id, 'logs/new.log')).toBe('new log');
    await test.state(id, 'running');
    expect(readdirSync(test.config.serversDir).filter((name) => name.startsWith('.'))).toEqual([]);

    const after = await overview(id);
    expect(after.backups.map((item) => item.reason)).toEqual(['before-restore', 'manual']);
    // The state from before the restore can be brought back too.
    expect(await restore(id, after.backups[0]!.id)).toMatchObject({ status: 'done' });
    expect(read(id, 'mods/added.jar')).toBe('added later');
    expect(existsSync(file(id, 'world/region/r.5.5.mca'))).toBe(false);
  });

  it('recognizes Fabric save confirmations logged as system chat', async () => {
    const id = await test.importServer('fabric-save', { port: test.firstPort + 2, behaviour: { systemChatSave: true } });
    await start(id);
    await backUp(id);
    const log = await test.console(id);
    expect(log).toContain('System chat: Saved the game');
    expect(log.indexOf('Automatic saving is now enabled')).toBeGreaterThan(log.indexOf('System chat: Saved the game'));
    await test.admin('POST', '/servers/' + id + '/stop');
    await test.state(id, 'stopped');
  });

  it('restores only the world and leaves the rest', async () => {
    const id = await test.importServer('worlds', { port: test.firstPort + 1, properties: { 'level-name': 'my [old] world' } });
    write(id, 'my [old] world/level.dat', 'level 1');
    write(id, 'my [old] world_nether/DIM-1/a.mca', 'nether 1');
    write(id, 'config/some.json', 'config 1');
    const backup = await backUp(id);

    write(id, 'my [old] world/level.dat', 'level 2');
    write(id, 'my [old] world/extra.dat', 'extra');
    rmSync(file(id, 'my [old] world_nether'), { recursive: true });
    write(id, 'my [old] world_the_end/DIM1/a.mca', 'end 2');
    write(id, 'config/some.json', 'config 2');
    expect(await restore(id, backup, 'world')).toMatchObject({ status: 'done' });

    expect(read(id, 'my [old] world/level.dat')).toBe('level 1');
    expect(existsSync(file(id, 'my [old] world/extra.dat'))).toBe(false);
    expect(read(id, 'my [old] world_nether/DIM-1/a.mca')).toBe('nether 1');
    expect(existsSync(file(id, 'my [old] world_the_end'))).toBe(false);
    expect(read(id, 'config/some.json')).toBe('config 2');
  });

  it('turns saving on again when the backup fails, and says so', async () => {
    const { restic } = test.app.services;
    const original = restic.backup;
    restic.backup = async () => {
      throw new Error('The disk is on fire.');
    };
    try {
      expect(await run('POST', '/servers/alpha/backups', { note: '' })).toMatchObject({ status: 'failed', error: 'The disk is on fire.' });
    } finally {
      restic.backup = original;
    }
    const lines = await test.console('alpha');
    expect(lines.lastIndexOf('Automatic saving is now enabled')).toBeGreaterThan(lines.lastIndexOf('Automatic saving is now disabled'));
    expect((await overview('alpha')).error).toBe('The disk is on fire.');
    expect((await test.admin('GET', '/servers/alpha')).body.state).toBe('running');
  });

  it('does not wake the disk for a stopped server without changes', async () => {
    const { backups } = test.app.services;
    await automatic('worlds');
    const { backups: before } = await overview('worlds');
    const away = `${test.config.backupsDir}-away`;
    renameSync(test.config.backupsDir, away);
    try {
      expect(await backups.scheduled('worlds')).toBe(UNCHANGED);
      expect(await overview('worlds')).toMatchObject({ unchanged: true, error: null });
      // Neither the tab nor the health check needs the disk.
      expect((await overview('worlds')).backups).toEqual(before);
      expect((await test.guest('GET', '/health')).status).toBe(200);
      expect(existsSync(test.config.backupsDir)).toBe(false);
    } finally {
      renameSync(away, test.config.backupsDir);
    }
  });

  it('keeps only as many automatic backups as the server allows', async () => {
    const id = 'worlds';
    const ofReason = async (reason: string) => (await overview(id)).backups.filter((item) => item.reason === reason).map((item) => item.id);
    expect((await overview(id)).keep).toBeNull();
    expect((await test.admin('PUT', `/servers/${id}/backups/limit`, { keep: 0 })).status).toBe(400);
    expect((await test.admin('PUT', `/servers/${id}/backups/limit`, { keep: 2 })).status).toBe(200);
    expect((await overview(id)).keep).toBe(2);
    const manual = await ofReason('manual');
    expect(await ofReason('schedule')).toHaveLength(1);

    for (const level of ['a', 'b']) {
      write(id, 'my [old] world/level.dat', `level ${level}`);
      await automatic(id);
    }
    // The daily rule would have left one, because all of them are from today.
    const kept = await ofReason('schedule');
    expect(kept).toHaveLength(2);
    expect(await ofReason('manual')).toEqual(manual);

    // A lower limit counts even when the server has not changed since.
    await test.admin('PUT', `/servers/${id}/backups/limit`, { keep: 1 });
    await automatic(id);
    expect(await ofReason('schedule')).toEqual([kept[0]]);
  }, 90_000);

  it('backs up its own database without secrets, and a new installation can use it', async () => {
    const { restic, kv } = test.app.services;
    const copies = async () => (await restic.snapshots()).filter((snapshot) => snapshot.tags.includes(APP_TAG));
    await automatic('worlds');
    const before = (await copies()).length;
    expect(await automatic('worlds')).toBe(UNCHANGED);
    expect(await copies()).toHaveLength(before);

    // A changed setting is enough, although no server has changed.
    await test.person('Friend', [{ serverId: 'worlds', role: 'manager' }]);
    const connection = { token: 'cf-very-secret-token', zoneId: 'z', zoneName: 'example.test', privateIp: null, tailscaleIp: null, defaultAddress: 'public', autoSince: null };
    kv.set('dns', connection);
    const original = restic.backup;
    restic.backup = async () => {
      throw new Error('The disk is on fire.');
    };
    try {
      expect(await automatic('worlds')).toBe(UNCHANGED);
    } finally {
      restic.backup = original;
    }
    expect((await overview('worlds')).error).toContain('The disk is on fire.');
    expect(await automatic('worlds')).toBe(UNCHANGED);
    expect((await overview('worlds')).error).toBeNull();
    // The live connection keeps its token.
    expect(kv.get('dns')).toEqual(connection);
    kv.set('dns', null);
    expect(existsSync(path.join(test.config.dataDir, 'app-backup'))).toBe(false);

    const newest = (await copies()).sort((a, b) => b.createdAt - a.createdAt)[0]!;
    const fresh = await startTestApp();
    try {
      await fresh.app.close();
      for (const name of readdirSync(fresh.config.dataDir)) if (name.startsWith('db.sqlite')) rmSync(path.join(fresh.config.dataDir, name));
      const target = path.join(fresh.config.dataDir, 'restored');
      await restic.restore(newest.id, '/', target, () => undefined);
      expect(readdirSync(target)).toEqual(['db.sqlite']);
      expect(readFileSync(path.join(target, 'db.sqlite')).includes(connection.token)).toBe(false);
      renameSync(path.join(target, 'db.sqlite'), path.join(fresh.config.dataDir, 'db.sqlite'));
      await fresh.startWeb();

      const { db, kv: restored } = fresh.app.services;
      for (const table of ['sessions', 'invites']) expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), table).toBe(0);
      expect(restored.get('dns')).toEqual({ ...connection, token: '' });
      expect((await fresh.guest('POST', '/login', { name: 'Friend', password: PASSWORD })).status).toBe(200);
      expect(db.prepare("SELECT role FROM grants JOIN users ON users.id = user_id WHERE users.name = 'Friend'").pluck().all()).toEqual(['manager']);
    } finally {
      await fresh.close();
    }
  }, 90_000);

  it('can rebuild the list from the repository alone', async () => {
    const { backups, db } = test.app.services;
    const before = await overview('alpha');
    db.prepare('DELETE FROM backups').run();
    await backups.exclusive(null, () => backups.refresh());
    const after = await overview('alpha');
    expect(after.backups.map(({ id, reason, note, mcVersion }) => ({ id, reason, note, mcVersion }))).toEqual(
      before.backups.map(({ id, reason, note, mcVersion }) => ({ id, reason, note, mcVersion })),
    );
    expect(after.storage.repositoryBytes).toBeGreaterThan(0);
  });

  it('refuses an empty folder in place of the known repository', async () => {
    const away = `${test.config.backupsDir}-away`;
    renameSync(test.config.backupsDir, away);
    mkdirSync(test.config.backupsDir);
    try {
      expect((await run('POST', '/servers/alpha/backups', { note: '' })).status).toBe('failed');
      expect(readdirSync(test.config.backupsDir)).toEqual([]);
    } finally {
      rmSync(test.config.backupsDir, { recursive: true });
      renameSync(away, test.config.backupsDir);
    }
    await backUp('alpha');
  });

  it('only lets a Manager of that server work with backups', async () => {
    const operator = await test.person('Operator', [{ serverId: 'alpha', role: 'operator' }]);
    const other = await test.person('Other', [{ serverId: 'worlds', role: 'manager' }]);
    const backup = (await overview('alpha')).backups[0]!.id;
    for (const [method, url, body] of [
      ['GET', '/servers/alpha/backups', undefined],
      ['POST', '/servers/alpha/backups', { note: '' }],
      ['PUT', '/servers/alpha/backups/limit', { keep: 1 }],
      ['POST', `/servers/alpha/backups/${backup}/restore`, { scope: 'server' }],
      ['DELETE', '/servers/alpha', { confirmName: 'alpha' }],
      ['GET', '/servers/alpha/schedules', undefined],
    ] as const) {
      expect((await operator(method, url, body)).status, `${method} ${url}`).toBe(403);
      expect((await other(method, url, body)).status, `${method} ${url}`).toBe(404);
    }
    // A backup of another server can not be restored over this one.
    expect((await other('POST', `/servers/worlds/backups/${backup}/restore`, { scope: 'server' })).status).toBe(404);
    expect((await other('DELETE', '/servers/worlds', { confirmName: 'worlds' })).status).toBe(403);
    expect((await other('GET', '/deleted-servers')).status).toBe(403);
  });
});
