import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Schedule } from '../../src/shared/api.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { waitFor } from '../helpers.ts';

let test: TestApp;
const MINUTE = 60_000;
const daily = (action: string, time: string, more: object = {}) => ({ action, command: '', repeat: { kind: 'daily', time }, warnMinutes: [5, 1], enabled: true, ...more });

async function add(body: object): Promise<Schedule> {
  const answer = await test.admin<Schedule>('POST', '/servers/alpha/schedules', body);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}
const get = async (id: number) => (await test.admin<Schedule[]>('GET', '/servers/alpha/schedules')).body.find((schedule) => schedule.id === id)!;
const remove = (id: number) => test.admin('DELETE', `/servers/alpha/schedules/${id}`);
/** Moves the clock and lets the scheduler look at it, as its timer would. */
function travel(to: number) {
  test.clockOffset = to - Date.now();
  test.app.services.scheduler.tick();
}
const finished = async (id: number) => {
  await waitFor(async () => (await get(id)).lastResult !== null, 'the schedule to finish', 20_000);
  return get(id);
};
const warnings = async () => (await test.console('alpha')).match(/Received: tellraw @a .*?restarts in \d+ minutes?\./g)?.map((line) => line.replace(/.*"text":"/, '')) ?? [];

beforeAll(async () => {
  test = await startTestApp();
  await test.importServer('alpha');
});
afterAll(() => test.close());

describe('schedules', () => {
  it('adds a daily backup at 4:00 to every imported server', async () => {
    const { body } = await test.admin<Schedule[]>('GET', '/servers/alpha/schedules');
    expect(body).toMatchObject([{ action: 'backup', repeat: { kind: 'daily', time: '04:00' }, enabled: true, lastRunAt: null }]);
    expect(new Date(body[0]!.nextRunAt!).toLocaleTimeString('en-GB', { timeZone: 'Europe/Prague' })).toBe('04:00:00');
    await remove(body[0]!.id);
  });

  it('refuses nonsense', async () => {
    for (const body of [
      daily('restart', '24:00'),
      daily('explode', '04:00'),
      daily('command', '04:00'),
      daily('command', '04:00', { command: 'say a\nstop' }),
      { ...daily('restart', '04:00'), repeat: { kind: 'weekly', time: '04:00', days: [] } },
      { ...daily('restart', '04:00'), repeat: { kind: 'hours', every: 0 } },
    ]) {
      expect((await test.admin('POST', '/servers/alpha/schedules', body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it('skips a restart of a server that is off', async () => {
    const { id, nextRunAt } = await add(daily('restart', '00:05'));
    travel(nextRunAt! + 10);
    expect(await finished(id)).toMatchObject({ lastOk: true, lastResult: 'Skipped: the server was off.', nextRunAt: expect.any(Number) });
    expect((await get(id)).nextRunAt).toBeGreaterThan(nextRunAt!);
    await remove(id);
  });

  it('starts a server, warns the players and restarts it at 0:05', async () => {
    const start = await add(daily('start', '20:00'));
    travel(start.nextRunAt! + 10);
    expect(await finished(start.id)).toMatchObject({ lastOk: true, lastResult: 'Started.' });
    await remove(start.id);

    const { id, nextRunAt } = await add(daily('restart', '00:05'));
    const at = nextRunAt!;
    expect(new Date(at).toLocaleTimeString('en-GB', { timeZone: 'Europe/Prague' })).toBe('00:05:00');

    await test.admin('POST', '/servers/alpha/command', { command: 'join Alice' });
    await waitFor(() => test.app.services.servers.onlineCount('alpha') === 1, 'Alice to join');
    travel(at - 5 * MINUTE - 100);
    expect(await warnings()).toEqual([]);
    travel(at - 5 * MINUTE + 10);
    travel(at - 5 * MINUTE + 1000);
    await waitFor(async () => (await warnings()).length === 1, 'the first warning');
    travel(at - 1 * MINUTE + 10);
    await waitFor(async () => (await warnings()).length === 2, 'the second warning');
    expect(await warnings()).toEqual(['The server restarts in 5 minutes.', 'The server restarts in 1 minute.']);

    const before = test.app.services.servers.process('alpha')!.startedAt;
    travel(at + 10);
    travel(at + 20);
    expect(await finished(id)).toMatchObject({ lastOk: true, lastResult: 'Restarted.' });
    expect(test.app.services.servers.process('alpha')).toMatchObject({ state: 'running' });
    expect(test.app.services.servers.process('alpha')!.startedAt).not.toBe(before);
    await remove(id);
  });

  it('does not warn an empty server', async () => {
    await waitFor(() => test.app.services.servers.onlineCount('alpha') === 0, 'the server to be empty');
    const before = (await warnings()).length;
    const { id, nextRunAt } = await add(daily('restart', '03:00'));
    travel(nextRunAt! - 5 * MINUTE + 10);
    await test.admin('POST', '/servers/alpha/command', { command: 'say after the warning' });
    await waitFor(async () => (await test.console('alpha')).includes('after the warning'), 'the command to arrive');
    expect((await warnings()).length).toBe(before);
    await remove(id);
  });

  it('does not run what was missed while the application was off', async () => {
    const { id, nextRunAt } = await add(daily('stop', '05:00'));
    travel(nextRunAt! + 6 * MINUTE);
    expect(await finished(id)).toMatchObject({ lastOk: true, lastResult: 'Skipped: the application was not running.' });
    expect(test.app.services.servers.isUp('alpha')).toBe(true);
    await remove(id);
  });

  it('runs a command, then stops the server, and writes both to the history', async () => {
    const command = await add({ ...daily('command', '06:00', { command: 'say good morning' }), repeat: { kind: 'hours', every: 2 } });
    travel(command.nextRunAt! + 10);
    expect(await finished(command.id)).toMatchObject({ lastOk: true, lastResult: 'Sent.' });
    expect((await get(command.id)).nextRunAt).toBe(command.nextRunAt! + 2 * 60 * MINUTE);
    await waitFor(async () => (await test.console('alpha')).includes('good morning'), 'the command');
    await remove(command.id);

    const stop = await add(daily('stop', '23:00'));
    travel(stop.nextRunAt! + 10);
    expect(await finished(stop.id)).toMatchObject({ lastOk: true, lastResult: 'Stopped.' });
    await remove(stop.id);
    const actions = test.app.services.db.prepare("SELECT action FROM audit WHERE action LIKE 'schedule.%' AND user_name = 'Schedule'").all() as { action: string }[];
    expect(actions.map((row) => row.action)).toEqual(expect.arrayContaining(['schedule.command', 'schedule.stop', 'schedule.restart', 'schedule.start']));
  });

  it('waits when it is turned off and keeps its rhythm when only the warnings change', async () => {
    const body = { ...daily('restart', '00:00'), repeat: { kind: 'hours', every: 6 } };
    const { id, nextRunAt } = await add(body);
    test.clockOffset += 30 * MINUTE;
    const put = async (change: object) => (await test.admin<Schedule>('PUT', `/servers/alpha/schedules/${id}`, { ...body, ...change })).body;
    expect((await put({ warnMinutes: [10] })).nextRunAt).toBe(nextRunAt);
    expect((await put({ enabled: false })).nextRunAt).toBeNull();
    travel(nextRunAt! + 10);
    expect((await get(id)).lastResult).toBeNull();
    expect((await put({ enabled: true })).nextRunAt).toBeGreaterThan(nextRunAt!);
  });
});
