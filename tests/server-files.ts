import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { BackupOverview } from '../src/shared/api.ts';
import type { TestApp } from './app.ts';

/** Short names for what the backup tests do all the time. */
export function serverFiles(getTest: () => TestApp) {
  const file = (id: string, ...parts: string[]) => path.join(getTest().config.serversDir, id, ...parts);
  const overview = async (id: string) => (await getTest().admin<BackupOverview>('GET', `/servers/${id}/backups`)).body;
  /** Sends a request that starts a job and waits for its end. */
  const run = async (method: string, url: string, body?: unknown) => {
    const answer = await getTest().admin(method, url, body);
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    return getTest().job(answer.body.jobId);
  };
  return {
    file,
    overview,
    run,
    write(id: string, name: string, content: string) {
      mkdirSync(path.dirname(file(id, name)), { recursive: true });
      writeFileSync(file(id, name), content);
    },
    read: (id: string, name: string) => readFileSync(file(id, name), 'utf8'),
    async backUp(id: string, note = ''): Promise<string> {
      expect(await run('POST', `/servers/${id}/backups`, { note })).toMatchObject({ status: 'done', error: null });
      return (await overview(id)).backups[0]!.id;
    },
    restore: (id: string, backup: string, scope = 'server') => run('POST', `/servers/${id}/backups/${backup}/restore`, { scope }),
    async start(id: string) {
      const answer = await getTest().admin('POST', `/servers/${id}/start`, {});
      expect(answer.status, JSON.stringify(answer.body)).toBe(200);
      await getTest().state(id, 'running');
    },
  };
}
