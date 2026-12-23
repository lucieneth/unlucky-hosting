import { loadConfig } from '../supervisor/config.ts';
import { createApp } from './app.ts';
import { SupervisorError } from './supervisor-client.ts';
import { EXIT_OLD_SUPERVISOR } from './trial.ts';

/** The web process. The supervisor starts it, and it can be restarted without touching any Minecraft server. */
const config = loadConfig(process.env);
const log = (message: string) => console.log(`[web] ${message}`);
// Set by the version before this one, which tries it out during an update.
const trial = process.env['UH_TRIAL'] === '1';
const app = await createApp(config, { log, trial, fakeServer: process.env['UH_FAKE_JAVA'] ?? null });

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

try {
  await app.start();
} catch (error) {
  log(`Could not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(error instanceof SupervisorError && error.code === 'protocol' ? EXIT_OLD_SUPERVISOR : 1);
}
log(`Listening on ${config.host}:${config.port}.`);
if (!trial && app.services.accounts.needsSetup()) {
  log('No account exists yet. Open the application and create the first admin with this one-time code:');
  log(`    ${app.services.accounts.createSetupCode()}`);
}
