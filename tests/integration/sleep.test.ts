import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pingServer } from '../../src/server/ping.ts';
import { ProcessHistory } from '../../src/server/resources.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { waitFor } from '../helpers.ts';
import { join, type JoinResult } from '../player.ts';

const NEW = 779;
const OLD = 763;
let test: TestApp;
let port: number;

const file = (id: string, name: string, content: unknown) => writeFileSync(path.join(test.config.serversDir, id, name), JSON.stringify(content));
const server = async (id = 'alpha') => (await test.admin('GET', `/servers/${id}`)).body;
const sleep = async (id = 'alpha') => {
  if ((await server(id)).processState !== 'running') {
    await test.admin('POST', `/servers/${id}/start`, {});
    await test.state(id, 'running');
  }
  const answer = await test.admin('POST', `/servers/${id}/sleep`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  await waitFor(() => test.app.services.sleep.serverAt(test.app.services.store.gamePort(id)!) === id, 'the doorman');
};
const message = (result: JoinResult) => (result.end === 'message' ? result.message : JSON.stringify(result));

beforeAll(async () => {
  test = await startTestApp({ sleep: true });
  port = test.firstPort;
  await test.importServer('alpha', { behaviour: { startupMs: 400 }, properties: { motd: 'Hello there' } });
  file('alpha', 'usercache.json', [{ name: 'Alice', uuid: 'a' }, { name: 'Griefer', uuid: 'g' }]);
  file('alpha', 'banned-players.json', [{ name: 'Griefer', uuid: 'g', expires: 'forever' }]);
});
afterAll(() => test.close());

describe('sleeping', () => {
  it('puts a server to sleep when nobody has played for ten minutes', async () => {
    await test.admin('POST', '/servers/alpha/start', {});
    await test.state('alpha', 'running');
    await test.admin('POST', '/servers/alpha/command', { command: 'join Alice' });
    await waitFor(() => test.app.services.servers.onlineCount('alpha') === 1, 'Alice to join');
    test.clockOffset += 11 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await server()).state).toBe('running');

    await test.admin('POST', '/servers/alpha/command', { command: 'leave Alice' });
    await waitFor(() => test.app.services.servers.emptyForMs('alpha') !== null, 'Alice to leave');
    test.clockOffset += 11 * 60_000;
    await test.state('alpha', 'sleeping');
    expect(test.app.services.servers.process('alpha')?.pid ?? null).toBeNull();
  });

  it('answers the server list without waking up, and shows whose port it is', async () => {
    await waitFor(() => test.app.services.sleep.serverAt(port) === 'alpha', 'the doorman');
    const { status, online } = await pingServer('127.0.0.1', port);
    expect(status).toMatchObject({ description: { text: 'Hello there\n§r§7Sleeping. Join to wake it up.' }, version: { protocol: expect.any(Number) } });
    expect(online).toBe(0);
    expect((await server()).state).toBe('sleeping');
    const { ports } = (await test.admin('GET', '/ports')).body;
    expect(ports.find((row: { port: number }) => row.port === port)).toMatchObject({ serverId: 'alpha' });
  });

  it('is not woken up by strangers and banned players', async () => {
    expect(message(await join({ port, protocol: NEW, name: 'Stranger' }))).toContain('Only players it already knows');
    expect(message(await join({ port, protocol: NEW, name: 'griefer' }))).toContain("You can't wake up alpha.");
    await test.admin('PATCH', '/servers/alpha/sleep', { sleepWake: 'nobody' });
    expect(message(await join({ port, protocol: NEW, name: 'Alice' }))).toContain('only be woken up in Unlucky Hosting');
    await test.admin('PATCH', '/servers/alpha/sleep', { sleepWake: 'known' });
    expect((await server()).state).toBe('sleeping');
  });

  it('stays asleep when the application restarts', async () => {
    await test.restartWeb();
    await waitFor(() => test.app.services.sleep.serverAt(port) === 'alpha', 'the doorman');
    expect((await server()).state).toBe('sleeping');
  });

  it('keeps a player waiting and sends them in when the server really answers', async () => {
    file('alpha', 'fake-server.json', { startupMs: 400, deafMs: 700 });
    const result = await join({ port, protocol: NEW, name: 'Alice', host: 'play.example.test' });
    expect(result).toEqual({ end: 'transfer', host: 'play.example.test', port });
    await expect(pingServer('127.0.0.1', port)).resolves.toBeDefined();
    file('alpha', 'fake-server.json', { startupMs: 400 });
    expect((await server()).state).toBe('running');
    expect((await test.admin('GET', '/servers/alpha/settings')).body.properties['accepts-transfers']).toBe('true');
    expect(await test.console('alpha')).toContain('Done');
  });

  it('asks players with an older Minecraft to join again', async () => {
    await sleep();
    expect(message(await join({ port, protocol: OLD, name: 'Alice' }))).toMatch(/^Waking up alpha\. Join again in about \d+ seconds\.$/);
    await test.state('alpha', 'running');
  });

  it('takes the port back and says why when the server does not start', async () => {
    await sleep();
    file('alpha', 'fake-server.json', { crashOnStart: true });
    expect(message(await join({ port, protocol: NEW, name: 'Alice' }))).toContain('alpha could not start');
    await test.state('alpha', 'sleeping');
    expect((await server()).note).toMatch(/^Could not wake up: /);
    await waitFor(() => test.app.services.sleep.serverAt(port) === 'alpha', 'the doorman');
    file('alpha', 'fake-server.json', {});
  });

  it('stops waking up when somebody tries too often', async () => {
    await sleep();
    const limited = await join({ port, protocol: OLD, name: 'Alice' });
    expect(message(limited)).toMatch(/^Too many attempts to wake it up\. Try again in \d+ (minutes|seconds)\.$/);
    expect((await server()).state).toBe('sleeping');
  });

  it('puts an empty server to sleep when another one needs its memory', async () => {
    await test.importServer('beta', { port: port + 1 });
    await test.admin('POST', '/servers/alpha/start', {});
    await test.state('alpha', 'running');
    // Only a little is missing, because on Linux the small memory that the fake server really uses counts.
    const { servers, store } = test.app.services;
    const { neededMb } = servers.memory(store.get('beta'));
    Object.defineProperty(test.memory, 'availableMb', { get: () => (servers.isUp('alpha') ? neededMb - 1 : 16_384) });
    expect((await test.admin('POST', '/servers/beta/start', {})).body).toMatchObject({ error: { code: 'memory' } });
    await waitFor(() => test.app.services.servers.emptyForMs('alpha') !== null, 'the number of players');
    test.clockOffset += 3 * 60_000;
    const { jobId } = (await test.admin('POST', '/servers/beta/start', {})).body;
    expect(await test.job(jobId)).toMatchObject({ status: 'done' });
    await test.state('beta', 'running');
    expect((await server()).state).toBe('sleeping');
  });
});

describe('closing the application', () => {
  it('leaves the database alone when a measurement ends after it', async () => {
    if ((await server()).processState !== 'running') await test.admin('POST', '/servers/alpha/start', {});
    await test.state('alpha', 'running');
    let finish!: (memoryMb: number | null) => void;
    const sample = vi.spyOn(ProcessHistory.prototype, 'sample').mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    try {
      await waitFor(() => sample.mock.calls.length > 0, 'a measurement');
      const { store } = test.app.services;
      await test.app.close();
      const ports = vi.spyOn(store, 'gamePort');
      finish(null);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(ports).not.toHaveBeenCalled();
    } finally {
      sample.mockRestore();
      await test.startWeb();
    }
  });
});
