import { RefreshCw } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { DnsAddress, DnsStatus, DnsZone } from '../../shared/api.ts';
import { ConfirmDialog } from '../components/dialog.tsx';
import { ADDRESS_HINTS, ADDRESS_NAMES, AddressSelect, DnsState } from '../components/dns.tsx';
import { toast } from '../components/toasts.tsx';
import { Button, Checkbox, Field, LoadState, Notice, PageTitle, Section, Select, Switch, TextInput } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { useAction, useLoad, useTitle } from '../lib/hooks.ts';

const TAILSCALE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const PRIVATE = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
/** When the page is open on the address of this machine, that address does not have to be typed. */
const suggestion = (pattern: RegExp) => (/^[\d.]+$/.test(location.hostname) && pattern.test(location.hostname) ? location.hostname : '');

function ConnectForm({ replacing, onDone, onCancel }: { replacing?: string; onDone: (status: DnsStatus) => void; onCancel?: () => void }) {
  const [token, setToken] = useState('');
  const [zones, setZones] = useState<DnsZone[] | null>(null);
  const [zoneId, setZoneId] = useState('');
  const action = useAction();
  const connect = async (id: string) => {
    onDone(await api.post<DnsStatus>('/dns/connect', { token, zoneId: id }));
    toast.good(replacing ? 'The token is replaced.' : 'Cloudflare is connected.');
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      if (zones) return connect(zoneId);
      const found = await api.post<DnsZone[]>('/dns/zones', { token });
      if (replacing) {
        const same = found.find((zone) => zone.name === replacing);
        if (!same) throw new Error(`This token does not see ${replacing}.`);
        return connect(same.id);
      }
      setZones(found);
      setZoneId(found[0]!.id);
    });
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <ol className="flex list-decimal flex-col gap-1 pl-5 text-muted">
        <li>
          In Cloudflare, open{' '}
          <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noreferrer" className="text-main underline">
            API Tokens
          </a>{' '}
          and create a custom token.
        </li>
        <li>
          Give it two permissions: <b className="text-ink">Zone, DNS, Edit</b> and <b className="text-ink">Zone, Zone, Read</b>.
        </li>
        <li>Under Zone Resources, choose only the domain for your servers.</li>
      </ol>
      <Field label="API token" hint="It is kept on this server and never shown again.">
        {(props) => (
          <TextInput
            {...props}
            type="password"
            autoComplete="off"
            required
            value={token}
            onChange={(event) => {
              setToken(event.target.value);
              setZones(null);
            }}
          />
        )}
      </Field>
      {zones && (
        <Field label="Domain">
          {(props) => (
            <Select {...props} value={zoneId} onChange={(event) => setZoneId(event.target.value)}>
              {zones.map((zone) => (
                <option key={zone.id} value={zone.id}>
                  {zone.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {action.error && <Notice kind="bad">{action.error}</Notice>}
      <div className="flex justify-end gap-2">
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
        <Button type="submit" look="main" busy={action.busy} disabled={token.trim() === ''}>
          {replacing ? 'Replace token' : zones ? 'Connect' : 'Continue'}
        </Button>
      </div>
    </form>
  );
}

function Options({ status, onDone }: { status: DnsStatus; onDone: (status: DnsStatus) => void }) {
  const [privateIp, setPrivateIp] = useState(status.privateIp ?? suggestion(PRIVATE));
  const [tailscaleIp, setTailscaleIp] = useState(status.tailscaleIp ?? suggestion(TAILSCALE));
  const [defaultAddress, setDefaultAddress] = useState<DnsAddress>(status.defaultAddress);
  const [automatic, setAutomatic] = useState(status.automatic);
  const action = useAction();
  const save = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      onDone(await api.put<DnsStatus>('/dns', { privateIp: privateIp.trim() || null, tailscaleIp: tailscaleIp.trim() || null, defaultAddress, automatic }));
      toast.good('Saved.');
    });
  };
  return (
    <Section title="IP addresses" hint="Every server can use a different one of these.">
      <form onSubmit={save} className="flex flex-col gap-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Private IP address" hint="Of this machine in your home network.">
            {(props) => <TextInput {...props} inputMode="decimal" maxLength={15} placeholder="192.168.1.10" value={privateIp} onChange={(event) => setPrivateIp(event.target.value)} />}
          </Field>
          <Field label="Tailscale IP address" hint="Tailscale shows it next to this machine.">
            {(props) => <TextInput {...props} inputMode="decimal" maxLength={15} placeholder="100.101.102.103" value={tailscaleIp} onChange={(event) => setTailscaleIp(event.target.value)} />}
          </Field>
        </div>
        <p>
          Public IP address: <span className="font-mono">{status.publicIp ?? 'not known yet'}</span>
          <span className="block text-sm text-muted">Found by itself. When it changes, the records change too.</span>
        </p>
        <Switch checked={automatic} onChange={setAutomatic} label="Give new servers an address" hint={`A new server called SMP gets smp.${status.zone}. Servers you already have stay as they are.`} />
        <Field label="New servers use" hint={ADDRESS_HINTS[defaultAddress]}>
          {(props) => <AddressSelect {...props} ips={{ publicIp: status.publicIp, privateIp: privateIp || null, tailscaleIp: tailscaleIp || null }} value={defaultAddress} onChange={setDefaultAddress} />}
        </Field>
        {action.error && <Notice kind="bad">{action.error}</Notice>}
        <div className="flex justify-end">
          <Button type="submit" look="main" busy={action.busy}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
}

function DisconnectDialog({ zone, onDone, onClose }: { zone: string; onDone: (status: DnsStatus) => void; onClose: () => void }) {
  const [removeRecords, setRemoveRecords] = useState(true);
  return (
    <ConfirmDialog
      title={`Disconnect ${zone}?`}
      confirm="Disconnect"
      danger
      onConfirm={async () => onDone(await api.post<DnsStatus>('/dns/disconnect', { removeRecords }))}
      onClose={onClose}
    >
      <p>The API token is deleted from this server. Records you made yourself in Cloudflare always stay.</p>
      <Checkbox checked={removeRecords} onChange={(event) => setRemoveRecords(event.target.checked)}>
        Also delete the records of the servers
        <span className="block text-sm text-muted">{removeRecords ? 'Players can no longer use those addresses.' : 'The addresses keep working, but nothing updates them.'}</span>
      </Checkbox>
    </ConfirmDialog>
  );
}

export default function DnsPage() {
  useTitle('Addresses');
  const { data, error, reload, set } = useLoad<DnsStatus>('/dns', 10_000);
  const [replacing, setReplacing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const check = useAction();
  if (!data) return <LoadState error={error} reload={reload} />;
  if (!data.zone) {
    return (
      <>
        <PageTitle>Addresses</PageTitle>
        <Section title="Connect Cloudflare" hint="Servers then get an address like smp.example.com, and players do not have to type a port.">
          <ConnectForm onDone={set} />
        </Section>
      </>
    );
  }
  const checkAgain = () =>
    check.run(async () => {
      set(await api.post<DnsStatus>('/dns/sync'));
    });
  return (
    <>
      <PageTitle
        action={
          <Button icon={RefreshCw} busy={check.busy} onClick={() => void checkAgain()}>
            Check again
          </Button>
        }
      >
        Addresses
      </PageTitle>
      <div className="flex flex-col gap-4">
        {(data.problem ?? check.error) && <Notice kind="bad">{data.problem ?? check.error}</Notice>}
        <Section title="Servers" hint="Choose a server to change its address.">
          {data.servers.length === 0 ? (
            <p className="text-muted">There are no servers yet.</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {data.servers.map(({ id, name, dns }) => (
                <li key={id}>
                  <Link to={`/servers/${encodeURIComponent(id)}/settings/network`} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-page/50 px-3 py-2 hover:bg-raised">
                    <span className="min-w-0 flex-1 basis-48 break-words">
                      <span className="font-bold">{name}</span>
                      <span className="block text-sm break-all text-muted">
                        {dns.enabled ? `${dns.subdomain}.${data.zone} → ${dns.ip ?? 'unknown'} (${ADDRESS_NAMES[dns.address]})` : 'No automatic address'}
                      </span>
                      {dns.problem && dns.problem !== data.problem && <span className="block text-sm text-bad">{dns.problem}</span>}
                    </span>
                    <DnsState dns={dns} />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Options status={data} onDone={set} />
        <Section title="Cloudflare" hint={`Connected to ${data.zone}.`}>
          {replacing ? (
            <ConnectForm
              replacing={data.zone}
              onCancel={() => setReplacing(false)}
              onDone={(status) => {
                set(status);
                setReplacing(false);
              }}
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setReplacing(true)}>Replace token</Button>
              <Button onClick={() => setDisconnecting(true)}>Disconnect</Button>
            </div>
          )}
        </Section>
      </div>
      {disconnecting && <DisconnectDialog zone={data.zone} onDone={set} onClose={() => setDisconnecting(false)} />}
    </>
  );
}
