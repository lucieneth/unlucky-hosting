import type { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import { ApiError } from '../errors.ts';
import type { OpenedFile } from '../files.ts';
import type { Context } from '../http.ts';

export function asAttachment(reply: FastifyReply, name: string): void {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  reply.header('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`);
}

/** Without a type the browser only offers to save the file and never shows it as a page. */
export function sendFile(ctx: Context<unknown>, file: OpenedFile, type?: string): FastifyReply {
  const { reply } = ctx;
  if (!type) asAttachment(reply, file.name);
  reply.type(type ?? 'application/octet-stream').header('content-length', file.size);
  if (file.size === 0) {
    void file.close();
    return reply.send('');
  }
  return reply.send(file.stream());
}

export async function readAll(stream: Readable, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new ApiError(413, 'too-big', 'That file is too big.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
