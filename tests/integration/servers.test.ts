import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerMessage } from '../../src/shared/api.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { waitFor } from '../helpers.ts';

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.close());

const file = (id: string, name: string) => path.join(app.config.serversDir, id, name);
const read = (id: string, name: string) => readFileSync(file(id, name), 'utf8');
const get = async (id: string) => (await app.admin('GET', `/servers/${id}`)).body;
const command = (id: string, text: string) => app.admin('POST', `/servers/${id}/command`, { command: text });
const start = (id: string, force = false) => app.admin('POST', `/servers/${id}/start`, { force });
const stop = async (id: string) => {
  await app.admin('POST', `/servers/${id}/stop`);
  await app.state(id, 'stopped');
};

describe('import', () => {
  test('a folder is recognized, its port kept, and it disappears from the list', async () => {
    app.folder('plimbus', { port: app.firstPort, properties: { motd: 'Hi' } });
    app.folder('not a valid name');
    const folders = (await app.admin('GET', '/import')).body;
    expect(folders.map((entry: { folder: string }) => entry.folder)).toContain('plimbus');
    const detected = await app.admin('GET', '/import/plimbus');
    expect(detected.body).toMatchObject({ software: 'vanilla', mcVersion: '26.4.1', java: 25, port: app.firstPort, portNote: null, eulaAccepted: true });
    await app.importServer('plimbus');
    expect(await get('plimbus')).toMatchObject({ name: 'plimbus', state: 'stopped', port: app.firstPort, mcVersion: '26.4.1' });
    expect((await app.admin('GET', '/import')).body.map((entry: { folder: string }) => entry.folder)).not.toContain('plimbus');
    expect((await app.admin('GET', '/import/plimbus')).status).toBeGreaterThanOrEqual(400);
  });

  test('a taken port or one outside the range is replaced by a free one', async () => {
    app.folder('second', { port: app.firstPort });
    const detected = (await app.admin('GET', '/import/second')).body;
    expect(detected.port).toBe(app.firstPort + 1);
    expect(detected.portNote).toEqual(expect.any(String));
    await app.importServer('second');
    expect(read('second', 'server.properties')).toContain(`server-port=${app.firstPort + 1}\n`);
    app.folder('third', { port: 25500 });
    expect((await app.admin('GET', '/import/third')).body).toMatchObject({ portInFolder: 25500, port: app.firstPort + 2 });
    expect((await app.admin('POST', '/import', { folder: 'third', name: 'x', mcVersion: null, java: 25, memoryMb: 1024, jar: 'server.jar', port: app.firstPort })).status).toBe(409);
    expect((await app.admin('GET', `/import/${encodeURIComponent('../data')}`)).status).toBeGreaterThanOrEqual(400);
  });

  test('without the EULA nothing is imported or started', async () => {
    app.folder('noeula', { port: app.firstPort + 3 });
    writeFileSync(file('noeula', 'eula.txt'), '#x\neula=false\n');
    await expect(app.importServer('noeula')).rejects.toThrow(/eula/i);
    await app.importServer('noeula', {}, { acceptEula: true });
    expect(read('noeula', 'eula.txt')).toContain('eula=true');
    writeFileSync(file('noeula', 'eula.txt'), 'eula=false\n');
    expect(await start('noeula')).toMatchObject({ status: 409, body: { error: { code: 'eula' } } });
    expect((await app.admin('POST', '/servers/noeula/eula', { accept: true })).status).toBe(200);
    expect(read('noeula', 'eula.txt')).toContain('eula=true');
  });
});

describe('running', () => {
  test('resource history belongs to one run and only the assigned server is visible', async () => {
    const user = await app.person('Observer', [{ serverId: 'plimbus', role: 'operator' }]);
    const resources = async () => (await user('GET', '/servers/plimbus/resources')).body;
    expect((await user('GET', '/servers/second/resources')).status).toBe(404);
    expect((await resources()).folderBytes).toBeGreaterThan(0);
    expect((await resources()).samples).toEqual([]);
    await start('plimbus');
    await app.state('plimbus', 'running');
    if (process.platform === 'linux') await waitFor(async () => (await resources()).samples.length > 0);
    await stop('plimbus');
    expect((await resources()).samples).toEqual([]);
  });

  test('start, console, players, restart and stop', async () => {
    expect((await start('plimbus')).status).toBe(200);
    await app.state('plimbus', 'running');
    expect(await start('plimbus')).toMatchObject({ status: 409, body: { error: { code: 'running' } } });
    await command('plimbus', 'args');
    await waitFor(async () => (await app.console('plimbus')).includes('ARGS'));
    expect(await app.console('plimbus')).toMatch(/> args|args/);
    await command('plimbus', 'join Alice');
    await waitFor(async () => (await get('plimbus')).players?.online === 1);
    expect((await app.admin('GET', '/servers/plimbus/players')).body).toMatchObject({ online: ['Alice'], onlineCount: 1 });
    const before = (await get('plimbus')).startedAt;
    expect((await app.admin('POST', '/servers/plimbus/restart', { force: false })).status).toBe(200);
    await waitFor(async () => {
      const server = await get('plimbus');
      return server.state === 'running' && server.startedAt > before;
    });
    await stop('plimbus');
    expect(await command('plimbus', 'list')).toMatchObject({ status: 409, body: { error: { code: 'not-running' } } });
  });

  test('servers keep running while the web is away', async () => {
    await start('plimbus');
    await app.state('plimbus', 'running');
    const before = await get('plimbus');
    await app.restartWeb();
    const after = await get('plimbus');
    expect(after).toMatchObject({ state: 'running', startedAt: before.startedAt });
    expect((await command('plimbus', 'list')).status).toBe(200);
    await stop('plimbus');
  });

  test('too little memory blocks the start and says what to do', async () => {
    await start('second');
    await app.state('second', 'running');
    app.memory.availableMb = 1024;
    const refused = await start('plimbus');
    expect(refused).toMatchObject({ status: 409, body: { error: { code: 'memory' } } });
    expect(refused.body.error.message).toContain('second');
    const operator = await app.person('Op', [{ serverId: 'plimbus', role: 'operator' }]);
    const asOperator = await operator('POST', '/servers/plimbus/start', { force: true });
    expect(asOperator.status).toBeGreaterThanOrEqual(400);
    expect(asOperator.body.error.message).not.toContain('second');
    expect((await start('plimbus', true)).status).toBe(200);
    app.memory.availableMb = 16_384;
    await app.state('plimbus', 'running');
    await stop('plimbus');
    await stop('second');
  });

  test('a port taken by another program is reported before the start', async () => {
    const blocker = net.createServer().listen(app.firstPort, '0.0.0.0');
    await new Promise((resolve) => blocker.once('listening', resolve));
    expect(await start('plimbus')).toMatchObject({ status: 409, body: { error: { code: 'port-in-use' } } });
    await new Promise((resolve) => blocker.close(resolve));
  });

  test('a server that ignores Stop can be ended only on purpose', async () => {
    await start('plimbus');
    await app.state('plimbus', 'running');
    expect((await app.admin('POST', '/servers/plimbus/kill')).body.error.code).toBe('not-stopping');
    await command('plimbus', 'hang');
    await app.admin('POST', '/servers/plimbus/stop');
    await app.state('plimbus', 'stopping');
    expect((await get('plimbus')).stoppingSince).toEqual(expect.any(Number));
    expect((await app.admin('POST', '/servers/plimbus/kill')).status).toBe(200);
    await app.state('plimbus', 'stopped');
  });
});

describe('settings', () => {
  test('changes on a stopped server are in the file at once', async () => {
    const changed = await app.admin('PATCH', '/servers/plimbus/settings', { name: 'Plimbus', properties: { motd: '§aHi: there', difficulty: 'hard' } });
    expect(changed.body).toMatchObject({ name: 'Plimbus', pendingRestart: [], properties: { motd: '§aHi: there', difficulty: 'hard' } });
    expect((await get('plimbus')).name).toBe('Plimbus');
    expect((await app.admin('PATCH', '/servers/plimbus/settings', { properties: { motd: 'x' } })).body.name).toBe('Plimbus');
    expect(read('plimbus', 'server.properties')).toContain('motd=x\n');

    const twoLines = await app.admin('PATCH', '/servers/plimbus/settings', { properties: { motd: 'One\nTwo' } });
    expect(twoLines.body.properties.motd).toBe('One\nTwo');
    expect(read('plimbus', 'server.properties')).toContain('motd=One\\nTwo\n');
  });

  test('changes on a running server wait for the next start', async () => {
    await start('plimbus');
    await app.state('plimbus', 'running');
    const changed = await app.admin('PATCH', '/servers/plimbus/settings', { properties: { 'max-players': '7' } });
    expect(changed.body.pendingRestart).toEqual(['max-players']);
    expect((await get('plimbus')).needsRestart).toBe(true);
    await app.admin('POST', '/servers/plimbus/restart', { force: false });
    await waitFor(async () => {
      const server = await get('plimbus');
      return server.state === 'running' && !server.needsRestart;
    });
    expect(read('plimbus', 'server.properties')).toContain('max-players=7\n');
    await waitFor(async () => (await get('plimbus')).players?.max === 7);
    await stop('plimbus');
  });

  test('memory and Java', async () => {
    const changed = await app.admin('PATCH', '/servers/plimbus/performance', { memoryMb: 2048, jvmArgs: '-Dtest=1' });
    expect(changed.body.performance).toMatchObject({ memoryMb: 2048, jvmArgs: '-Dtest=1', java: 25, recommendedJava: 25 });
    expect((await app.admin('PATCH', '/servers/plimbus/performance', { memoryMb: 999_999 })).status).toBe(400);
    expect((await app.admin('PATCH', '/servers/plimbus/performance', { jvmArgs: '-Xmx9G' })).status).toBe(400);
    await start('plimbus');
    await app.state('plimbus', 'running');
    await command('plimbus', 'args');
    const expected = 'ARGS ["-Xms512M","-Xmx2048M","-Dtest=1","-jar","server.jar","nogui"]';
    await waitFor(async () => (await app.console('plimbus')).includes(expected));
    await stop('plimbus');
  });

  test('players while the server is off', async () => {
    const act = (action: string, name: string) => app.admin('POST', '/servers/plimbus/players', { action, name });
    writeFileSync(file('plimbus', 'usercache.json'), JSON.stringify([{ name: 'Alice', uuid: '11111111-2222-3333-4444-555555555555', expiresOn: '' }]));
    expect((await act('whitelist-add', 'alice')).status).toBe(200);
    expect(JSON.parse(read('plimbus', 'whitelist.json'))).toEqual([{ uuid: '11111111-2222-3333-4444-555555555555', name: 'Alice' }]);
    expect((await app.admin('PUT', '/servers/plimbus/whitelist', { enabled: true })).status).toBe(200);
    expect(read('plimbus', 'server.properties')).toContain('white-list=true');
    expect((await app.admin('GET', '/servers/plimbus/players')).body).toMatchObject({ whitelistEnabled: true, whitelist: [{ name: 'Alice' }] });
    expect((await act('whitelist-remove', 'Alice')).status).toBe(200);
    expect(JSON.parse(read('plimbus', 'whitelist.json'))).toEqual([]);
    expect((await app.admin('POST', '/servers/plimbus/players', { action: 'kick', name: 'a; stop' })).status).toBe(400);
  });
});

describe('ports', () => {
  test('two servers cannot share a port and a blocked one is not offered', async () => {
    const setPort = (id: string, port: number) => app.admin('PUT', `/servers/${id}/port`, { port });
    expect((await setPort('second', app.firstPort)).status).toBe(409);
    expect((await setPort('second', app.firstPort + 50)).status).toBe(400);
    expect((await app.admin('PUT', `/ports/${app.firstPort + 5}`, { blocked: true })).status).toBe(200);
    expect((await setPort('second', app.firstPort + 5)).status).toBe(409);
    expect((await setPort('second', app.firstPort + 6)).status).toBe(200);
    expect(read('second', 'server.properties')).toContain(`server-port=${app.firstPort + 6}\n`);
    const added = await app.admin('POST', '/servers/second/ports', { purpose: 'voice', label: 'Voice' });
    expect(added.body).toMatchObject({ port: app.firstPort + 1, purpose: 'voice' });
    expect((await app.admin('DELETE', `/servers/second/ports/${app.firstPort + 6}`)).status).toBe(404);
    expect((await app.admin('DELETE', `/servers/second/ports/${app.firstPort + 1}`)).status).toBe(200);
  });

  test('the overview shows ports that are really open', async () => {
    writeFileSync(file('second', 'fake-server.json'), JSON.stringify({ extraPorts: [app.firstPort + 8] }));
    await start('second');
    await app.state('second', 'running');
    const overview = (await app.admin('GET', '/ports')).body;
    const row = (offset: number) => overview.ports.find((entry: { port: number }) => entry.port === app.firstPort + offset);
    expect(overview).toMatchObject({ min: app.firstPort, max: app.firstPort + 9 });
    expect(row(6)).toMatchObject({ serverId: 'second', purpose: 'game', unregistered: false });
    expect(row(6).protocols).toContain('tcp');
    expect(row(8)).toMatchObject({ serverId: 'second', unregistered: true });
    expect(row(5).status).toBe('blocked');
    expect(row(4).status).toBe('free');
    await stop('second');
  });
});

test('saved logs, also compressed', async () => {
  mkdirSync(file('plimbus', 'logs'), { recursive: true });
  writeFileSync(file('plimbus', 'logs/2026-12-01-1.log.gz'), gzipSync('old line\n'));
  writeFileSync(file('plimbus', 'logs/secret.txt'), 'x');
  const names = (await app.admin('GET', '/servers/plimbus/logs')).body.map((entry: { name: string }) => entry.name);
  expect(names).toContain('2026-12-01-1.log.gz');
  expect(names).not.toContain('secret.txt');
  expect((await app.admin('GET', '/servers/plimbus/logs/2026-12-01-1.log.gz')).body.content).toContain('old line');
  expect((await app.admin('GET', '/servers/plimbus/logs/secret.txt')).status).toBeGreaterThanOrEqual(400);
  expect((await app.admin('GET', `/servers/plimbus/logs/${encodeURIComponent('../eula.txt')}`)).status).toBeGreaterThanOrEqual(400);
});

describe('live updates', () => {
  let address = '';
  beforeAll(async () => {
    address = (await app.app.fastify.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws');
  });

  const connect = async (token: string | null, origin = address.replace('ws', 'http')) => {
    const messages: ServerMessage[] = [];
    const socket = new WebSocket(`${address}/api/v1/ws`, { origin, headers: token ? { cookie: `uh_session=${token}` } : {} });
    socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
    const closed = new Promise<number>((resolve) => socket.on('close', resolve));
    const opened = await new Promise<number>((resolve, reject) => {
      socket.on('open', () => resolve(101));
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.on('error', reject);
    });
    const text = () => messages.flatMap((message) => ('lines' in message ? message.lines.map((line) => line.text) : [])).join('\n');
    return { opened, messages, closed, text, socket, send: (message: unknown) => socket.send(JSON.stringify(message)) };
  };

  test('needs a session and the right origin', async () => {
    const person = await app.person('Wanda', []);
    expect((await connect(null)).opened).toBe(401);
    expect((await connect(person.token, 'https://evil.test')).opened).toBe(403);
  });

  test('shows only allowed servers, checks every message and stops after losing access', async () => {
    const person = await app.person('Walter', [{ serverId: 'plimbus', role: 'operator' }]);
    const live = await connect(person.token);
    await waitFor(() => live.messages.some((message) => message.type === 'servers'));
    const first = live.messages.find((message) => message.type === 'servers')!;
    expect(first.servers.map((server) => server.id)).toEqual(['plimbus']);

    live.send({ type: 'watch-console', serverId: 'second' });
    live.send({ type: 'watch-console', serverId: 'nothing' });
    live.socket.send('not json');
    await waitFor(() => live.messages.filter((message) => message.type === 'error').length === 3);
    const errors = live.messages.filter((message) => message.type === 'error');
    expect(errors[0]).toEqual(errors[1]);
    expect(live.messages.some((message) => message.type === 'console-start')).toBe(false);

    await start('plimbus');
    await start('second');
    await app.state('plimbus', 'running');
    await app.state('second', 'running');
    live.send({ type: 'watch-console', serverId: 'plimbus' });
    await waitFor(() => live.text().includes('Done'));
    await command('plimbus', 'chat visible');
    await command('second', 'chat hidden');
    await waitFor(() => live.text().includes('visible'));

    await app.admin('PATCH', `/users/${person.id}`, { grants: [] });
    await command('plimbus', 'chat after');
    await waitFor(async () => (await app.console('plimbus')).includes('after'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(live.text()).not.toContain('after');
    expect(live.text()).not.toContain('hidden');
    expect(JSON.stringify(live.messages)).not.toContain('"second"');

    await app.admin('DELETE', `/users/${person.id}`);
    live.send({ type: 'unwatch-console' });
    expect(await live.closed).toBe(4401);
    await stop('plimbus');
    await stop('second');
  });

  test('survives a supervisor that goes away again right after coming back', async () => {
    const person = await app.person('Wendy', [{ serverId: 'plimbus', role: 'operator' }]);
    const live = await connect(person.token);
    live.send({ type: 'watch-console', serverId: 'plimbus' });
    await waitFor(() => live.messages.some((message) => message.type === 'console-start'));

    const { supervisor } = app.app.services;
    const lost = vi.spyOn(supervisor, 'consoleLines').mockRejectedValue(new Error('The connection was lost.'));
    supervisor.emit('connected', { protocol: 1, pid: 1, release: null, servers: [] });
    expect(await live.closed).toBe(1012);
    lost.mockRestore();

    const again = await connect(person.token);
    again.send({ type: 'watch-console', serverId: 'plimbus' });
    await waitFor(() => again.messages.some((message) => message.type === 'console-start'));
    again.socket.close();
  });
});
