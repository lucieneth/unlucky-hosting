import { loadConfig } from '../supervisor/config.ts';
import { createApp } from './app.ts';

/** The web process. The supervisor starts it, and it can be restarted without touching any Minecraft server. */
const config = loadConfig(process.env);
const log = (message: string) => console.log(`[web] ${message}`);
const app = await createApp(config, { log, fakeServer: process.env['UH_FAKE_JAVA'] ?? null });

async function shutdown(): Promise<void> {
  setTimeout(() => process.exit(0), 4000).unref();
  await app.close().catch((error: unknown) => log(`Closing failed: ${String(error)}`));
  process.exit(0);
}

process.on('message', (message) => {
  if ((message as { type?: unknown } | null)?.type === 'shutdown') void shutdown();
});
// Without the supervisor nobody would end this process.
process.on('disconnect', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

await app.start();
log(`Listening on ${config.host}:${config.port}.`);
if (app.services.accounts.needsSetup()) {
  log('No account exists yet. Open the application and create the first admin with this one-time code:');
  log(`    ${app.services.accounts.createSetupCode()}`);
}
