/**
 * Pretends to be a Minecraft server so tests need neither Java nor the internet.
 *
 * It is called with the same arguments as Java and runs in the server folder. An optional
 * fake-server.json in that folder changes how it behaves.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';

interface Behaviour {
  version: string;
  startupMs: number;
  /** How long it closes every connection after it says it is done, like some modded servers. */
  deafMs: number;
  stopMs: number;
  saveMs: number;
  systemChatSave: boolean;
  crashOnStart: boolean;
  ignoreStop: boolean;
  pauseAfterMs: number | null;
  extraPorts: number[];
}

const behaviour: Behaviour = {
  version: '26.3',
  startupMs: 60,
  deafMs: 0,
  stopMs: 20,
  saveMs: 20,
  systemChatSave: false,
  crashOnStart: false,
  ignoreStop: false,
  pauseAfterMs: null,
  extraPorts: [],
  ...(existsSync('fake-server.json') ? (JSON.parse(readFileSync('fake-server.json', 'utf8')) as Partial<Behaviour>) : {}),
};

function property(name: string, fallback: string): string {
  if (!existsSync('server.properties')) return fallback;
  const line = readFileSync('server.properties', 'utf8')
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(`${name}=`));
  return line?.slice(name.length + 1) || fallback;
}

// The installer of NeoForge leaves libraries and a file with arguments, but no server jar.
if (process.argv.includes('--installServer')) {
  const version = /neoforge-(.+)-installer\.jar/.exec(process.argv.join(' '))![1]!;
  const dir = `libraries/net/neoforged/neoforge/${version}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/unix_args.txt`, `--launchTarget forgeserver --fml.mcVersion 1.${version.split('.').slice(0, 2).join('.')}`);
  if (!existsSync('user_jvm_args.txt')) writeFileSync('user_jvm_args.txt', '# Add custom JVM arguments here\n');
  process.exit(0);
}

mkdirSync('logs', { recursive: true });
writeFileSync('logs/latest.log', '');

function log(message: string, level = 'INFO', thread = 'Server thread'): void {
  const time = new Date().toTimeString().slice(0, 8);
  const line = `[${time}] [${thread}/${level}]: ${message}`;
  process.stdout.write(`${line}\n`);
  try {
    appendFileSync('logs/latest.log', `${line}\n`);
  } catch {
    // The folder may already be gone at the end of a test.
  }
}

const players = new Set<string>();
const levelName = property('level-name', 'world');
const port = Number(property('server-port', '25565'));
let pauseTimer: NodeJS.Timeout | null = null;
let chunk = 0;
let deafUntil = 0;

function schedulePause(): void {
  if (pauseTimer) clearTimeout(pauseTimer);
  if (behaviour.pauseAfterMs === null || players.size > 0) return;
  pauseTimer = setTimeout(() => log('Server empty for 60 seconds, pausing'), behaviour.pauseAfterMs);
}

function saveWorld(): void {
  mkdirSync(path.join(levelName, 'region'), { recursive: true });
  if (!existsSync(path.join(levelName, 'level.dat'))) writeFileSync(path.join(levelName, 'level.dat'), 'level data');
  writeFileSync(path.join(levelName, 'region', 'r.0.0.mca'), `region ${chunk++}`);
}

function varInt(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value >>> 0;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest !== 0);
  return Buffer.from(bytes);
}

function statusResponse(): Buffer {
  const json = Buffer.from(
    JSON.stringify({
      version: { name: behaviour.version, protocol: 775 },
      players: {
        max: Number(property('max-players', '20')),
        online: players.size,
        sample: [...players].map((name) => ({ name, id: '00000000-0000-0000-0000-000000000000' })),
      },
      description: property('motd', 'A Minecraft Server'),
    }),
  );
  const body = Buffer.concat([varInt(0), varInt(json.length), json]);
  return Buffer.concat([varInt(body.length), body]);
}

const listener = net.createServer((socket) => {
  // Enough for tests: any client that sends something gets the status.
  socket.once('data', () => (Date.now() < deafUntil ? socket.destroy() : socket.write(statusResponse())));
  socket.on('error', () => socket.destroy());
});
const extra = behaviour.extraPorts.map((number) => net.createServer().listen(number, '0.0.0.0'));

function stop(): void {
  log('Stopping server');
  log('Saving players');
  log('Saving worlds');
  setTimeout(() => {
    saveWorld();
    listener.close();
    for (const server of extra) server.close();
    process.exit(0);
  }, behaviour.stopMs);
}

function handle(line: string): void {
  const [command, ...rest] = line.trim().split(' ');
  const argument = rest.join(' ');
  switch (command) {
    case 'stop':
      if (behaviour.ignoreStop) return;
      log('Stopping the server');
      stop();
      return;
    case 'list':
      log(`There are ${players.size} of a max of ${property('max-players', '20')} players online: ${[...players].join(', ')}`);
      return;
    case 'save-off':
      log('Automatic saving is now disabled');
      return;
    case 'save-on':
      log('Automatic saving is now enabled');
      return;
    case 'save-all':
      log('Saving the game (this may take a moment!)');
      setTimeout(() => {
        saveWorld();
        log(behaviour.systemChatSave ? 'System chat: Saved the game' : 'Saved the game');
      }, behaviour.saveMs);
      return;
    case 'whitelist':
      log(rest[0] === 'add' ? `Added ${rest[1]} to the whitelist` : `Whitelist command: ${argument}`);
      return;
    case 'op':
      log(`Made ${argument} a server operator`);
      return;
    case 'kick':
      log(`Kicked ${rest[0]}: ${rest.slice(1).join(' ') || 'Kicked by an operator'}`);
      players.delete(rest[0] ?? '');
      schedulePause();
      return;
    // The rest only exists for tests.
    case 'join':
      players.add(argument);
      log(`${argument}[/127.0.0.1:50000] logged in with entity id 1 at (0.0, 64.0, 0.0)`);
      log(`${argument} joined the game`);
      schedulePause();
      return;
    case 'leave':
      players.delete(argument);
      log(`${argument} left the game`);
      schedulePause();
      return;
    case 'chat':
      log(argument);
      return;
    case 'crash':
      log('Encountered an unexpected exception', 'ERROR');
      process.exit(1);
      return;
    case 'hang':
      behaviour.ignoreStop = true;
      log('Hanging');
      return;
    case 'env':
      log(`ENV ${Object.keys(process.env).sort().join(',')}`);
      return;
    case 'args':
      log(`ARGS ${JSON.stringify(process.argv.slice(2))}`);
      return;
    default:
      log(`Received: ${line}`);
  }
}

log(`Starting minecraft server version ${behaviour.version}`);
// Minecraft 26.66 is a version that never starts.
if (behaviour.crashOnStart || process.argv.some((argument) => argument.includes('26.66'))) {
  log('Failed to start the minecraft server', 'ERROR');
  process.stdout.write('java.lang.IllegalStateException: The world is too new\n');
  process.exit(1);
}
listener.on('error', () => {
  log(`**** FAILED TO BIND TO PORT! ${port}`, 'WARN');
  process.exit(1);
});
listener.listen(port, '0.0.0.0', () => {
  log(`Starting Minecraft server on *:${port}`);
  setTimeout(() => {
    saveWorld();
    deafUntil = Date.now() + behaviour.deafMs;
    log('Done (0.060s)! For help, type "help"');
    schedulePause();
  }, behaviour.startupMs);
});
createInterface({ input: process.stdin }).on('line', handle);
// Java keeps running when its input closes, so this does too.
setInterval(() => undefined, 60_000);
