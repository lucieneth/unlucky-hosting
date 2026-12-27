import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.ts';
import { runningRelease } from './releases.ts';
import { Supervisor } from './supervisor.ts';
import { WebProcess } from './web-process.ts';

const log = (message: string) => console.log(`${new Date().toISOString()} [supervisor] ${message}`);

const config = loadConfig();
const release = runningRelease(config.dataDir, path.dirname(fileURLToPath(import.meta.url)));
const web = new WebProcess(config.dataDir, log, config.isImage);
const restartDelayMs = Number(process.env.UH_RESTART_DELAY_MS);
const supervisor = new Supervisor({
  config,
  release,
  restartWeb: () => web.restart(),
  log,
  options: Number.isFinite(restartDelayMs) && restartDelayMs > 0 ? { restartDelayMs } : {},
});

let stopping = false;
async function shutdown(reason: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`${reason}: saving and stopping all servers.`);
  // The web process goes last so people can still see what is happening.
  await supervisor.shutdown();
  await web.stop();
  await supervisor.close();
  log('Everything stopped.');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
// Lets tests and the Windows dev script ask for a clean shutdown.
process.on('message', (message) => {
  if ((message as { type?: string }).type === 'shutdown') void shutdown('Shutdown requested');
});

try {
  await supervisor.listen();
} catch (error) {
  log(`Could not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
process.on('uncaughtException', (error) => {
  // The servers depend on this process, so it reports the problem and carries on.
  log(`Unexpected error: ${error.stack ?? error.message}`);
});
log(`Ready${release ? `, version ${release.slice(0, 7)}` : ''}.`);
web.start();
await supervisor.startPrevious();
