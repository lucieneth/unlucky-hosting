import net from 'node:net';

export interface PingResult {
  online: number;
  max: number;
  /** Servers list only some of the names when many people are online. */
  names: string[];
}

function varInt(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value >>> 0;
  do {
    bytes.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>>= 7;
  } while (rest !== 0);
  return Buffer.from(bytes);
}

/** Returns the value and the position after it, or null when more bytes are needed. */
function readVarInt(data: Buffer, start: number): { value: number; end: number } | null {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    const byte = data[start + index];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) return { value: value >>> 0, end: start + index + 1 };
  }
  throw new Error('Invalid length.');
}

const packet = (...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([varInt(body.length), body]);
};
const text = (value: string) => {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([varInt(bytes.length), bytes]);
};

const MAX_ANSWER = 2 * 1024 * 1024;

/** Server List Ping, the same question the multiplayer screen asks. Joining nobody and waking nothing. */
export async function pingServer(host: string, port: number, timeoutMs = 5000): Promise<PingResult> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let received = Buffer.alloc(0);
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
      const portBytes = Buffer.alloc(2);
      portBytes.writeUInt16BE(port);
      // Protocol -1 means "just asking".
      socket.write(Buffer.concat([packet(varInt(0), varInt(-1), text(host), portBytes, varInt(1)), packet(varInt(0))]));
    });
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      try {
        if (received.length > MAX_ANSWER) throw new Error('The answer is too long.');
        const length = readVarInt(received, 0);
        if (!length || received.length < length.end + length.value) return;
        const id = readVarInt(received, length.end)!;
        const size = readVarInt(received, id.end)!;
        const answer = JSON.parse(received.toString('utf8', size.end, size.end + size.value)) as {
          players?: { online?: number; max?: number; sample?: { name?: string }[] };
        };
        finish(null, {
          online: Math.max(0, Math.trunc(answer.players?.online ?? 0)),
          max: Math.max(0, Math.trunc(answer.players?.max ?? 0)),
          names: (answer.players?.sample ?? []).map((entry) => entry.name ?? '').filter((name) => /^[^\s§]{1,32}$/.test(name)),
        });
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}
