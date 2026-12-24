import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { serverEnvironment } from '../supervisor/managed-server.ts';
import { detectFolder } from './detect.ts';
import { downloadFile } from './download.ts';
import { ApiError } from './errors.ts';
import type { JavaManager } from './java.ts';
import type { JobHandle } from './jobs.ts';
import type { Launch } from './launch.ts';
import type { SoftwareBuild } from './software.ts';

const MAX_SOFTWARE_BYTES = 400 * 1024 * 1024;
const INSTALLER_LIMIT_MS = 15 * 60_000;
const KEPT_OUTPUT = 4000;

const NAMES = { vanilla: 'Minecraft', paper: 'Paper', purpur: 'Purpur', fabric: 'Fabric', neoforge: 'NeoForge', forge: 'Forge' };

/** Puts server software into an empty folder and checks that it is what was asked for. */
export class Installer {
  private readonly java: JavaManager;

  constructor(java: JavaManager) {
    this.java = java;
  }

  async install(build: SoftwareBuild, dir: string, job: JobHandle): Promise<Launch> {
    const name = NAMES[build.software];
    await this.java.ensure(build.java, (message, fraction) => job.update(message, fraction));
    job.update(`Downloading ${name}…`, 0);
    await downloadFile(path.join(dir, build.file.name), {
      url: build.file.url,
      ...build.file.check,
      maxBytes: MAX_SOFTWARE_BYTES,
      onProgress: (fraction) => job.update(`Downloading ${name}…`, fraction),
    });
    if (build.isInstaller) {
      job.update(`Installing ${name}. This can take a few minutes…`);
      await this.runInstaller(build, dir);
      await rm(path.join(dir, build.file.name), { force: true });
      await rm(path.join(dir, `${build.file.name}.log`), { force: true });
      await rm(path.join(dir, 'installer.log'), { force: true });
    }
    // The file decides, not its name. Fabric gives no checksum, so this is also the only check of its content.
    const found = await detectFolder(dir);
    const isSameLoader = found.loaderVersion === build.loaderVersion || (found.loaderVersion === null && !('unchecked' in build.file.check));
    if (!found.launch || found.software !== build.software || found.mcVersion !== build.mcVersion || !isSameLoader) {
      throw new ApiError(502, 'wrong-software', `The downloaded file is not ${name} for Minecraft ${build.mcVersion}. Try it again later.`);
    }
    return found.launch;
  }

  /** Forge and NeoForge put the server together on this machine, from files they download themselves. */
  private async runInstaller(build: SoftwareBuild, dir: string): Promise<void> {
    const { command, prefix } = this.java.command(build.java);
    const args = [...prefix, '-Djava.awt.headless=true', '-jar', build.file.name, '--installServer'];
    let output = '';
    const problem = await new Promise<string | null>((resolve) => {
      const child = spawn(command, args, { cwd: dir, env: serverEnvironment(dir), stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
      let isLate = false;
      const timer = setTimeout(() => {
        isLate = true;
        child.kill('SIGKILL');
      }, INSTALLER_LIMIT_MS);
      const read = (chunk: Buffer) => (output = (output + chunk.toString('utf8')).slice(-KEPT_OUTPUT));
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('error', (error) => {
        clearTimeout(timer);
        resolve(error.message);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(isLate ? 'it did not finish within 15 minutes' : code === 0 ? null : lastLine(output) || `exit code ${code}`);
      });
    });
    if (problem) {
      throw new ApiError(502, 'installer-failed', `The installer of ${NAMES[build.software]} failed: ${problem.replace(/\.$/, '')}. Check the internet connection and try again.`);
    }
  }
}

function lastLine(output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('at '));
  return (lines.findLast((line) => /exception|error|failed|unable|could not/i.test(line)) ?? lines.at(-1) ?? '').slice(0, 300);
}
