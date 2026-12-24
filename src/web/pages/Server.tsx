import { Clock, MapPin, MemoryStick, RotateCw, Users } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Navigate, NavLink, useParams } from 'react-router';
import type { Server } from '../../shared/api.ts';
import { CopyButton } from '../components/CopyButton.tsx';
import { ServerActions } from '../components/ServerActions.tsx';
import { ServerIcon } from '../components/ServerIcon.tsx';
import { StateLabel } from '../components/state.tsx';
import { attempt } from '../components/toasts.tsx';
import { Button, ButtonLink, Card, Chip, cx, Loading, Notice, Progress } from '../components/ui.tsx';
import { api, serverPath } from '../lib/api.ts';
import { addOns, formatDuration, formatMemory, softwareLine } from '../lib/format.ts';
import { useNow, useOpenTabInView, useTitle } from '../lib/hooks.ts';
import { useLive } from '../lib/live.ts';
import { NotFoundPage } from './NotFound.tsx';
import { ConsoleTab } from './server/Console.tsx';
import { PlayersTab } from './server/Players.tsx';

const BackupsTab = lazy(() => import('./server/Backups.tsx'));
const FilesTab = lazy(() => import('./server/Files.tsx'));
const ResourcesTab = lazy(() => import('./server/Resources.tsx'));
const ModsTab = lazy(() => import('./server/Mods.tsx'));
const SchedulesTab = lazy(() => import('./server/Schedules.tsx'));
const SettingsTab = lazy(() => import('./server/Settings.tsx'));

const TABS = [
  { id: 'console', label: 'Console', Page: ConsoleTab, manager: false },
  { id: 'players', label: 'Players', Page: PlayersTab, manager: false },
  { id: 'resources', label: 'Resources', Page: ResourcesTab, manager: false },
  { id: 'mods', label: 'Mods', Page: ModsTab, manager: true },
  { id: 'files', label: 'Files', Page: FilesTab, manager: true },
  { id: 'backups', label: 'Backups', Page: BackupsTab, manager: true },
  { id: 'schedules', label: 'Schedules', Page: SchedulesTab, manager: true },
  { id: 'settings', label: 'Settings', Page: SettingsTab, manager: true },
];

/** The tabs this person can open on this server. */
function tabsOf(server: Server) {
  const kind = addOns(server.software);
  return TABS.filter((tab) => (!tab.manager || server.role !== 'operator') && (tab.id !== 'mods' || kind !== null)).map((tab) =>
    tab.id === 'mods' && kind === 'plugins' ? { ...tab, label: 'Plugins' } : tab,
  );
}

function Uptime({ since }: { since: number }) {
  return <>{formatDuration(useNow(10_000) - since)}</>;
}

/** What friends type into Minecraft. The usual port can be left out. */
export function playerAddress(server: Pick<Server, 'playerAddress' | 'port'>): string | null {
  if (server.playerAddress) return server.playerAddress;
  if (server.port === null) return null;
  return server.port === 25565 ? location.hostname : `${location.hostname}:${server.port}`;
}

function Header({ server }: { server: Server }) {
  const address = playerAddress(server);
  const isUp = server.processState === 'running' || server.processState === 'starting';
  return (
    <header className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-4">
        <ServerIcon server={server} className="size-16 sm:size-20" />
        <div className="min-w-0 flex-1 basis-52">
          <h1 className="font-title text-2xl break-words">{server.name}</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
            <StateLabel state={server.state} />
            <span className="text-muted">{softwareLine(server)}</span>
          </p>
        </div>
        <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:[&>button]:flex-1">
          <ServerActions server={server} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {address && (
          <Chip icon={MapPin} className="pr-0">
            <span className="sr-only">Address for players: </span>
            <span className="break-all">{address}</span>
            <span className="-my-2 flex">
              <CopyButton text={address} label="Copy the address for players" />
            </span>
          </Chip>
        )}
        {server.players && (
          <Chip icon={Users}>
            {server.players.online}/{server.players.max} players
          </Chip>
        )}
        {isUp && server.startedAt !== null && (
          <Chip icon={Clock}>
            Up for <Uptime since={server.startedAt} />
          </Chip>
        )}
        <Chip icon={MemoryStick}>
          {isUp && server.memoryUsedMb !== null ? `${formatMemory(server.memoryUsedMb)} used, up to ${formatMemory(server.memoryMb)} for Java` : `${formatMemory(server.memoryMb)} for Java`}
        </Chip>
      </div>
    </header>
  );
}

function Messages({ server }: { server: Server }) {
  return (
    <>
      {server.job && (
        <Card className="flex flex-col gap-2 px-4 py-3" role="status">
          <p>
            <span className="font-bold">{server.job.title}</span>
            {server.job.message && <span className="text-muted"> · {server.job.message}</span>}
          </p>
          <Progress value={server.job.progress} label={server.job.title} />
        </Card>
      )}
      {server.note && !server.job && (
        <Notice
          kind={server.state === 'crashed' || server.state === 'sleeping' ? 'bad' : 'warn'}
          action={
            server.state === 'crashed' && (
              <ButtonLink small to={`/servers/${encodeURIComponent(server.id)}/console?log=latest.log`}>
                Open the log
              </ButtonLink>
            )
          }
        >
          {server.note}
        </Notice>
      )}
      {server.needsRestart && (
        <Notice
          action={
            <Button small icon={RotateCw} disabled={server.processState !== 'running' || server.state === 'working'} onClick={() => void attempt(api.post(serverPath(server.id, '/restart'), {}))}>
              Restart now
            </Button>
          }
        >
          Changes apply after a restart.
        </Notice>
      )}
    </>
  );
}

function Tabs({ server, active }: { server: Server; active: string }) {
  const list = useOpenTabInView<HTMLDivElement>(active);
  return (
    <nav aria-label="Server" className="overflow-x-auto rounded-xl border border-line bg-panel p-1 [scrollbar-width:none]">
      <div ref={list} className="flex gap-1">
        {tabsOf(server).map((tab) => (
          <NavLink
            key={tab.id}
            to={`/servers/${encodeURIComponent(server.id)}/${tab.id}`}
            aria-current={tab.id === active ? 'page' : undefined}
            className={cx(
              'flex min-h-10 shrink-0 items-center rounded-lg px-4 font-bold transition-colors',
              tab.id === active ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60 hover:text-ink',
            )}
          >
            {tab.label}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}

export function ServerPage() {
  const { id = '', tab: wanted = 'console' } = useParams();
  const { servers } = useLive();
  const server = servers?.find((entry) => entry.id === id);
  const tab = server && tabsOf(server).find((entry) => entry.id === wanted);
  useTitle(server && tab ? `${server.name}, ${tab.label}` : '');

  // A server that was open here and is gone was deleted, or the access to it was taken away.
  const [seen, setSeen] = useState('');
  useEffect(() => {
    if (server) setSeen(server.id);
  }, [server]);

  if (!servers) return <Loading />;
  if (!server && seen === id) return <Navigate to="/" replace />;
  if (!server || !tab) return <NotFoundPage />;
  return (
    <div className="flex flex-col gap-4">
      <Header server={server} />
      <Messages server={server} />
      <Tabs server={server} active={tab.id} />
      <Suspense fallback={<Loading />}>
        <tab.Page key={server.id} server={server} />
      </Suspense>
    </div>
  );
}
