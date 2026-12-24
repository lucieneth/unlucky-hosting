import net from 'node:net';
import { packet, PacketSplitter, text, uint16, varInt } from '../src/server/packets.ts';

/** How joining ended. A real client would show the message, or connect again after a transfer. */
export type JoinResult =
  | { end: 'message'; message: string; loggedIn: boolean }
  | { end: 'transfer'; host: string; port: number }
  | { end: 'closed'; loggedIn: boolean }
  | { end: 'in' };

export interface JoinOptions {
  port: number;
  protocol: number;
  name?: string;
  /** What the player typed into the server list. */
  host?: string;
  intent?: 'login' | 'transfer';
  /** Called when the player is logged in and waits. */
  onWaiting?: () => void;
}

/** From 26.3 the transfer packet has another number. */
const transferId = (protocol: number) => (protocol >= 777 ? 0x0c : 0x0b);

/** Joins like a Minecraft client without mods or encryption would. */
export async function join(options: JoinOptions): Promise<JoinResult> {
  const { port, protocol, name = 'Tester', host = 'play.example.test', intent = 'login' } = options;
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const splitter = new PacketSplitter(8 * 1024 * 1024);
    let loggedIn = false;
    let keptAlive = false;
    const finish = (result: JoinResult) => {
      resolve(result);
      socket.destroy();
    };
    socket.on('error', reject);
    socket.on('close', () => finish({ end: 'closed', loggedIn }));
    socket.on('connect', () => {
      const greeting = packet(0, varInt(protocol), text(host), uint16(port), varInt(intent === 'login' ? 2 : 3));
      // Until 1.20.1 a byte says whether the player's id follows.
      const playerId = [...(protocol < 764 ? [Buffer.from([1])] : []), Buffer.alloc(16, 7)];
      socket.write(Buffer.concat([greeting, packet(0, text(name), ...playerId)]));
    });
    socket.on('data', (chunk) => {
      for (const { id, body } of splitter.add(chunk)) {
        if (!loggedIn) {
          if (id === 0) return finish({ end: 'message', message: plain(body.text(32_767)), loggedIn });
          if (id !== 2) return finish({ end: 'closed', loggedIn });
          loggedIn = true;
          // Modded clients follow with a lot of their own, right behind.
          socket.write(Buffer.concat([packet(3), packet(2, text('test:hello'), Buffer.alloc(20_000))]));
          continue;
        }
        if (id === 2) return finish({ end: 'message', message: body.bytes(body.left).subarray(3).toString('utf8'), loggedIn });
        if (id === transferId(protocol)) return finish({ end: 'transfer', host: body.text(32_767), port: body.varInt() });
        if (id !== 4) return finish({ end: 'in' });
        socket.write(packet(4, body.bytes(8)));
        if (!keptAlive) options.onWaiting?.();
        keptAlive = true;
      }
    });
  });
}

function plain(message: string): string {
  const parsed = JSON.parse(message) as string | { text?: string };
  return typeof parsed === 'string' ? parsed : (parsed.text ?? message);
}
