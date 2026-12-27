import { CloudDownload, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { SystemInfo, UpdateStatus } from '../../shared/api.ts';
import { ConfirmDialog } from '../components/dialog.tsx';
import { Button, LoadState, Notice, PageTitle, Progress, Section } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { formatDate, formatMemory } from '../lib/format.ts';
import { useAction, useLoad, useTitle } from '../lib/hooks.ts';
import { live, useLive } from '../lib/live.ts';

const short = (version: string | null) => (version ? version.slice(0, 7) : 'unknown');

/** The application is gone for a moment while it switches to the new version. */
async function untilReplaced(before: string | null): Promise<void> {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; ) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    const now = await api.get<UpdateStatus>('/update').catch(() => null);
    if (now && now.current !== before) return;
  }
}

export default function ApplicationPage() {
  useTitle('Application');
  const { data, error, reload, set } = useLoad<UpdateStatus>('/update');
  const system = useLoad<SystemInfo>('/system');
  const check = useAction();
  const [asking, setAsking] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const { jobs } = useLive();
  const jobId = started ?? data?.job?.id ?? null;
  const progress = jobId ? (jobs.get(jobId)?.message ?? data?.job?.message ?? 'Starting') : null;
  const current = data?.current ?? null;
  const show = (version: string | null) => (data?.image ? (version ?? 'unknown') : short(version));

  useEffect(() => {
    if (!jobId) return;
    let isGone = false;
    void live.finished(jobId).then(async (job) => {
      // A message at the end means that the rest waits for a restart of the container.
      if (job.status === 'done' && !job.message) {
        await untilReplaced(current);
        // The page itself is part of the application, so it has to be loaded again too.
        if (!isGone) location.reload();
        return;
      }
      if (isGone) return;
      setProblem(job.error);
      setStarted(null);
      await reload();
    });
    return () => {
      isGone = true;
    };
    // Only the job matters here: one update is followed from start to end.
  }, [jobId]);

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
          {data.supervisorOutdated && <Notice kind="info">Part of the last update waits for a restart of the container. Nothing is broken, do it when no one is playing. All servers stop and start again.</Notice>}
          {problem && <Notice kind="bad">{problem}</Notice>}
          {(data.error ?? check.error) && <Notice kind="bad">{data.error ?? check.error}</Notice>}
          <Section title={data.available ? 'A new version is ready' : 'Version'} action={data.supported || data.image ? checkButton : undefined}>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted">Running now</dt>
              <dd className="font-mono">{show(data.current)}</dd>
              {data.available && (
                <>
                  <dt className="text-muted">Available</dt>
                  <dd className="font-mono">{show(data.available)}</dd>
                </>
              )}
              <dt className="text-muted">Last check</dt>
              <dd>{data.checkedAt ? formatDate(data.checkedAt) : 'Not yet'}</dd>
              {system.data && (
                <>
                  <dt className="text-muted">Memory of this machine</dt>
                  <dd>
                    {formatMemory(system.data.memoryAvailableMb)} free of {formatMemory(system.data.memoryTotalMb)}
                  </dd>
                </>
              )}
            </dl>
            {!data.supported && !data.image && <p className="mt-3 text-muted">This copy was started by hand, so it can't update itself.</p>}
            {data.available && (
              <>
                <h3 className="mt-5 mb-2 font-bold">What changes</h3>
                <ul className="flex flex-col gap-1.5">
                  {data.changes.map((change) => (
                    <li key={change.sha} className="grid gap-x-3 sm:grid-cols-[4.5rem_minmax(0,1fr)]">
                      <span className="font-mono text-sm text-muted">{show(change.sha)}</span>
                      <span className="break-words">{change.summary}</span>
                    </li>
                  ))}
                </ul>
                {data.image && (
                  <p className="mt-5 text-muted">
                    To update, download the new image and start the container again, for example with <code className="font-mono">docker compose pull</code> and{' '}
                    <code className="font-mono">docker compose up -d</code>. All servers save their worlds and stop, and those that were running start again.
                  </p>
                )}
                {data.supported && progress === null && (
                  <div className="mt-5">
                    <Button look="main" icon={CloudDownload} onClick={() => setAsking(true)}>
                      Update
                    </Button>
                  </div>
                )}
              </>
            )}
            {progress !== null && (
              <div className="mt-5 flex flex-col gap-2" role="status">
                <span className="font-bold">Updating: {progress}</span>
                <Progress value={null} label="Updating the application" />
                <span className="text-sm text-muted">This takes a few minutes. Servers keep running and you can leave this page.</span>
              </div>
            )}
          </Section>
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title="Update the application?"
          confirm="Update"
          onConfirm={async () => {
            setProblem(null);
            setStarted((await api.post<{ jobId: string }>('/update')).jobId);
          }}
          onClose={() => setAsking(false)}
        >
          <p>Servers keep running. The new version is built and tried out first, then this page is gone for a few seconds.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
