import { packet, text, varInt } from './packets.ts';

/**
 * How to let a player wait for a server that is waking up, for every protocol where that works.
 *
 * The numbers and layouts come from the data reports of the official servers, not from guesses. The packets that are
 * the same everywhere are in the constants below. A protocol that is missing here gets a message to join again instead.
 */
interface WaitingFormat {
  /** The first Minecraft version with this protocol comes first. */
  versions: string[];
  /** What follows the profile in "login finished". */
  loginFinished: 'strict-errors' | 'profile' | 'session' | 'session-options';
  transferId: number;
  /** From 26.4 a list of properties follows the port. */
  transferProperties: boolean;
}

export const LOGIN = { disconnect: 0x00, finished: 0x02, start: 0x00, acknowledged: 0x03 };
export const CONFIGURATION = { disconnect: 0x02, keepAlive: 0x04 };

const FORMATS = new Map<number, WaitingFormat>([
  [766, { versions: ['1.20.5', '1.20.6'], loginFinished: 'strict-errors', transferId: 0x0b, transferProperties: false }],
  [767, { versions: ['1.21', '1.21.1'], loginFinished: 'strict-errors', transferId: 0x0b, transferProperties: false }],
  [768, { versions: ['1.21.2', '1.21.3'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [769, { versions: ['1.21.4'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [770, { versions: ['1.21.5'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [771, { versions: ['1.21.6'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [772, { versions: ['1.21.7', '1.21.8'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [773, { versions: ['1.21.9', '1.21.10'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [774, { versions: ['1.21.11'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [775, { versions: ['26.1', '26.1.1', '26.1.2'], loginFinished: 'profile', transferId: 0x0b, transferProperties: false }],
  [776, { versions: ['26.2'], loginFinished: 'session', transferId: 0x0b, transferProperties: false }],
  [777, { versions: ['26.3'], loginFinished: 'session', transferId: 0x0c, transferProperties: false }],
  [778, { versions: ['26.4'], loginFinished: 'session-options', transferId: 0x0c, transferProperties: true }],
  [779, { versions: ['26.4.1'], loginFinished: 'session-options', transferId: 0x0c, transferProperties: true }],
]);

const EMPTY_UUID = Buffer.alloc(16);

export function canWait(protocol: number): boolean {
  return FORMATS.has(protocol);
}

/** The protocol of a Minecraft version, when it is one of those above. */
export function protocolOf(mcVersion: string): number | null {
  for (const [protocol, format] of FORMATS) if (format.versions.includes(mcVersion)) return protocol;
  return null;
}

function formatOf(protocol: number): WaitingFormat {
  const format = FORMATS.get(protocol);
  if (!format) throw new Error(`Protocol ${protocol} is not known.`);
  return format;
}

export function loginFinished(protocol: number, uuid: Buffer, name: string): Buffer {
  const { loginFinished: layout } = formatOf(protocol);
  const parts = [uuid, text(name), varInt(0)];
  // "Strict errors" is off, a modded client may meet something it does not know.
  if (layout === 'strict-errors') parts.push(Buffer.from([0]));
  if (layout === 'session' || layout === 'session-options') parts.push(EMPTY_UUID);
  if (layout === 'session-options') parts.push(Buffer.from([0]));
  return packet(LOGIN.finished, ...parts);
}

export function transfer(protocol: number, host: string, port: number): Buffer {
  const format = formatOf(protocol);
  const parts = [text(host), varInt(port)];
  if (format.transferProperties) parts.push(varInt(0));
  return packet(format.transferId, ...parts);
}

export function loginDisconnect(message: string): Buffer {
  return packet(LOGIN.disconnect, text(JSON.stringify({ text: message })));
}

/** After login, messages are sent as NBT: a lone string tag is plain text. */
export function configurationDisconnect(message: string): Buffer {
  const bytes = Buffer.from(message.replace(/[\0\ud800-\udfff]/g, '?'), 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return packet(CONFIGURATION.disconnect, Buffer.from([8]), length, bytes);
}

export function keepAlive(id: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigInt64BE(id);
  return packet(CONFIGURATION.keepAlive, bytes);
}

/** Modded clients add their loader after a zero, and from 26.4 clients may add parameters after a question mark. */
export function bareHost(host: string): string {
  return host.split(/[\0?]/, 1)[0]!;
}
