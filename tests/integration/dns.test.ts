import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { DnsStatus, ServerDns } from '../../src/shared/api.ts';
import { startTestApp, type TestApp } from '../app.ts';
import { FakeCloudflare, TOKEN, ZONE_ID } from '../cloudflare.ts';
import { serverFiles } from '../server-files.ts';

let app: TestApp;
const cloudflare = new FakeCloudflare();
const { run } = serverFiles(() => app);
const sync = () => app.app.services.dns.sync(true);
const options = { privateIp: null, tailscaleIp: null, defaultAddress: 'public', automatic: true };
const address = (id: string) => app.app.services.store.get(id).playerAddress;

beforeAll(async () => {
  app = await startTestApp();
  await app.useRestic();
  vi.stubGlobal('fetch', cloudflare.fetch);
  await app.importServer('old');
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
});

test('only an admin connects Cloudflare, and nobody gets the token back', async () => {
  const manager = await app.person('Manager', [{ serverId: 'old', role: 'manager' }]);
  for (const [method, path] of [['GET', '/dns'], ['POST', '/dns/zones'], ['GET', '/servers/old/dns'], ['PUT', '/servers/old/dns']] as const) {
    expect((await manager(method, path, {})).status).toBe(403);
  }
  expect((await app.admin('POST', '/dns/zones', { token: 'wrong-token-wrong-token' })).body).toMatchObject({ error: { code: 'cloudflare-token' } });
  expect((await app.admin('POST', '/dns/zones', { token: TOKEN })).body).toEqual([{ id: ZONE_ID, name: 'example.com' }]);

  const connected = await app.admin<DnsStatus>('POST', '/dns/connect', { token: TOKEN, zoneId: ZONE_ID });
  expect(connected.body).toMatchObject({ zone: 'example.com', publicIp: '203.0.113.7' });
  const everything = [connected.body, (await app.admin('GET', '/dns')).body, (await app.admin('GET', '/history')).body, app.logs];
  expect(JSON.stringify(everything)).not.toContain(TOKEN);
});

test('a new server gets its address, an older one only when asked', async () => {
  await app.importServer('smp-1.21');
  await sync();
  const port = app.app.services.store.gamePort('smp-1.21');
  expect(cloudflare.list()).toEqual(['A smp-1-21.example.com 203.0.113.7', `SRV _minecraft._tcp.smp-1-21.example.com ${port} smp-1-21.example.com`]);
  expect(cloudflare.records[0]!.proxied).toBe(false);
  expect(address('smp-1.21')).toBe('smp-1-21.example.com');
  expect(address('old')).toBe('');
});

test('records follow the public address, the port and the chosen kind of address', async () => {
  cloudflare.publicIp = '203.0.113.99';
  const { firstPort } = app;
  expect((await app.admin('PUT', '/servers/smp-1.21/port', { port: firstPort + 9 })).status).toBe(200);
  await sync();
  expect(cloudflare.list()).toEqual(['A smp-1-21.example.com 203.0.113.99', `SRV _minecraft._tcp.smp-1-21.example.com ${firstPort + 9} smp-1-21.example.com`]);

  const wanted = { enabled: true, subdomain: 'smp', address: 'tailscale' };
  expect((await app.admin('PUT', '/servers/smp-1.21/dns', wanted)).body).toMatchObject({ error: { code: 'tailscale-ip' } });
  expect((await app.admin('PUT', '/dns', { ...options, tailscaleIp: '192.168.1.5' })).status).toBe(400);
  expect((await app.admin('PUT', '/dns', { ...options, privateIp: '192.168.1.5', tailscaleIp: '100.101.102.103' })).status).toBe(200);
  expect((await app.admin<ServerDns>('PUT', '/servers/smp-1.21/dns', wanted)).body).toMatchObject({ state: 'ready', ip: '100.101.102.103' });
  expect(cloudflare.list()).toEqual(['A smp.example.com 100.101.102.103', `SRV _minecraft._tcp.smp.example.com ${firstPort + 9} smp.example.com`]);
  expect(address('smp-1.21')).toBe('smp.example.com');
});

test('a record of somebody else is never changed', async () => {
  const foreign = { ...cloudflare.add({ type: 'A', name: 'web.example.com', content: '198.51.100.1' }) };
  const answer = await app.admin<ServerDns>('PUT', '/servers/old/dns', { enabled: true, subdomain: 'web', address: 'public' });
  expect(answer.body).toMatchObject({ state: 'failed', problem: expect.stringContaining('already has a record') });
  expect((await app.admin('PUT', '/servers/old/dns', { enabled: false, subdomain: 'web', address: 'public' })).body).toMatchObject({ state: 'off' });
  await sync();
  expect(cloudflare.records.find((record) => record.id === foreign.id)).toEqual(foreign);
});

test('a server can be deleted while Cloudflare is down, its records go later', async () => {
  cloudflare.isDown = true;
  expect(await run('DELETE', '/servers/smp-1.21', { confirmName: app.app.services.store.get('smp-1.21').name })).toMatchObject({ error: null });
  await sync();
  expect((await app.admin<DnsStatus>('GET', '/dns')).body.problem).toContain('could not be reached');
  expect(cloudflare.list()).toHaveLength(3);
  cloudflare.isDown = false;
  await sync();
  expect(cloudflare.list()).toEqual(['A web.example.com 198.51.100.1']);
});

test('records kept while disconnecting are used again after connecting', async () => {
  await app.admin('PUT', '/servers/old/dns', { enabled: true, subdomain: 'old', address: 'private' });
  const before = cloudflare.records.map((record) => record.id);
  await app.admin('POST', '/dns/disconnect', { removeRecords: false });
  await app.admin('POST', '/dns/connect', { token: TOKEN, zoneId: ZONE_ID });
  expect((await app.admin('PUT', '/servers/old/dns', { enabled: true, subdomain: 'old', address: 'public' })).body).toMatchObject({ state: 'ready' });
  expect(cloudflare.records.map((record) => record.id)).toEqual(before);

  await app.admin('POST', '/dns/disconnect', { removeRecords: true });
  expect(cloudflare.list()).toEqual(['A web.example.com 198.51.100.1']);
  expect(address('old')).toBe('');
});
