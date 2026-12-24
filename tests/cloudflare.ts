interface FakeRecord {
  id: string;
  type: string;
  name: string;
  content?: string;
  data?: { port: number; target: string };
  proxied?: boolean;
  comment?: string;
}

export const TOKEN = 'test-token-that-only-works-here';
export const ZONE_ID = '0123456789abcdef0123456789abcdef';

/** Plays Cloudflare and the service that tells the public address. */
export class FakeCloudflare {
  records: FakeRecord[] = [];
  publicIp = '203.0.113.7';
  isDown = false;
  private nextId = 1;

  add(record: Omit<FakeRecord, 'id'>): FakeRecord {
    const added = { ...record, id: `record-${this.nextId++}` };
    this.records.push(added);
    return added;
  }

  /** For example "A smp.example.com 203.0.113.7". */
  list(): string[] {
    return this.records.map(({ type, name, content, data }) => `${type} ${name} ${data ? `${data.port} ${data.target}` : content}`).sort();
  }

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    if (url.host === '1.1.1.1') return new Response(`fl=1\nip=${this.publicIp}\nts=1\n`);
    if (url.host !== 'api.cloudflare.com') throw new Error(`Unexpected request: ${input}`);
    if (this.isDown) throw new TypeError('fetch failed');
    const answer = (result: unknown, status = 200, message = '') =>
      Response.json({ success: status < 400, errors: message ? [{ code: 1, message }] : [], messages: [], result }, { status });
    if ((init.headers as Record<string, string>)['authorization'] !== `Bearer ${TOKEN}`) return answer(null, 403, 'Authentication error');

    const path = url.pathname.replace('/client/v4', '');
    if (path === '/zones') return answer([{ id: ZONE_ID, name: 'example.com' }]);
    const id = path.split('/')[4];
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (init.method === 'GET') return answer(this.records.filter((record) => record.name === url.searchParams.get('name.exact')));
    if (init.method === 'POST') return answer(this.add(body));
    const record = this.records.find((one) => one.id === id);
    if (!record) return answer(null, 404, 'Record does not exist.');
    if (init.method === 'PATCH') return answer(Object.assign(record, body));
    this.records = this.records.filter((one) => one !== record);
    return Response.json({ result: { id } });
  };
}
