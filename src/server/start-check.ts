import { logMessage, stripAnsi } from '../supervisor/log-events.ts';
import type { Servers } from './servers.ts';
import type { SupervisorClient } from './supervisor-client.ts';

export const START_LIMIT_MS = 10 * 60_000;
const MAX_DETAILS = 5;

export type StartResult = { ok: true } | { ok: false; crashed: boolean; reason: string };

/** Waits until a server that was just started lets players in. The first crash counts, it is not tried again. */
export async function watchStart(servers: Servers, supervisor: SupervisorClient, id: string, limitMs = START_LIMIT_MS): Promise<StartResult> {
  const hasCrashed = () => servers.process(id)?.state === 'crashed' || (servers.process(id)?.state === 'starting' && servers.process(id)?.note != null);
  const state = await servers.waitFor(id, (current) => current === 'running' || current === 'stopped' || hasCrashed(), limitMs);
  if (state === 'running') return { ok: true };
  if (state === null) return { ok: false, crashed: false, reason: `The server did not start within ${Math.round(limitMs / 60_000)} minutes.` };
  if (!hasCrashed()) return { ok: false, crashed: false, reason: 'The server was stopped before it finished starting.' };
  const note = servers.process(id)?.note?.replace(/ (?:Starting it again|It kept crashing).*$/, '') ?? 'The server closed unexpectedly.';
  const lines = (await supervisor.consoleLines(id)).filter((line) => line.stream === 'out' || line.stream === 'err').map((line) => line.text);
  await supervisor.call('stop', { id });
  return { ok: false, crashed: true, reason: findCause(lines) ?? note };
}

/** What the log says about a failed start, in words that help. Null when nothing in it looks like a cause. */
export function findCause(lines: string[]): string | null {
  const messages = lines.map((line) => stripAnsi(line)).map((line) => logMessage(line) ?? line);
  const text = messages.join('\n');

  if (/UnsupportedClassVersionError|requires (?:running the server with )?Java \d+/i.test(text)) return 'This version needs a newer Java. Change it in Settings → Performance.';
  if (/OutOfMemoryError|insufficient memory for the Java|Could not reserve enough space/i.test(text)) return 'The server ran out of memory. Give it more in Settings → Performance.';
  if (/FAILED TO BIND TO PORT|Address already in use/i.test(text)) return 'The port of the server is used by something else.';

  const fabric = messages.findIndex((line) => /Incompatible mods found|mods are incompatible with the game or each other/i.test(line));
  if (fabric >= 0) {
    const problems = messages.slice(fabric).filter((line) => /^\s*- /.test(line));
    // Fabric first suggests what to do and then repeats the details. The suggestions are enough.
    return withDetails('Some mods do not fit this version or each other', problems.map((line) => line.replace(/^\s*- /, '')));
  }
  const forge = messages.filter((line) => /Mod ID: '|^\s*(?:- )?Mod \S+ requires /.test(line));
  if (forge.length > 0) return withDetails('Some mods are missing something they need', forge.map(describeForge));

  const cause = messages.findLast((line) => /^\s*Caused by: /.test(line)) ?? messages.find((line) => /^\s*(?:Exception in thread|[\w.]+(?:Exception|Error): )/.test(line));
  return cause ? `The log says: ${cause.trim().slice(0, 300)}` : null;
}

function describeForge(line: string): string {
  const [, mod, by, expected] = /Mod ID: '([^']*)', Requested by: '([^']*)', Expected range: '([^']*)'/.exec(line) ?? [];
  return mod ? `${by} needs ${mod} ${expected}` : line.trim().replace(/^- /, '');
}

function withDetails(summary: string, details: string[]): string {
  const unique = [...new Set(details.map((line) => line.trim().replace(/[.!]$/, '')))].filter(Boolean);
  if (unique.length === 0) return `${summary}.`;
  const more = unique.length - MAX_DETAILS;
  return `${summary}: ${unique.slice(0, MAX_DETAILS).join('; ')}${more > 0 ? `; and ${more} more` : ''}.`;
}
