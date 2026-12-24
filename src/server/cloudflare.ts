import { z } from 'zod';
import { USER_AGENT } from './version.ts';

const API = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 15_000;
const PAGE = 50;

const Envelope = z.object({
  errors: z.array(z.object({ code: z.number(), message: z.string() })).nullish(),
  result: z.unknown(),
  result_info: z.object({ total_pages: z.number().optional() }).nullish(),
});
const Zone = z.object({ id: z.string(), name: z.string() });
const FoundRecord = z.object({ id: z.string(), name: z.string(), type: z.string(), comment: z.string().nullish() });
export type Zone = z.infer<typeof Zone>;
export type FoundRecord = z.infer<typeof FoundRecord>;

export type DnsRecord =
  | { type: 'A'; name: string; ip: string }
  | { type: 'SRV'; name: string; port: number; target: string };

/**
 * 'token': the token is wrong or may not do this. 'unreachable': worth another try later.
 * 'gone': the record no longer exists. 'refused': Cloudflare does not accept this record.
 */
export type CloudflareProblem = 'token' | 'unreachable' | 'gone' | 'refused';

export class CloudflareError extends Error {
  readonly kind: CloudflareProblem;
  constructor(kind: CloudflareProblem, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** The few calls to Cloudflare that game addresses need. The token never appears in an error or a log. */
export class Cloudflare {
  private readonly token: string;
  constructor(token: string) {
    this.token = token;
  }

  private async call<T>(method: string, path: string, schema: z.ZodType<T>, body?: unknown): Promise<{ result: T; pages: number }> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(API + path, {
        method,
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', 'user-agent': USER_AGENT },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      throw new CloudflareError('unreachable', 'Cloudflare could not be reached.');
    }
    if (response.status === 429 || response.status >= 500) throw new CloudflareError('unreachable', 'Cloudflare is not answering properly right now.');
    let envelope: z.infer<typeof Envelope>;
    try {
      envelope = Envelope.parse(JSON.parse(text));
    } catch {
      throw new CloudflareError('unreachable', 'Cloudflare sent an answer that makes no sense.');
    }
    if (!response.ok) {
      const first = envelope.errors?.[0];
      // 6003 is a token that does not even look like one.
      if (response.status === 401 || response.status === 403 || first?.code === 6003) {
        throw new CloudflareError('token', 'Cloudflare does not accept the API token, or the token is missing a permission.');
      }
      if (response.status === 404) throw new CloudflareError('gone', 'Cloudflare no longer has that record.');
      throw new CloudflareError('refused', `Cloudflare refused it: ${first?.message ?? `error ${response.status}`}`);
    }
    const result = schema.safeParse(envelope.result);
    if (!result.success) throw new CloudflareError('unreachable', 'Cloudflare sent an answer that makes no sense.');
    return { result: result.data, pages: envelope.result_info?.total_pages ?? 1 };
  }

  async zones(): Promise<Zone[]> {
    const zones: Zone[] = [];
    for (let page = 1; ; page++) {
      const { result, pages } = await this.call('GET', `/zones?status=active&per_page=${PAGE}&page=${page}`, z.array(Zone));
      zones.push(...result.map(({ id, name }) => ({ id, name })));
      if (page >= pages) return zones;
    }
  }

  async recordsNamed(zoneId: string, name: string): Promise<FoundRecord[]> {
    const query = new URLSearchParams({ 'name.exact': name, per_page: '100' });
    const { result } = await this.call('GET', `/zones/${zoneId}/dns_records?${query}`, z.array(FoundRecord));
    return result.filter((record) => record.name.toLowerCase() === name);
  }

  async create(zoneId: string, record: DnsRecord, comment: string): Promise<string> {
    return (await this.call('POST', `/zones/${zoneId}/dns_records`, z.object({ id: z.string() }), toBody(record, comment))).result.id;
  }

  async change(zoneId: string, id: string, record: DnsRecord, comment: string): Promise<void> {
    await this.call('PATCH', `/zones/${zoneId}/dns_records/${id}`, z.unknown(), toBody(record, comment));
  }

  /** A record that is gone already counts as deleted. */
  async delete(zoneId: string, id: string): Promise<void> {
    try {
      await this.call('DELETE', `/zones/${zoneId}/dns_records/${id}`, z.unknown());
    } catch (error) {
      if (!(error instanceof CloudflareError && error.kind === 'gone')) throw error;
    }
  }
}

function toBody(record: DnsRecord, comment: string): Record<string, unknown> {
  const common = { type: record.type, name: record.name, ttl: 1, comment };
  // Minecraft is not a website, so its traffic can not go through Cloudflare's proxy.
  if (record.type === 'A') return { ...common, content: record.ip, proxied: false };
  return { ...common, data: { priority: 0, weight: 5, port: record.port, target: record.target } };
}
