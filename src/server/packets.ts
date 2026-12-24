/** The few pieces of the Minecraft protocol the app speaks: asking for a status, and answering for a sleeping server. */

export function varInt(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value >>> 0;
  do {
    bytes.push((rest & 0x7f) | (rest > 0x7f ? 0x80 : 0));
    rest >>>= 7;
  } while (rest !== 0);
  return Buffer.from(bytes);
}

/** Returns the value and the position after it, or null when more bytes are needed. */
export function readVarInt(data: Buffer, start: number): { value: number; end: number } | null {
  let value = 0;
  for (let index = 0; index < 5; index++) {
    const byte = data[start + index];
    if (byte === undefined) return null;
    value |= (byte & 0x7f) << (7 * index);
    if ((byte & 0x80) === 0) return { value: value >>> 0, end: start + index + 1 };
  }
  throw new Error('Invalid length.');
}

export function text(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([varInt(bytes.length), bytes]);
}

export function uint16(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

/** Puts the length in front, as every packet needs. */
export function packet(id: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat([varInt(id), ...parts]);
  return Buffer.concat([varInt(body.length), body]);
}

export interface Packet {
  id: number;
  body: PacketReader;
}

/** Reads the fields of one packet. A packet that ends too early is an error. */
export class PacketReader {
  private readonly data: Buffer;
  private position = 0;

  constructor(data: Buffer) {
    this.data = data;
  }

  get left(): number {
    return this.data.length - this.position;
  }

  varInt(): number {
    const read = readVarInt(this.data, this.position);
    if (!read) throw new Error('The packet is too short.');
    this.position = read.end;
    return read.value;
  }

  bytes(length: number): Buffer {
    if (length > this.left) throw new Error('The packet is too short.');
    this.position += length;
    return this.data.subarray(this.position - length, this.position);
  }

  text(maxCharacters: number): string {
    const length = this.varInt();
    if (length > maxCharacters * 4) throw new Error('The text is too long.');
    const value = this.bytes(length).toString('utf8');
    if (value.length > maxCharacters) throw new Error('The text is too long.');
    return value;
  }

  uint16(): number {
    return this.bytes(2).readUInt16BE();
  }
}

/** Cuts a stream of bytes into packets. */
export class PacketSplitter {
  private received: Buffer = Buffer.alloc(0);
  private readonly maxLength: number;

  constructor(maxLength: number) {
    this.maxLength = maxLength;
  }

  *add(chunk: Buffer): Generator<Packet> {
    this.received = this.received.length ? Buffer.concat([this.received, chunk]) : chunk;
    for (;;) {
      const length = readVarInt(this.received, 0);
      if (!length) return;
      if (length.value === 0 || length.value > this.maxLength) throw new Error('Invalid packet length.');
      const end = length.end + length.value;
      if (this.received.length < end) return;
      const body = new PacketReader(this.received.subarray(length.end, end));
      this.received = this.received.subarray(end);
      yield { id: body.varInt(), body };
    }
  }
}
