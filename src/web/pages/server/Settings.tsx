import { Navigate, NavLink, useLocation, useParams } from 'react-router';
import type { Server, ServerSettings } from '../../../shared/api.ts';
import { cx, LoadState } from '../../components/ui.tsx';
import { serverPath } from '../../lib/api.ts';
import { useLoad, useOpenTabInView, type Loaded } from '../../lib/hooks.ts';
import { NotFoundPage } from '../NotFound.tsx';
import { DeleteSettings } from './DeleteServer.tsx';
import { GeneralSettings } from './General.tsx';
import { NetworkSettings } from './Network.tsx';
import { PerformanceSettings } from './Performance.tsx';

export interface SettingsProps {
  server: Server;
  settings: ServerSettings;
  loaded: Loaded<ServerSettings>;
}

const PAGES = [
  { id: 'general', label: 'General', Page: GeneralSettings, admin: false },
  { id: 'performance', label: 'Performance', Page: PerformanceSettings, admin: true },
  { id: 'network', label: 'Network', Page: NetworkSettings, admin: true },
  { id: 'delete', label: 'Delete server', Page: DeleteSettings, admin: true },
];

export default function SettingsTab({ server }: { server: Server }) {
  const { sub = 'general' } = useParams();
  const { search } = useLocation();
  const loaded = useLoad<ServerSettings>(serverPath(server.id, '/settings'));
  const pages = PAGES.filter((page) => !page.admin || server.role === 'admin');
  const page = pages.find((entry) => entry.id === sub);
  const bar = useOpenTabInView<HTMLElement>(page?.id ?? '');
  // Files used to be here, so old links keep working.
  if (sub === 'files') return <Navigate to={`/servers/${encodeURIComponent(server.id)}/files${search}`} replace />;
  if (!page) return <NotFoundPage />;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[12rem_minmax(0,1fr)]">
      <nav ref={bar} aria-label="Settings" className="flex gap-1 overflow-x-auto [scrollbar-width:none] lg:flex-col">
        {pages.map((entry) => (
          <NavLink
            key={entry.id}
            to={`/servers/${encodeURIComponent(server.id)}/settings/${entry.id}`}
            aria-current={entry.id === page.id ? 'page' : undefined}
            className={cx(
              'flex min-h-10 shrink-0 items-center rounded-lg border px-3 font-semibold',
              entry.id === page.id ? 'border-line bg-raised text-ink' : 'border-transparent text-muted hover:bg-raised/60 hover:text-ink',
            )}
          >
            {entry.label}
          </NavLink>
        ))}
      </nav>
      <div className="min-w-0">
        {loaded.data ? (
          <page.Page server={server} settings={loaded.data} loaded={loaded} />
        ) : (
          <LoadState error={loaded.error} reload={loaded.reload} />
        )}
      </div>
    </div>
  );
}
