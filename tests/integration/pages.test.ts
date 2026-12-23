import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../app.ts';

let app: TestApp;
beforeAll(async () => {
  app = await startTestApp();
});
afterAll(() => app.close());

const get = (url: string, accept: string) => app.app.fastify.inject({ url, headers: { accept } });

// npm run build:web makes these files.
describe.skipIf(!existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html')))('pages', () => {
  test.each(['/', '/servers/smp', '/servers/smp-1.21', '/invite'])('%s opens the web', async (url) => {
    const answer = await get(url, 'text/html,application/xhtml+xml');
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['content-type']).toContain('text/html');
    expect(answer.headers['content-security-policy']).toContain("default-src 'self'");
  });

  test('a missing file or address of the API is not a page', async () => {
    expect((await get('/assets/old.js', '*/*')).statusCode).toBe(404);
    expect((await get('/api/v1/nothing', 'text/html')).statusCode).toBe(404);
  });
});
