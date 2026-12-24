import net from 'node:net';
import { LOGIN } from './login-protocol.ts';
import { packet, PacketSplitter, text, uint16, varInt } from './packets.ts';

export interface PingResult {
  online: number;
  max: number;
  /** Servers list only some of the names when many people are online. */
  names: string[];
  /** The whole answer, as the server sent it. */
  status: Record<string, unknown>;
}

const MAX_ANSWER = 2 * 1024 * 1024;

/** Server List Ping, the same question the multiplayer screen asks. Joining nobody and waking nothing. */
export async function pingServer(host: string, port: number, timeoutMs = 5000): Promise<PingResult> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const splitter = new PacketSplitter(MAX_ANSWER);
    const finish = (error: Error | null, result?: PingResult) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => finish(new Error('The server did not answer.')), timeoutMs);
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('The server closed the connection.')));
    socket.on('connect', () => {
      // Protocol -1 means "just asking".
      socket.write(Buffer.concat([packet(0, varInt(-1), text(host), uint16(port), varInt(1)), packet(0)]));
    });
    socket.on('data', (chunk) => {
      try {
        const answered = splitter.add(chunk).next().value;
        if (!answered) return;
        const answer = JSON.parse(answered.body.text(MAX_ANSWER)) as {
          players?: { online?: number; max?: number; sample?: { name?: string }[] };
        } & Record<string, unknown>;
        finish(null, {
          online: Math.max(0, Math.trunc(answer.players?.online ?? 0)),
          max: Math.max(0, Math.trunc(answer.players?.max ?? 0)),
          names: (answer.players?.sample ?? []).map((entry) => entry.name ?? '').filter((name) => /^[^\s§]{1,32}$/.test(name)),
          status: answer,
        });
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

/**
 * Whether the server lets players log in. It begins to join like a player who was sent there, and hangs up at the first answer.
 *
 * Needs the login format of 1.20.2 and newer.
 */
export async function answersLogin(host: string, port: number, protocol: number, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (answered: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answered);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.on('data', () => finish(true));
    socket.on('connect', () => {
      const greeting = packet(0, varInt(protocol), text(host), uint16(port), varInt(3));
      socket.write(Buffer.concat([greeting, packet(LOGIN.start, text('UnluckyHosting'), Buffer.alloc(16))]));
    });
  });
}
