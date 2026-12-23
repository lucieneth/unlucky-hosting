// Runs the whole application from the source files: npm run dev
// npm run dev -- --fake starts a stand-in instead of Java, so no real Minecraft is needed.
import { fork } from 'node:child_process';
import path from 'node:path';
import { createServer } from 'vite';

const root = path.resolve(import.meta.dirname, '..');
// PORT is where the page opens. The application itself listens only on this computer, behind the page.
process.env['UH_DEV_WEB_PORT'] = process.env['PORT'] ?? '5173';
process.env['PORT'] = process.env['UH_DEV_APP_PORT'] ?? '30253';
const env: NodeJS.ProcessEnv = { HOST: '127.0.0.1', ...process.env, UH_DEV: '1' };
if (process.argv.includes('--fake')) env['UH_FAKE_JAVA'] = path.join(root, 'tests/fake-server/server.ts');

const app = fork(path.join(root, 'src/supervisor/main.ts'), { cwd: root, env, stdio: 'inherit' });
const web = await createServer({ root });
await web.listen();
web.printUrls();

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  if (app.connected) app.send({ type: 'shutdown' });
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
app.on('exit', (code) => {
  void web.close().finally(() => process.exit(code ?? 0));
});
