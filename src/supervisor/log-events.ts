/** Recognises the few log lines the supervisor and the web process care about. */

// Vanilla/Fabric: [12:00:00] [Server thread/INFO]: message
// Paper:          [12:00:00 INFO]: message
// Forge/NeoForge: [23Dec2026 12:00:00.000] [Server thread/INFO] [net.minecraft.server.MinecraftServer/]: message
const PREFIX = /^(?:\[[^\]]*\]\s*)+:\s+(.*)$/;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.includes('\u001b') ? text.replace(ANSI, '') : text;
}

/** Returns the message without the log prefix, or null when the line has no prefix. */
export function logMessage(line: string): string | null {
  return PREFIX.exec(line)?.[1] ?? null;
}

export type LogEvent = 'ready' | 'paused' | 'resumed' | 'stop-command' | 'saved' | null;

/**
 * Chat and /say always start with a name in brackets, so matching the whole message from its start
 * keeps players from faking these events.
 */
export function detectLogEvent(line: string): LogEvent {
  const message = logMessage(line);
  if (message === null) return null;
  if (/^Done \([^)]*\)! For help/.test(message)) return 'ready';
  if (/^Server empty for \d+ seconds, pausing$/.test(message)) return 'paused';
  if (/^[^\s<[]\S* logged in with entity id \d+/.test(message)) return 'resumed';
  if (/^[^\s<[]\S* joined the game$/.test(message)) return 'resumed';
  if (message === 'Stopping the server') return 'stop-command';
  if (message === 'Saved the game' || message === 'Saved the world') return 'saved';
  return null;
}
