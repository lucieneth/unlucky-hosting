import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { PASSWORD, startTestApp, tokenOf, type Caller, type TestApp } from '../app.ts';
import { waitFor } from '../helpers.ts';
import { makeZip } from '../zip.ts';

let app: TestApp;
let operator: Caller & { id: number; token: string };
let manager: Caller & { id: number; token: string };

beforeAll(async () => {
  process.env['UH_TEST_SECRET'] = 'value';
  app = await startTestApp();
  await app.importServer('smp', {}, { port: app.firstPort });
  await app.importServer('other', { port: app.firstPort + 1 });
  operator = await app.person('Olga', [{ serverId: 'smp', role: 'operator' }]);
  manager = await app.person('Marek', [{ serverId: 'smp', role: 'manager' }]);
});
afterAll(() => app.close());

describe('passwords and sessions', () => {
  test('only hashes are stored', () => {
    const { db } = app.app.services;
    const rows = db.prepare('SELECT * FROM users').all();
    const sessions = db.prepare('SELECT * FROM sessions').all();
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
    expect(JSON.stringify(sessions)).not.toContain(operator.token);
    const hashes = new Set(JSON.stringify(rows).match(/scrypt[^"]+/g));
    expect(hashes.size).toBe(rows.length);
  });

  test('the cookie is HttpOnly and SameSite=Lax, and Secure on HTTPS', async () => {
    const plain = await app.guest('POST', '/login', { name: 'Olga', password: PASSWORD });
    expect(plain.headers['set-cookie']).toMatch(/HttpOnly/);
    expect(plain.headers['set-cookie']).toMatch(/SameSite=Lax/);
    expect(plain.headers['set-cookie']).not.toMatch(/Secure/);
    const secure = await app.guest('POST', '/login', { name: 'Olga', password: PASSWORD }, { headers: { origin: 'https://hosting.test' } });
    expect(secure.headers['set-cookie']).toMatch(/Secure/);
  });

  test('a made-up or signed-out session is refused', async () => {
    const login = await app.guest('POST', '/login', { name: 'Olga', password: PASSWORD });
    const headers = { cookie: `uh_session=${tokenOf(login)}` };
    expect((await app.guest('GET', '/me', undefined, { headers })).status).toBe(200);
    expect((await app.guest('POST', '/logout', undefined, { headers })).status).toBe(200);
    expect((await app.guest('GET', '/me', undefined, { headers })).status).toBe(401);
    expect((await app.guest('GET', '/me', undefined, { headers: { cookie: 'uh_session=nonsense' } })).status).toBe(401);
  });

  test('writes from another site are refused', async () => {
    for (const origin of ['https://evil.test', 'null', 'http://hosting.test.evil.test', 'http://hosting.test:8080']) {
      const answer = await app.admin('POST', '/servers/smp/start', { force: false }, { headers: { origin } });
      expect(answer.status, origin).toBe(403);
      expect(answer.body.error.code).toBe('bad-origin');
    }
  });

  test('too many attempts are stopped for an account and for an address', async () => {
    const attempt = (name: string, remoteAddress: string, password = 'wrong password') =>
      app.guest('POST', '/login', { name, password }, { remoteAddress });
    for (let i = 0; i < 5; i++) expect((await attempt('Marek', `10.0.0.${i}`)).status).toBe(401);
    expect((await attempt('Marek', '10.0.0.99', PASSWORD)).status).toBe(429);
    for (let i = 0; i < 20; i++) expect((await attempt(`nobody${i}`, '10.9.9.9')).status).toBe(401);
    expect((await attempt('Olga', '10.9.9.9', PASSWORD)).status).toBe(429);
    expect((await attempt('Olga', '10.9.9.10', PASSWORD)).status).toBe(200);
  });

  test('an invite works once, and the setup code cannot create a second owner', async () => {
    const invite = await app.admin('POST', '/users', { name: 'Once', isAdmin: false, grants: [] });
    const accept = () => app.guest('POST', '/invites/accept', { token: invite.body.token, password: PASSWORD });
    expect((await accept()).status).toBe(200);
    expect((await accept()).status).toBeGreaterThanOrEqual(400);
    const code = app.app.services.accounts.createSetupCode();
    expect((await app.guest('POST', '/setup', { code, name: 'Thief', password: PASSWORD })).status).toBeGreaterThanOrEqual(400);
  });
});

describe('roles', () => {
  test('every route refuses people without the right role', async () => {
    const rank = { public: 0, user: 1, operator: 2, manager: 3, 'server-admin': 4, admin: 4 };
    const people = [
      { name: 'guest', call: app.guest, rank: 0 },
      { name: 'operator', call: operator, rank: 2 },
      { name: 'manager', call: manager, rank: 3 },
    ];
    let checked = 0;
    for (const route of app.app.api.routes) {
      const url = route.path.replace(/:id/, 'smp').replace(/:\w+/g, '1');
      for (const person of people) {
        if (person.rank >= rank[route.access]) continue;
        const answer = await person.call(route.method, url, route.method === 'GET' ? undefined : {});
        expect(answer.status, `${person.name}: ${route.method} ${route.path}`).toBe(person.rank === 0 ? 401 : 403);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  test('a server without access looks like one that does not exist', async () => {
    for (const route of app.app.api.routes.filter((entry) => entry.path.includes('/:id'))) {
      const call = (id: string) =>
        manager(route.method, route.path.replace(/:id/, id).replace(/:\w+/g, '1'), route.method === 'GET' ? undefined : {});
      const [hidden, missing] = [await call('other'), await call('missing')];
      expect(hidden.status, route.path).toBe(404);
      expect(hidden.body).toEqual(missing.body);
    }
    expect((await operator('GET', '/servers')).body.map((server: { id: string }) => server.id)).toEqual(['smp']);
  });

  test('losing access takes effect at once', async () => {
    const guestOperator = await app.person('Temp', [{ serverId: 'other', role: 'operator' }]);
    expect((await guestOperator('GET', '/servers/other')).status).toBe(200);
    await app.admin('PATCH', `/users/${guestOperator.id}`, { grants: [] });
    expect((await guestOperator('GET', '/servers/other')).status).toBe(404);
    await app.admin('DELETE', `/users/${guestOperator.id}`);
    expect((await guestOperator('GET', '/me')).status).toBe(401);
  });

  test('a manager cannot change the port through the general settings', async () => {
    const answer = await manager('PATCH', '/servers/smp/settings', { properties: { 'server-port': String(app.firstPort + 5) } });
    expect(answer.status).toBe(400);
  });
});

describe('files', () => {
  const outside = ['../other/server.properties', '..', '../../data/db.sqlite', 'world/../../other/eula.txt', '/etc/passwd', 'C:\\Windows\\win.ini', '..\\other\\eula.txt', 'a\0b'];

  test('paths outside the folder are refused everywhere', async () => {
    for (const file of outside) {
      const query = `path=${encodeURIComponent(file)}`;
      const answers = [
        await manager('GET', `/servers/smp/files?${query}`),
        await manager('GET', `/servers/smp/files/text?${query}`),
        await manager('GET', `/servers/smp/files/download?${query}`),
        await manager('DELETE', `/servers/smp/files?${query}`),
        await manager('PUT', '/servers/smp/files/text', { path: file, content: 'x', version: null }),
        await manager('POST', `/servers/smp/files/upload?${query}&name=x.txt&overwrite=false`, Buffer.from('x')),
        await manager('GET', `/servers/smp/files/download-zip?${query}`),
        await manager('POST', '/servers/smp/files/new', { path: file, name: 'x.txt', kind: 'file' }),
        await manager('POST', '/servers/smp/files/rename', { path: file, name: 'x.txt' }),
        await manager('POST', '/servers/smp/files/move', { paths: [file], to: '' }),
        await manager('POST', '/servers/smp/files/move', { paths: ['server.properties'], to: file }),
        await manager('POST', '/servers/smp/files/copy', { paths: [file], to: '' }),
        await manager('POST', '/servers/smp/files/zip', { paths: [file], folder: '', name: 'x.zip' }),
        await manager('POST', '/servers/smp/files/zip', { paths: ['server.properties'], folder: file, name: 'x.zip' }),
        await manager('POST', '/servers/smp/files/unpack', { path: `${file}/x.zip`, folder: null }),
      ];
      for (const answer of answers) expect([400, 404], `${file}: ${JSON.stringify(answer.body)}`).toContain(answer.status);
    }
    for (const name of ['../x', '..', 'a/b', 'a\\b']) {
      const answer = await manager('POST', `/servers/smp/files/upload?path=&name=${encodeURIComponent(name)}&overwrite=true`, Buffer.from('x'));
      expect(answer.status, name).toBe(400);
      expect((await manager('POST', '/servers/smp/files/new', { path: '', name, kind: 'folder' })).status, name).toBe(400);
      expect((await manager('POST', '/servers/smp/files/rename', { path: 'server.properties', name })).status, name).toBe(400);
      if (name !== '..') expect((await manager('POST', '/servers/smp/files/zip', { paths: ['server.properties'], name })).status, name).toBe(400);
    }
    expect(readFileSync(path.join(app.config.serversDir, 'other', 'eula.txt'), 'utf8')).toBe('eula=true');
  });

  test('links that lead outside are not followed, and deleting one keeps its target', async () => {
    const secret = path.join(app.config.serversDir, 'other', 'secret');
    mkdirSync(secret);
    writeFileSync(path.join(secret, 'file.txt'), 'secret');
    symlinkSync(secret, path.join(app.config.serversDir, 'smp', 'link'), 'junction');
    for (const file of ['link', 'link/file.txt']) {
      expect((await manager('GET', `/servers/smp/files?path=${file}`)).status).toBe(400);
      expect((await manager('GET', `/servers/smp/files/text?path=${file}`)).status).toBe(400);
      expect((await manager('GET', `/servers/smp/files/download?path=${file}`)).status).toBe(400);
    }
    expect((await manager('PUT', '/servers/smp/files/text', { path: 'link/new.txt', content: 'x', version: null })).status).toBe(400);
    expect((await manager('DELETE', '/servers/smp/files?path=link/file.txt')).status).toBe(400);
    expect((await manager('DELETE', '/servers/smp/files?path=link')).status).toBe(200);
    expect(readFileSync(path.join(secret, 'file.txt'), 'utf8')).toBe('secret');
  });

  test('text files open, save, and notice changes on the disk', async () => {
    const file = path.join(app.config.serversDir, 'smp', 'config.yml');
    writeFileSync(file, 'a: 1\r\nb: č\r\n');
    const opened = await manager('GET', '/servers/smp/files/text?path=config.yml');
    expect(opened.body.content).toBe('a: 1\r\nb: č\r\n');
    const saved = await manager('PUT', '/servers/smp/files/text', { path: 'config.yml', content: 'a: 2\r\n', version: opened.body.version });
    expect(saved.status).toBe(200);
    writeFileSync(file, 'changed by the server');
    const refused = await manager('PUT', '/servers/smp/files/text', { path: 'config.yml', content: 'a: 3', version: saved.body.version });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: 'file-changed' } } });
    expect(readFileSync(file, 'utf8')).toBe('changed by the server');
    writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    expect((await manager('GET', '/servers/smp/files/text?path=config.yml')).body.error.code).toBe('not-text');
  });

  test('uploads ask before replacing, downloads never open as a page', async () => {
    const upload = (overwrite: boolean) =>
      manager('POST', `/servers/smp/files/upload?path=&name=page.html&overwrite=${overwrite}`, Buffer.from(`<script>${overwrite}</script>`));
    expect((await upload(false)).status).toBe(200);
    expect(await upload(false)).toMatchObject({ status: 409, body: { error: { code: 'file-exists' } } });
    expect((await upload(true)).status).toBe(200);
    const file = await manager('GET', '/servers/smp/files/download?path=page.html');
    expect(file.raw.toString()).toBe('<script>true</script>');
    expect(file.headers['content-type']).toBe('application/octet-stream');
    expect(file.headers['content-disposition']).toMatch(/^attachment/);
    expect(file.headers['x-content-type-options']).toBe('nosniff');
  });

  describe('packing, copying and moving', () => {
    const at = (...parts: string[]) => path.join(app.config.serversDir, 'smp', ...parts);
    const read = (...parts: string[]) => readFileSync(at(...parts), 'utf8');
    const post = (action: string, body: unknown) => manager('POST', `/servers/smp/files/${action}`, body);
    const job = async (action: string, body: unknown) => {
      const answer = await post(action, body);
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      return app.job(answer.body.jobId);
    };

    test('a zip leaves links out, and unpacking replaces files only when told to', async () => {
      mkdirSync(at('pack', 'deep', 'empty'), { recursive: true });
      writeFileSync(at('pack', 'a.txt'), 'one');
      writeFileSync(at('pack', 'deep', 'č.txt'), 'two');
      symlinkSync(path.join(app.config.serversDir, 'other'), at('pack', 'link'), 'junction');
      expect(await job('zip', { paths: ['pack'], folder: '', name: 'saved' })).toMatchObject({ status: 'done', error: null });
      expect((await post('zip', { paths: ['pack'], folder: '', name: 'saved.zip' })).body.error.code).toBe('file-exists');

      expect(await job('unpack', { path: 'saved.zip', folder: 'fresh' })).toMatchObject({ status: 'done' });
      expect(read('fresh', 'pack', 'deep', 'č.txt')).toBe('two');
      expect(existsSync(at('fresh', 'pack', 'deep', 'empty'))).toBe(true);
      expect(existsSync(at('fresh', 'pack', 'link'))).toBe(false);

      writeFileSync(at('pack', 'a.txt'), 'changed');
      rmSync(at('pack', 'deep'), { recursive: true });
      expect(await job('unpack', { path: 'saved.zip', folder: null })).toMatchObject({ status: 'failed', error: expect.stringContaining('pack/a.txt already exists') });
      expect(existsSync(at('pack', 'deep'))).toBe(false);
      expect(await job('unpack', { path: 'saved.zip', folder: null, overwrite: true })).toMatchObject({ status: 'done' });
      expect([read('pack', 'a.txt'), read('pack', 'deep', 'č.txt')]).toEqual(['one', 'two']);

      const zip = await manager('GET', '/servers/smp/files/download-zip?path=pack');
      expect(zip.headers['content-disposition']).toContain('pack.zip');
      writeFileSync(at('sent.zip'), zip.raw);
      expect(await job('unpack', { path: 'sent.zip', folder: 'sent' })).toMatchObject({ status: 'done' });
      expect(read('sent', 'pack', 'a.txt')).toBe('one');
      expect(readdirSync(app.config.serversDir).filter((name) => name.startsWith('.files-'))).toEqual([]);
    });

    test('an archive cannot write through a link or outside', async () => {
      const other = path.join(app.config.serversDir, 'other');
      symlinkSync(other, at('way-out'), 'junction');
      writeFileSync(at('evil.zip'), makeZip([{ name: 'way-out/eula.txt', content: 'stolen' }]));
      writeFileSync(at('worse.zip'), makeZip([{ name: '../other/eula.txt', content: 'stolen' }]));
      for (const name of ['evil.zip', 'worse.zip']) {
        expect(await job('unpack', { path: name, folder: null, overwrite: true })).toMatchObject({ status: 'failed' });
      }
      expect(readFileSync(path.join(other, 'eula.txt'), 'utf8')).toBe('eula=true');
    });

    test('copying, moving and renaming never replace anything', async () => {
      mkdirSync(at('from', 'sub'), { recursive: true });
      mkdirSync(at('to'));
      writeFileSync(at('from', 'x.txt'), 'x');
      writeFileSync(at('to', 'x.txt'), 'other');
      expect((await post('move', { paths: ['from/sub', 'from/x.txt'], to: 'to' })).body.error.code).toBe('file-exists');
      expect(existsSync(at('from', 'sub'))).toBe(true);
      expect((await post('copy', { paths: ['from/x.txt'], to: 'to' })).status).toBe(409);
      expect((await post('move', { paths: ['from'], to: 'from/sub' })).status).toBe(400);
      expect((await post('copy', { paths: ['from'], to: 'from/sub' })).status).toBe(400);
      expect((await post('rename', { path: 'from/x.txt', name: 'sub' })).status).toBe(409);
      expect(await job('copy', { paths: ['from/x.txt'], to: 'from' })).toMatchObject({ status: 'done' });
      expect(read('from', 'x copy.txt')).toBe('x');
      expect((await post('move', { paths: ['from/x copy.txt', 'from/sub'], to: 'to' })).status).toBe(200);
      expect((await post('rename', { path: 'to/x copy.txt', name: 'y.txt' })).status).toBe(200);
      expect([read('to', 'x.txt'), read('to', 'y.txt')]).toEqual(['other', 'x']);
    });
  });
});

describe('console', () => {
  test('one message is one line without control characters', async () => {
    await operator('POST', '/servers/smp/start', { force: false });
    await app.state('smp', 'running');
    for (const command of ['say a\nstop', 'say a\r\nstop', 'say \u001b[31m', 'say \0', 'say a\u2028stop', '   ', '/']) {
      expect((await operator('POST', '/servers/smp/command', { command })).status, JSON.stringify(command)).toBe(400);
    }
    expect((await operator('POST', '/servers/smp/command', { command: '/list' })).status).toBe(200);
    await waitFor(async () => (await app.console('smp')).includes('players online'));
    expect((await app.admin('GET', '/servers/smp')).body.state).toBe('running');
  });

  test('servers do not see the environment of the application', async () => {
    await operator('POST', '/servers/smp/command', { command: 'env' });
    await waitFor(async () => (await app.console('smp')).includes('PATH'));
    const text = await app.console('smp');
    expect(text).toContain('ENV ');
    for (const name of ['UH_TEST_SECRET', 'DATA_DIR', 'VITEST', 'NODE_ENV']) expect(text).not.toContain(name);
  });
});

test('the history says who did what, when and where', async () => {
  const entries = (await app.admin('GET', '/audit?serverId=smp')).body as { userName: string; action: string; serverId: string; at: number }[];
  expect(entries.find((entry) => entry.action === 'server.start')).toMatchObject({ userName: 'Olga', serverId: 'smp' });
  expect(entries.find((entry) => entry.action === 'file.upload')).toMatchObject({ userName: 'Marek', serverId: 'smp' });
  expect(entries.every((entry) => Date.now() - entry.at < 120_000)).toBe(true);
});

test('the OpenAPI file describes every route', async () => {
  const { status, body } = await app.admin('GET', '/openapi.json');
  expect(status).toBe(200);
  expect(body.openapi).toMatch(/^3\.1/);
  const count = Object.values(body.paths as Record<string, object>).reduce((sum, methods) => sum + Object.keys(methods).length, 0);
  expect(count).toBe(app.app.api.routes.length);
});

test('visitors behind a trusted proxy are counted one by one, and nobody else can pretend an address', async () => {
  const other = await startTestApp({ trustProxy: '10.0.0.2' });
  try {
    const attempt = (i: number, remoteAddress: string, visitor: string) =>
      other.guest('POST', '/login', { name: `nobody${i}`, password: 'wrong password' }, { remoteAddress, headers: { 'x-forwarded-for': visitor } });
    for (let i = 0; i < 20; i++) expect((await attempt(i, '10.0.0.2', '203.0.113.5')).status).toBe(401);
    expect((await attempt(20, '10.0.0.2', '203.0.113.5')).status).toBe(429);
    expect((await attempt(21, '10.0.0.2', '203.0.113.6')).status).toBe(401);
    for (let i = 30; i < 50; i++) expect((await attempt(i, '10.0.0.3', `203.0.113.${i}`)).status).toBe(401);
    expect((await attempt(50, '10.0.0.3', '203.0.113.200')).status).toBe(429);
  } finally {
    await other.close();
  }
});
