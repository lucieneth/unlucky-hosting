import { CircleArrowUp, MemoryStick, Plus, Server as ServerSymbol, TriangleAlert, Users } from 'lucide-react';
import { Link } from 'react-router';
import type { Job, Server, SystemInfo } from '../../shared/api.ts';
import { ServerActions } from '../components/ServerActions.tsx';
import { ServerIcon } from '../components/ServerIcon.tsx';
import { StateLabel } from '../components/state.tsx';
import { ButtonLink, Card, Chip, Empty, Loading, PageTitle, Progress } from '../components/ui.tsx';
import { addOns, formatMemory, plural, softwareLine } from '../lib/format.ts';
import { useLoad, useTitle } from '../lib/hooks.ts';
import { useLive } from '../lib/live.ts';
import { useMe } from '../lib/session.tsx';

function ServerCard({ server }: { server: Server }) {
  const address = `/servers/${encodeURIComponent(server.id)}`;
  return (
    <Card className="flex flex-col gap-4 p-4">
      <div className="flex items-center gap-3">
        <ServerIcon server={server} />
        <div className="min-w-0 flex-1">
          <h2 className="font-title truncate text-lg">
            <Link to={address} className="hover:text-main">
              {server.name}
            </Link>
          </h2>
          <p className="truncate text-sm text-muted">{softwareLine(server)}</p>
        </div>
      </div>
      <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <StateLabel state={server.state} />
        {server.players && (
          <span className="inline-flex items-center gap-1.5 text-sm text-muted">
            <Users className="size-4" aria-hidden />
            {server.players.online}/{server.players.max} players
          </span>
        )}
      </div>
      {server.job && (
        <div className="flex flex-col gap-1.5 text-sm text-muted">
          {server.job.message || server.job.title}
          <Progress value={server.job.progress} label={server.job.title} />
        </div>
      )}
      {(server.state === 'crashed' || server.state === 'sleeping') && server.note && <p className="text-sm text-bad">{server.note}</p>}
      {server.modUpdates > 0 && (
        <Link to={`${address}/mods`} className="flex items-center gap-2 self-start text-sm text-muted hover:text-ink">
          <CircleArrowUp className="size-4 shrink-0 text-main" aria-hidden />
          {plural(server.modUpdates, addOns(server.software) === 'plugins' ? 'plugin update' : 'mod update')}
        </Link>
      )}
      {server.backupError && (
        <p className="flex items-start gap-2 text-sm text-warn">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-label="Warning" />
          <span className="min-w-0 break-words">{server.backupError}</span>
        </p>
      )}
      <div className="mt-auto flex gap-2">
        <ServerActions server={server} onCard />
        <ButtonLink to={address} className="flex-1" aria-label={`Open ${server.name}`}>
          Open
        </ButtonLink>
      </div>
    </Card>
  );
}

/** A server that is being installed is not in the list yet. */
function InstallCard({ job }: { job: Job }) {
  return (
    <Card className="flex flex-col gap-3 border-dashed p-4">
      <h2 className="font-title text-lg break-words">{job.title}</h2>
      <div className="flex flex-col gap-1.5 text-sm text-muted">
        {job.message || 'Getting ready…'}
        <Progress value={job.progress} label={job.title} />
      </div>
    </Card>
  );
}

export function HomePage() {
  useTitle('Servers');
  const me = useMe();
  const { servers, jobs } = useLive();
  const installing = [...jobs.values()].filter((job) => job.kind === 'install' && job.status === 'running');
  const system = useLoad<SystemInfo>('/system', 15_000).data;
  const newServer = me.isAdmin && (
    <ButtonLink to="/new" look="main" icon={Plus}>
      New server
    </ButtonLink>
  );
  return (
    <>
      <PageTitle
        action={
          <div className="flex flex-wrap items-center gap-3">
            {system && (
              <Chip icon={MemoryStick}>
                {formatMemory(system.memoryAvailableMb)} of {formatMemory(system.memoryTotalMb)} memory free
              </Chip>
            )}
            {servers !== null && servers.length > 0 && newServer}
          </div>
        }
      >
        Servers
      </PageTitle>
      {!servers ? (
        <Loading />
      ) : servers.length === 0 && installing.length === 0 ? (
        <Empty icon={ServerSymbol} title="No servers yet">
          {me.isAdmin ? newServer : <p className="text-muted">Ask an admin to give you access to a server.</p>}
        </Empty>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {servers.map((server) => (
            <ServerCard key={server.id} server={server} />
          ))}
          {installing.map((job) => (
            <InstallCard key={job.id} job={job} />
          ))}
        </div>
      )}
    </>
  );
}
