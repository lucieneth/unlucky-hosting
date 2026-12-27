import { ArrowRight, Plus } from 'lucide-react';
import type { ComponentProps } from 'react';
import { Link } from 'react-router';
import type { PortOverview, PortRow } from '../../shared/api.ts';
import { attempt } from '../components/toasts.tsx';
import { Button, Chip, cx, LoadState, Notice, PageTitle, Section, Select } from '../components/ui.tsx';
import { api, serverPath } from '../lib/api.ts';
import { useLoad, useTitle } from '../lib/hooks.ts';

export const PORT_PURPOSE = { game: 'Game', voice: 'Voice chat', map: 'Map', other: 'Other' } as const;

const STATUS: Record<PortRow['status'], { word: string; className: string }> = {
  free: { word: 'Free', className: 'text-muted' },
  'in-use': { word: 'In use', className: 'text-good' },
  reserved: { word: 'Reserved', className: 'text-main' },
  blocked: { word: 'Blocked', className: 'text-warn' },
};

const holder = (row: PortRow) => [row.serverName, row.label ?? (row.purpose && PORT_PURPOSE[row.purpose])].filter(Boolean).join(', ');

/** Taken ports can be seen, but not picked. */
export function PortSelect({ ports, value, own, onChange, ...rest }: { ports: PortOverview; value: number | null; own?: number | null; onChange: (port: number) => void } & Omit<ComponentProps<'select'>, 'value' | 'onChange'>) {
  return (
    <Select {...rest} value={value ?? ''} onChange={(event) => onChange(Number(event.target.value))}>
      {value === null && <option value="">No free port</option>}
      {value !== null && !ports.ports.some((row) => row.port === value) && <option value={value}>{value} (outside the range)</option>}
      {ports.ports.map((row) => (
        <option key={row.port} value={row.port} disabled={row.status !== 'free' && row.port !== own}>
          {row.port}
          {row.port === own ? ' (current)' : row.status !== 'free' ? ` (${[STATUS[row.status].word, holder(row)].filter(Boolean).join(': ')})` : ''}
        </option>
      ))}
    </Select>
  );
}

/** For a port that a server opened on its own. */
export function RegisterPortButton({ row, serverId, reload }: { row: PortRow; serverId: string; reload: () => Promise<unknown> }) {
  const purpose = row.purpose === 'game' || !row.purpose ? 'other' : row.purpose;
  const register = () => api.post(serverPath(serverId, '/ports'), { port: row.port, purpose, label: row.label ?? PORT_PURPOSE[purpose] }).then(reload);
  return (
    <Button small icon={Plus} aria-label={`Register port ${row.port}`} onClick={() => void attempt(register(), 'Registered.')}>
      Register
    </Button>
  );
}

function Row({ row, reload }: { row: PortRow; reload: () => Promise<void> }) {
  const canBlock = row.status === 'free' || row.status === 'blocked';
  return (
    <tr className="border-t border-line/60">
      <td className="py-2 pr-3 font-mono">{row.port}</td>
      <td className={cx('py-2 pr-3 font-bold whitespace-nowrap', STATUS[row.status].className)}>{STATUS[row.status].word}</td>
      <td className="w-full py-2 pr-3">
        <div className="flex flex-wrap items-center gap-x-1.5">
          {row.serverId ? (
            <Link to={`/servers/${encodeURIComponent(row.serverId)}/settings/network`} className="font-semibold hover:text-main">
              {row.serverName}
            </Link>
          ) : (
            row.serverName
          )}
          {(row.label || row.purpose) && <span className="text-muted">{row.label ?? PORT_PURPOSE[row.purpose!]}</span>}
          {row.protocols.length > 0 && <Chip className="py-0">{row.protocols.map((protocol) => protocol.toUpperCase()).join(' + ')}</Chip>}
        </div>
        {row.unregistered && <span className="block text-sm text-warn">Not registered yet</span>}
      </td>
      <td className="py-1 text-right">
        {canBlock && (
          <Button small look="quiet" aria-label={`${row.status === 'free' ? 'Block' : 'Unblock'} port ${row.port}`} onClick={() => void attempt(api.put(`/ports/${row.port}`, { blocked: row.status === 'free' }).then(reload))}>
            {row.status === 'free' ? 'Block' : 'Unblock'}
          </Button>
        )}
        {row.unregistered && row.serverId && <RegisterPortButton row={row} serverId={row.serverId} reload={reload} />}
      </td>
    </tr>
  );
}

export default function PortsPage() {
  useTitle('Ports');
  const { data, error, reload } = useLoad<PortOverview>('/ports', 15_000);
  return (
    <>
      <PageTitle>Ports</PageTitle>
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : (
        <div className="flex flex-col gap-4">
          {data.unreachable.map((entry) => (
            <Notice
              key={`${entry.serverId}-${entry.port}`}
              kind="warn"
              action={
                entry.canMove &&
                entry.suggestedPort !== null && (
                  <Button small icon={ArrowRight} onClick={() => void attempt(api.post(serverPath(entry.serverId, '/ports/move'), { from: entry.port, to: entry.suggestedPort }).then(reload), `Moved to ${entry.suggestedPort}.`)}>
                    Move to {entry.suggestedPort}
                  </Button>
                )
              }
            >
              {entry.message}
            </Notice>
          ))}
          <Section title={`${data.min} to ${data.max}`} hint="Only these ports can be reached from outside. The range is set in the compose file, the README says how to change it.">
            <table className="w-full text-left">
              <thead className="text-sm text-muted">
                <tr>
                  <th className="pb-2 font-semibold">Port</th>
                  <th className="pb-2 font-semibold">State</th>
                  <th className="pb-2 font-semibold">Used by</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.ports.map((row) => (
                  <Row key={row.port} row={row} reload={reload} />
                ))}
              </tbody>
            </table>
          </Section>
        </div>
      )}
    </>
  );
}
