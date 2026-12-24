import { DnsConnectBody, DnsDisconnectBody, DnsOptionsBody, DnsStatus, DnsTokenBody, DnsZone, ServerDns, ServerDnsBody } from '../../shared/api.ts';
import type { Api } from '../http.ts';
import { record, type Services } from '../services.ts';

/** Addresses of servers in Cloudflare. */
export function dnsRoutes(api: Api, services: Services): void {
  const { dns } = services;
  api.route({ method: 'GET', path: '/dns', access: 'admin', summary: 'The connection to Cloudflare and the address of every server', response: DnsStatus }, () => dns.status());
  api.route({ method: 'POST', path: '/dns/zones', access: 'admin', summary: 'The domains an API token can see. Nothing is saved', body: DnsTokenBody, response: DnsZone.array() }, (ctx) =>
    dns.zones(ctx.body.token),
  );
  api.route({ method: 'POST', path: '/dns/connect', access: 'admin', summary: 'Connect a domain in Cloudflare, or replace its API token', body: DnsConnectBody, response: DnsStatus }, async (ctx) => {
    const zone = await dns.connect(ctx.body.token, ctx.body.zoneId);
    record(services, ctx.user, null, 'dns.connect', `Connected ${zone} in Cloudflare`);
    return dns.status();
  });
  api.route({ method: 'POST', path: '/dns/disconnect', access: 'admin', summary: 'Disconnect Cloudflare', body: DnsDisconnectBody, response: DnsStatus }, async (ctx) => {
    const zone = await dns.disconnect(ctx.body.removeRecords);
    record(services, ctx.user, null, 'dns.disconnect', `Disconnected ${zone} from Cloudflare and ${ctx.body.removeRecords ? 'removed' : 'kept'} its records`);
    return dns.status();
  });
  api.route({ method: 'PUT', path: '/dns', access: 'admin', summary: 'Change the addresses of this machine and what new servers get', body: DnsOptionsBody, response: DnsStatus }, async (ctx) => {
    await dns.setOptions(ctx.body);
    record(services, ctx.user, null, 'dns.options', 'Changed the DNS settings');
    return dns.status();
  });
  api.route({ method: 'POST', path: '/dns/sync', access: 'admin', summary: 'Write all records to Cloudflare again now', response: DnsStatus }, async () => {
    await dns.sync(true);
    return dns.status();
  });
  api.route({ method: 'GET', path: '/servers/:id/dns', access: 'server-admin', summary: 'The address of this server', response: ServerDns }, (ctx) => dns.server(ctx.serverId));
  api.route({ method: 'PUT', path: '/servers/:id/dns', access: 'server-admin', summary: 'Change the address of this server', body: ServerDnsBody, response: ServerDns }, async (ctx) => {
    const summary = await dns.setServer(ctx.serverId, ctx.body);
    if (summary) record(services, ctx.user, ctx.serverId, 'dns.server', summary);
    return dns.server(ctx.serverId);
  });
}
