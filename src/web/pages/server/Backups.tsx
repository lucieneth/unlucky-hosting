import { Archive, ArchiveRestore } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Backup, BackupOverview, Server } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Button, Card, Chip, Field, LoadState, Notice, Section, Select, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { formatBytes, formatDate, plural } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';
import { useJobEnd } from '../../lib/live.ts';
import { ScheduleList } from './Schedules.tsx';

const REASONS: Record<Backup['reason'], string> = {
  schedule: 'Scheduled',
  manual: 'Manual',
  'before-restore': 'Before a restore',
  'before-delete': 'Before deleting',
};

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Card className="px-4 py-3">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="font-bold">{children}</dd>
    </Card>
  );
}

function BackupDialog({ server, onClose }: { server: Server; onClose: () => void }) {
  const [note, setNote] = useState('');
  return (
    <ConfirmDialog
      title="Back up now"
      confirm="Back up"
      onConfirm={() => api.post(serverPath(server.id, '/backups'), { note: note.trim() })}
      onClose={onClose}
    >
      <p>{server.processState === 'running' ? 'Players can keep playing.' : 'The server stays off.'} Waking up the backup disk can take about 10 seconds.</p>
      <div className="text-ink">
        <Field label="Note (optional)">
          {(props) => <TextInput {...props} placeholder="Before the new nether" maxLength={200} value={note} onChange={(event) => setNote(event.target.value)} />}
        </Field>
      </div>
    </ConfirmDialog>
  );
}

function LimitDialog({ server, keep, onDone, onClose }: { server: Server; keep: number | null; onDone: () => Promise<void>; onClose: () => void }) {
  const [kind, setKind] = useState<'usual' | 'newest'>(keep === null ? 'usual' : 'newest');
  const [count, setCount] = useState(String(keep ?? 10));
  return (
    <ConfirmDialog
      title="How many backups to keep"
      confirm="Save"
      onConfirm={async () => {
        await api.put(serverPath(server.id, '/backups/limit'), { keep: kind === 'usual' ? null : Number(count) });
        await onDone();
      }}
      onClose={onClose}
    >
      <div className="flex flex-col gap-4 text-ink">
        <Field label="Keep">
          {(props) => (
            <Select {...props} value={kind} onChange={(event) => setKind(event.target.value as 'usual' | 'newest')}>
              <option value="usual">7 daily and 4 weekly</option>
              <option value="newest">Only the newest</option>
            </Select>
          )}
        </Field>
        {kind === 'newest' && (
          <Field label="Number of backups">{(props) => <TextInput {...props} type="number" min={1} max={500} required value={count} onChange={(event) => setCount(event.target.value)} />}</Field>
        )}
      </div>
      <p>Older automatic backups are deleted for good after the next automatic backup. Manual backups always stay.</p>
    </ConfirmDialog>
  );
}

function RestoreDialog({ server, backup, onClose }: { server: Server; backup: Backup; onClose: () => void }) {
  const [scope, setScope] = useState<'world' | 'server'>('world');
  const isOn = server.processState !== 'stopped' && server.processState !== 'crashed';
  return (
    <ConfirmDialog
      title={`Restore ${formatDate(backup.createdAt)}?`}
      confirm="Restore"
      onConfirm={() => api.post(serverPath(server.id, `/backups/${encodeURIComponent(backup.id)}/restore`), { scope })}
      onClose={onClose}
    >
      <div className="text-ink">
        <Field label="What to restore">
          {(props) => (
            <Select {...props} value={scope} onChange={(event) => setScope(event.target.value as 'world' | 'server')}>
              <option value="world">Only the world</option>
              <option value="server">The whole server, with mods and settings</option>
            </Select>
          )}
        </Field>
      </div>
      <p>
        {isOn ? 'The server stops and starts again when it is done. ' : ''}
        The current state is backed up first, so you can go back.
      </p>
    </ConfirmDialog>
  );
}

export default function BackupsTab({ server }: { server: Server }) {
  const { data, error, reload } = useLoad<BackupOverview>(serverPath(server.id, '/backups'));
  const [dialog, setDialog] = useState<'new' | 'limit' | Backup | null>(null);
  useJobEnd(server.id, () => void reload());

  if (!data) return <LoadState error={error} reload={reload} />;
  const { storage } = data;
  return (
    <div className="flex flex-col gap-4">
      {data.error && <Notice kind="bad">{data.error}</Notice>}
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Last successful backup">{data.lastSuccessAt ? formatDate(data.lastSuccessAt) : 'None yet'}</Fact>
        <Fact label="Last check">{data.lastCheckedAt ? <>{formatDate(data.lastCheckedAt)}{data.unchanged && <span className="block text-sm font-normal text-muted">No changes since last backup</span>}</> : 'None yet'}</Fact>
        <Fact label="All backups of all servers">{storage.repositoryBytes === null ? 'Not known yet' : formatBytes(storage.repositoryBytes)}</Fact>
        <Fact label="Free on the backup disk">{storage.freeBytes === null ? 'Not known yet' : formatBytes(storage.freeBytes)}</Fact>
      </dl>
      <ScheduleList
        server={server}
        only="backup"
        title="Automatic backups"
        add="Add a time"
        empty="This server is not backed up automatically."
        footer={
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p>
              Keeps <strong>{data.keep === null ? '7 daily and 4 weekly' : `the newest ${data.keep}`}</strong>. Manual backups always stay.
            </p>
            <Button small onClick={() => setDialog('limit')}>
              Change limit
            </Button>
          </div>
        }
      />
      <Section
        title="Backups"
        hint="Logs, crash reports and caches are left out."
        action={
          <Button icon={Archive} disabled={server.job !== null} onClick={() => setDialog('new')}>
            Back up now
          </Button>
        }
      >
        {data.backups.length === 0 ? (
          <p className="text-muted">There are no backups yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {data.backups.map((backup) => (
              <li key={backup.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-page/50 p-3">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="flex flex-wrap items-center gap-2 font-bold">
                    {formatDate(backup.createdAt)} <Chip className="py-0">{REASONS[backup.reason]}</Chip>
                  </p>
                  {backup.note && <p className="break-words">{backup.note}</p>}
                  <p className="text-sm text-muted">
                    {formatBytes(backup.totalBytes)}, {formatBytes(backup.addedBytes)} of it new
                    {backup.mcVersion && ` · Minecraft ${backup.mcVersion}`}
                  </p>
                </div>
                <Button small icon={ArchiveRestore} disabled={server.job !== null} aria-label={`Restore the backup from ${formatDate(backup.createdAt)}`} onClick={() => setDialog(backup)}>
                  Restore
                </Button>
              </li>
            ))}
          </ul>
        )}
        {data.backups.length > 0 && <p className="mt-3 text-sm text-muted">{plural(data.backups.length, 'backup')}</p>}
      </Section>
      {dialog === 'new' && <BackupDialog server={server} onClose={() => setDialog(null)} />}
      {dialog === 'limit' && <LimitDialog server={server} keep={data.keep} onDone={reload} onClose={() => setDialog(null)} />}
      {dialog && typeof dialog !== 'string' && <RestoreDialog server={server} backup={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}
