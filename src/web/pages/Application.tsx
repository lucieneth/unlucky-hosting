import { CloudDownload, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import type { SystemInfo, UpdateStatus } from '../../shared/api.ts';
import { ConfirmDialog } from '../components/dialog.tsx';
import { Button, LoadState, Notice, PageTitle, Section } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { formatDate, formatMemory } from '../lib/format.ts';
import { useAction, useLoad, useTitle } from '../lib/hooks.ts';
import { useJobEnd } from '../lib/live.ts';

const short = (version: string | null) => (version ? version.slice(0, 7) : 'unknown');

export default function ApplicationPage() {
  useTitle('Application');
  const { data, error, reload, set } = useLoad<UpdateStatus>('/update');
  const system = useLoad<SystemInfo>('/system');
  const check = useAction();
  const [asking, setAsking] = useState(false);
  const [updating, setUpdating] = useState(false);
  useJobEnd(null, (job) => {
    if (job.kind !== 'app-update') return;
    setUpdating(false);
    // The page itself is part of the application, so it has to be loaded again too.
    if (job.status === 'done') location.reload();
    else void reload();
  });

  const checkButton = (
    <Button icon={RefreshCw} busy={check.busy} onClick={() => void check.run(async () => set(await api.post<UpdateStatus>('/update/check')))}>
      Check now
    </Button>
  );
  return (
    <>
      <PageTitle>Application</PageTitle>
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : (
        <div className="flex flex-col gap-4">
          {data.supervisorOutdated && <Notice kind="info">Part of the last update waits for a restart of the app in TrueNAS. Nothing is broken, do it when no one is playing. All servers stop and start again.</Notice>}
          {(data.error ?? check.error) && <Notice kind="bad">{data.error ?? check.error}</Notice>}
          <Section title={data.available ? 'A new version is ready' : 'Version'} action={data.supported ? checkButton : undefined}>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted">Running now</dt>
              <dd className="font-mono">{short(data.current)}</dd>
              {data.available && (
                <>
                  <dt className="text-muted">Available</dt>
                  <dd className="font-mono">{short(data.available)}</dd>
                </>
              )}
              <dt className="text-muted">Last check</dt>
              <dd>{data.checkedAt ? formatDate(data.checkedAt) : 'Not yet'}</dd>
              {system.data && (
                <>
                  <dt className="text-muted">Memory of the NAS</dt>
                  <dd>
                    {formatMemory(system.data.memoryAvailableMb)} free of {formatMemory(system.data.memoryTotalMb)}
                  </dd>
                </>
              )}
            </dl>
            {!data.supported && <p className="mt-3 text-muted">This copy was started by hand, so it can't update itself.</p>}
            {data.available && (
              <>
                <h3 className="mt-5 mb-2 font-bold">What changes</h3>
                <ul className="flex flex-col gap-1.5">
                  {data.changes.map((change) => (
                    <li key={change.sha} className="grid gap-x-3 sm:grid-cols-[4.5rem_minmax(0,1fr)]">
                      <span className="font-mono text-sm text-muted">{short(change.sha)}</span>
                      <span className="break-words">{change.summary}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-5">
                  <Button look="main" icon={CloudDownload} busy={updating} onClick={() => setAsking(true)}>
                    {updating ? 'Updating…' : 'Update'}
                  </Button>
                </div>
              </>
            )}
          </Section>
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title="Update the application?"
          confirm="Update"
          onConfirm={async () => {
            await api.post('/update');
            setUpdating(true);
          }}
          onClose={() => setAsking(false)}
        >
          <p>Servers keep running. The new version is built and tried out first, then this page is gone for a few seconds.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
