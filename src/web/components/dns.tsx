import type { DnsAddress, DnsStatus, ServerDns } from '../../shared/api.ts';
import { cx, Select } from './ui.tsx';

export const ADDRESS_NAMES: Record<DnsAddress, string> = { public: 'Public', private: 'Private', tailscale: 'Tailscale' };
export const ADDRESS_HINTS: Record<DnsAddress, string> = {
  public: 'For anyone on the internet. It shows the IP address of your home, and your router must forward the port.',
  private: 'Only for people in your home network.',
  tailscale: 'Only for people in your Tailscale network.',
};

type Ips = Pick<DnsStatus, 'publicIp' | 'privateIp' | 'tailscaleIp'>;

export function AddressSelect({ ips, value, onChange, ...rest }: { ips?: Ips; value: DnsAddress; onChange: (value: DnsAddress) => void; id?: string; 'aria-describedby'?: string }) {
  const ip = { public: ips?.publicIp, private: ips?.privateIp, tailscale: ips?.tailscaleIp };
  return (
    <Select {...rest} value={value} onChange={(event) => onChange(event.target.value as DnsAddress)}>
      {(['public', 'private', 'tailscale'] as const).map((kind) => (
        <option key={kind} value={kind}>
          {ADDRESS_NAMES[kind]}
          {ip[kind] && ` (${ip[kind]})`}
        </option>
      ))}
    </Select>
  );
}

const STATES: Record<ServerDns['state'], { word: string; look: string }> = {
  off: { word: 'Off', look: 'text-muted' },
  waiting: { word: 'Waiting', look: 'text-warn' },
  ready: { word: 'Ready', look: 'text-good' },
  failed: { word: 'Problem', look: 'text-bad' },
};

export function DnsState({ dns }: { dns: ServerDns }) {
  const { word, look } = STATES[dns.state];
  return <span className={cx('text-sm font-bold', look)}>{word}</span>;
}
