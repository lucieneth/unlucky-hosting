import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { SupervisorClient } from '../../src/server/supervisor-client.ts';
import { loadConfig } from '../../src/supervisor/config.ts';
import { Supervisor } from '../../src/supervisor/supervisor.ts';
import { fakeSpec, freePort, tempDir, waitFor, writeFakeServer } from '../helpers.ts';

let temp: ReturnType<typeof tempDir>;
let supervisor: Supervisor;
let client: SupervisorClient;
let logs: string[];

async function startSupervisor(): Promise<void> {
  const config = loadConfig({ UH_DEV: '1', DATA_DIR: path.join(temp.dir, 'data') });
  supervisor = new Supervisor({
    config,
    release: null,
    restartWeb: () => logs.push('restartWeb'),
    log: (message) => logs.push(message),
    options: { restartDelayMs: 30 },
  });
  await supervisor.listen();
  client = new SupervisorClient(config.socketPath);
  await client.connect();
}

async function stopSupervisor(): Promise<void> {
  client.close();
  await supervisor.shutdown(3000);
  await supervisor.close();
}

async function addServer(id: string, behaviour: Record<string, unknown> = {}) {
  const dir = path.join(temp.dir, id);
  writeFakeServer(dir, { port: await freePort(), behaviour });
  return fakeSpec(dir);
}

const state = (id: string, wanted: string) => waitFor(() => client.status(id)?.state === wanted, `${id} to be ${wanted}`);
const text = async (id: string) => (await client.consoleLines(id)).map((line) => line.text).join('\n');

beforeEach(async () => {
  temp = tempDir();
  logs = [];
  await startSupervisor();
});

afterEach(async () => {
  await stopSupervisor();
  temp.remove();
});

describe('server life cycle', () => {
  test('is running only after the Done line and stops with the stop command', async () => {
    const spec = await addServer('smp', { startupMs: 300 });
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'starting');
    expect(client.status('smp')?.readyAt).toBeNull();
    await state('smp', 'running');
    expect(await text('smp')).toContain('Done (');

    await client.call('stop', { id: 'smp' });
    await state('smp', 'stopped');
    expect(await text('smp')).toContain('Saving worlds');
    expect(client.status('smp')?.lastExit?.code).toBe(0);
  });

  test('restarts with one call', async () => {
    const spec = await addServer('smp');
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'running');
    const firstPid = client.status('smp')?.pid;
    await client.call('stop', { id: 'smp', thenStart: spec });
    await waitFor(() => client.status('smp')?.state === 'running' && client.status('smp')?.pid !== firstPid, 'a new process');
  });

  test('comes back after a crash, three times at most', async () => {
    const spec = await addServer('smp');
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'running');
    await client.call('write', { id: 'smp', line: 'crash' });
    await waitFor(async () => (await text('smp')).includes('Starting it again (1 of 3)'), 'the first restart');
    await state('smp', 'running');

    const broken = await addServer('broken', { crashOnStart: true });
    await client.call('start', { id: 'broken', spec: broken });
    await state('broken', 'crashed');
    expect((await text('broken')).match(/Failed to start/g)).toHaveLength(4);
    expect(client.status('broken')?.note).toContain('kept crashing');
  });

  test('treats stop typed in the console as intended, not as a crash', async () => {
    const spec = await addServer('smp');
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'running');
    await client.call('write', { id: 'smp', line: 'stop' });
    await state('smp', 'stopped');
    expect(await text('smp')).not.toContain('unexpectedly');
  });

  test('never kills a hanging server on its own, only when asked', async () => {
    const spec = await addServer('smp', { ignoreStop: true });
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'running');
    await client.call('stop', { id: 'smp' });
    await state('smp', 'stopping');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(client.status('smp')?.state).toBe('stopping');
    expect(client.status('smp')?.stoppingSince).toBeTypeOf('number');
    await client.call('kill', { id: 'smp' });
    await state('smp', 'stopped');
  });

  test('explains a missing Java instead of crashing', async () => {
    const spec = await addServer('smp');
    await client.call('start', { id: 'smp', spec: { ...spec, command: path.join(temp.dir, 'no-java') } });
    await state('smp', 'crashed');
    expect(client.status('smp')?.note).toContain('Check the Java version');
  });

  test('shows Paused and ignores players who fake the line in chat', async () => {
    const spec = await addServer('smp', { pauseAfterMs: 50 });
    await client.call('start', { id: 'smp', spec });
    await waitFor(() => client.status('smp')?.paused, 'the server to pause');
    await client.call('write', { id: 'smp', line: 'join Steve' });
    await waitFor(() => client.status('smp')?.paused === false, 'the server to resume');
    await client.call('write', { id: 'smp', line: 'chat <Steve> Server empty for 60 seconds, pausing' });
    await waitFor(async () => (await text('smp')).includes('<Steve> Server empty'), 'the chat line');
    expect(client.status('smp')?.paused).toBe(false);
  });
});

test('servers get a clean environment', async () => {
  process.env.UH_TEST_SECRET = 'secret';
  try {
    const spec = await addServer('smp');
    await client.call('start', { id: 'smp', spec });
    await state('smp', 'running');
    await client.call('write', { id: 'smp', line: 'env' });
    const line = await waitFor(async () => /ENV (.*)/.exec(await text('smp'))?.[1], 'the environment');
    expect(line).not.toContain('UH_TEST_SECRET');
    expect(line).not.toContain('GIT_SSH_COMMAND');
    if (process.platform !== 'win32') expect(line).toBe('HOME,LANG,PATH,TZ');
  } finally {
    delete process.env.UH_TEST_SECRET;
  }
});

test('arguments reach a server as they are, no shell reads them', async () => {
  const spec = await addServer('smp');
  const strange = ['a b', '$HOME', '%PATH%', '`echo x`', '$(echo x)', '"quoted"', '; echo x', '&& echo x', '| more', '> made-by-a-shell.txt', '*'];
  await client.call('start', { id: 'smp', spec: { ...spec, args: [...spec.args, ...strange] } });
  await state('smp', 'running');
  await client.call('write', { id: 'smp', line: 'args' });
  const line = await waitFor(async () => /ARGS (.*)/.exec(await text('smp'))?.[1], 'the arguments');
  expect((JSON.parse(line) as string[]).slice(-strange.length)).toEqual(strange);
  expect(existsSync(path.join(temp.dir, 'smp', 'made-by-a-shell.txt'))).toBe(false);
});

test('no part of the application starts a program through a shell', () => {
  const root = path.resolve(import.meta.dirname, '../../src');
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file));
  const users = files.map((file) => ({ file, source: readFileSync(path.join(root, file), 'utf8') })).filter(({ source }) => source.includes('child_process'));
  expect(users.length).toBeGreaterThan(3);
  for (const { file, source } of users) {
    const imported = /import \{([^}]*)\} from 'node:child_process'/.exec(source)?.[1] ?? 'something else';
    const names = imported.split(',').map((name) => name.trim().replace(/^type /, ''));
    expect(names.filter((name) => !['spawn', 'execFile', 'fork', 'ChildProcess'].includes(name)), file).toEqual([]);
    expect(source, file).not.toMatch(/shell:(?!\s*false)/);
  }
});

test('the console keeps the last 2,000 lines and refuses more than one line per message', async () => {
  const spec = await addServer('smp');
  await client.call('start', { id: 'smp', spec });
  await state('smp', 'running');
  await client.call('write', { id: 'smp', line: 'spam 2500' });
  await waitFor(async () => (await text('smp')).includes('line 2499'), 'the last line');
  expect(await client.consoleLines('smp')).toHaveLength(2000);
  await expect(client.call('write', { id: 'smp', line: 'say hi\nstop' })).rejects.toThrow('one line');
});

test('a container restart saves the servers and brings back only those that were running', async () => {
  const first = await addServer('first', { startupMs: 200 });
  const second = await addServer('second');
  const third = await addServer('third');
  for (const [id, spec] of Object.entries({ first, second, third })) await client.call('start', { id, spec });
  await Promise.all(['first', 'second', 'third'].map((id) => state(id, 'running')));
  await client.call('stop', { id: 'third' });
  await state('third', 'stopped');

  await stopSupervisor();
  await startSupervisor();
  expect(client.status('first')?.state).toBe('stopped');

  const order: string[] = [];
  client.on('state', (status) => {
    if (status.state === 'starting' || status.state === 'running') order.push(`${status.id} ${status.state}`);
  });
  await supervisor.startPrevious();
  await state('second', 'running');
  expect([...new Set(order)]).toEqual(['first starting', 'first running', 'second starting', 'second running']);
  expect(client.status('third')?.state).toBe('stopped');
});

test('the shutdown limit ends servers that hang', async () => {
  const spec = await addServer('smp', { ignoreStop: true });
  await client.call('start', { id: 'smp', spec });
  await state('smp', 'running');
  await supervisor.shutdown(200);
  expect(logs.some((line) => line.includes('smp did not stop in time'))).toBe(true);
});

test('refuses a second copy on the same data folder', async () => {
  const config = loadConfig({ UH_DEV: '1', DATA_DIR: path.join(temp.dir, 'data') });
  const second = new Supervisor({ config, release: null, restartWeb: () => undefined, log: () => undefined });
  await expect(second.listen()).rejects.toThrow('already uses this data folder');
});
