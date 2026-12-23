import { useEffect, useState } from 'react';
import type { AuditEntry } from '../../shared/api.ts';
import { attempt } from '../components/toasts.tsx';
import { Button, Card, Field, LoadState, PageTitle, Select } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { useLoad, useTitle } from '../lib/hooks.ts';
import { useLive } from '../lib/live.ts';

const PAGE = 100;

export default function HistoryPage() {
  useTitle('History');
  const { servers } = useLive();
  const [serverId, setServerId] = useState('');
  const path = `/audit${serverId ? `?serverId=${encodeURIComponent(serverId)}` : ''}`;
  const { data, error, reload } = useLoad<AuditEntry[]>(path);
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [isEnd, setIsEnd] = useState(false);
  useEffect(() => {
    setOlder([]);
    setIsEnd(false);
  }, [path]);

  const entries = [...(data ?? []), ...older];
  const more = async () => {
    const next = await api.get<AuditEntry[]>(`${path}${serverId ? '&' : '?'}before=${entries.at(-1)!.id}`);
    setOlder([...older, ...next]);
    setIsEnd(next.length < PAGE);
  };
  return (
    <>
      <PageTitle>History</PageTitle>
      <div className="mb-4 max-w-xs">
        <Field label="Server">
          {(props) => (
            <Select {...props} value={serverId} onChange={(event) => setServerId(event.target.value)}>
              <option value="">Everything</option>
              {servers?.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : (
        <Card className="px-4 py-1 sm:px-5">
          {entries.length === 0 && <p className="py-3 text-muted">Nothing has happened yet.</p>}
          <ul className="divide-y divide-line/60">
            {entries.map((entry) => (
              <li key={entry.id} className="grid gap-x-4 py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)]">
                <time className="text-sm text-muted sm:pt-0.5" dateTime={new Date(entry.at).toISOString()}>
                  {formatDate(entry.at)}
                </time>
                <p className="min-w-0 break-words">
                  <span className="font-bold">{entry.userName}</span>
                  {entry.serverName && <span className="text-muted"> · {entry.serverName}</span>}
                  <span className="block">{entry.summary}</span>
                </p>
              </li>
            ))}
          </ul>
          {data.length >= PAGE && !isEnd && (
            <div className="border-t border-line/60 py-3">
              <Button onClick={() => void attempt(more())}>Show older</Button>
            </div>
          )}
        </Card>
      )}
    </>
  );
}
