/** Messages between the supervisor and the web process: one JSON object per line. */

export const PROTOCOL_VERSION = 1;

/** Everything needed to run a server again without asking the web process. */
export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  memoryMb: number;
}

export type ProcessState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed';

export interface ProcessExit {
  code: number | null;
  signal: string | null;
  at: number;
}

export interface ServerProcessStatus {
  id: string;
  state: ProcessState;
  /** The world is frozen because nobody is online. Only true while running. */
  paused: boolean;
  /** Waiting for its turn after a container start. */
  queued: boolean;
  pid: number | null;
  startedAt: number | null;
  readyAt: number | null;
  stoppingSince: number | null;
  lastExit: ProcessExit | null;
  /** Plain explanation shown to people when something went wrong. */
  note: string | null;
}

export interface ConsoleLine {
  seq: number;
  at: number;
  /** out and err come from the server, in is a sent command, app is a note from this application. */
  stream: 'out' | 'err' | 'in' | 'app';
  text: string;
}

export interface SupervisorInfo {
  protocol: number;
  pid: number;
  release: string | null;
  servers: ServerProcessStatus[];
}

export interface Methods {
  start: { params: { id: string; spec: LaunchSpec }; result: null };
  /** With thenStart the server starts again as soon as it has stopped. */
  stop: { params: { id: string; thenStart?: LaunchSpec; forget?: boolean }; result: null };
  kill: { params: { id: string }; result: null };
  write: { params: { id: string; line: string }; result: null };
  status: { params: { id?: string }; result: SupervisorInfo & { lines?: ConsoleLine[] } };
  subscribe: { params: Record<string, never>; result: SupervisorInfo };
  restartWeb: { params: Record<string, never>; result: null };
}

export type MethodName = keyof Methods;

export interface RequestMessage<M extends MethodName = MethodName> {
  v: number;
  id: number;
  method: M;
  params: Methods[M]['params'];
}

export type ResponseMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { code: string; message: string } };

export type EventMessage =
  | { event: 'state'; status: ServerProcessStatus }
  | { event: 'console'; id: string; lines: ConsoleLine[] };

/** Splits a byte stream into JSON messages. Returns a feeder for incoming chunks. */
export function createLineReader(onMessage: (message: unknown) => void, onInvalid: () => void) {
  const MAX_PENDING = 16 * 1024 * 1024;
  let pending = '';
  return (chunk: string) => {
    pending += chunk;
    let index = pending.indexOf('\n');
    while (index !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (line !== '') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          onInvalid();
          return;
        }
        onMessage(parsed);
      }
      index = pending.indexOf('\n');
    }
    if (pending.length > MAX_PENDING) onInvalid();
  };
}
