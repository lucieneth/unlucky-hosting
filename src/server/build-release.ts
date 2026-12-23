import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { releaseDir, releasesDir } from '../supervisor/releases.ts';

/**
 * Builds one version of this application from git into its own folder under /data/releases.
 *
 * Both the Update button and the start script of the container use this file. The version that is
 * running builds the next one, so `npm ci`, `npm run build` and `npm prune` have to keep working.
 */

const BUILD_LIMIT_MS = 20 * 60_000;
/** What a finished version consists of. The rest is only needed while building. */
const KEEP = new Set(['dist', 'node_modules', 'package.json']);
const KEPT_OUTPUT = 4000;

export interface BuildOptions {
  /** The git checkout. */
  appDir: string;
  dataDir: string;
  sha: string;
  onStep?: (message: string) => void;
  /** Everything the tools print. */
  onOutput?: (text: string) => void;
}

/** The folder appears only once the version is complete. */
export async function buildRelease({ appDir, dataDir, sha, onStep, onOutput }: BuildOptions): Promise<string> {
  const target = releaseDir(dataDir, sha);
  if (existsSync(target)) return target;
  const work = path.join(releasesDir(dataDir), `.build-${sha}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const source = path.join(work, 'source');
  const env = buildEnvironment();
  const npm = async (...args: string[]) => {
    const [command, first] = npmCommand();
    await run(command, [...first, ...args], { cwd: source, env, ...(onOutput ? { onOutput } : {}) });
  };
  try {
    onStep?.('Getting the new version');
    const gitEnv = { ...env, GIT_INDEX_FILE: path.join(work, 'index') };
    await run('git', ['read-tree', sha], { cwd: appDir, env: gitEnv });
    await run('git', ['checkout-index', '--all', `--prefix=${source.replaceAll('\\', '/')}/`], { cwd: appDir, env: gitEnv });
    onStep?.('Downloading its parts');
    await npm('ci', '--no-audit', '--no-fund');
    onStep?.('Building it');
    await npm('run', 'build');
    await npm('prune', '--omit=dev', '--no-audit', '--no-fund');
    for (const name of readdirSync(source)) {
      if (!KEEP.has(name)) rmSync(path.join(source, name), { recursive: true, force: true });
    }
    renameSync(source, target);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Build tools get neither the deploy key nor any other setting of the application. */
function buildEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['PATH', 'Path', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'ComSpec', 'PATHEXT']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return { ...env, CI: '1', npm_config_update_notifier: 'false' };
}

/** npm runs through the same Node as the application, and gives way to the Minecraft servers. */
function npmCommand(): [string, string[]] {
  const bin = path.dirname(process.execPath);
  const cli = [path.join(bin, '..', 'lib', 'node_modules'), path.join(bin, 'node_modules')]
    .map((dir) => path.join(dir, 'npm', 'bin', 'npm-cli.js'))
    .find((file) => existsSync(file));
  const command = cli ? [process.execPath, cli] : ['npm'];
  if (process.platform === 'linux') command.unshift('nice', '-n', '19');
  return [command[0]!, command.slice(1)];
}

interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  onOutput?: (text: string) => void;
}

function run(command: string, args: string[], { cwd, env, onOutput }: RunOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: BUILD_LIMIT_MS });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => {
        output = (output + text).slice(-KEPT_OUTPUT);
        onOutput?.(text);
      });
    }
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(command)} ${args.join(' ')} ended with ${signal ?? `code ${code}`}.\n${output.trim()}`));
    });
  });
}

// The start script of the container runs this file directly: node src/server/build-release.ts <commit>
if (import.meta.main) {
  const sha = process.argv[2] ?? '';
  try {
    await buildRelease({
      appDir: process.env['APP_DIR'] ?? '/app',
      dataDir: process.env['DATA_DIR'] ?? '/data',
      sha,
      onStep: (message) => console.log(`${message}...`),
      onOutput: (text) => process.stdout.write(text),
    });
  } catch (error) {
    console.error(`Version ${sha.slice(0, 7)} could not be built. ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
