// Prints the description of the API: npm run --silent openapi > openapi.json
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server/app.ts';
import { createOpenApi } from '../src/server/openapi.ts';
import { APP_VERSION } from '../src/server/version.ts';
import { loadConfig } from '../src/supervisor/config.ts';

const dir = await mkdtemp(path.join(os.tmpdir(), 'uh-openapi-'));
try {
  const config = loadConfig({ UH_DEV: '1', DATA_DIR: path.join(dir, 'data'), SERVERS_DIR: path.join(dir, 'servers'), BACKUPS_DIR: path.join(dir, 'backups') });
  const app = await createApp(config, { log: () => {} });
  console.log(JSON.stringify(createOpenApi(app.api.routes, APP_VERSION), null, 2));
  await app.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}
