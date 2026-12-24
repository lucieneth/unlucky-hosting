import { CircleUser, Clock, CloudDownload, Globe, LayoutGrid, Menu, Network, Users, X, type LucideIcon } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router';
import logo from '../assets/logo.webp';
import mark from '../assets/mark.webp';
import { live, useLive } from '../lib/live.ts';
import { useMe } from '../lib/session.tsx';
import { ServerIcon } from './ServerIcon.tsx';
import { StateDot, stateWord } from './state.tsx';
import { toast } from './toasts.tsx';
import { cx, IconButton, Notice } from './ui.tsx';

const link = ({ isActive }: { isActive: boolean }) =>
  cx(
    'flex min-h-11 items-center gap-3 rounded-lg border px-3 font-semibold transition-colors lg:min-h-10',
    isActive ? 'border-line bg-raised text-ink' : 'border-transparent text-muted hover:bg-raised/60 hover:text-ink',
  );

function NavItem({ to, icon: Icon, end, children }: { to: string; icon: LucideIcon; end?: boolean; children: ReactNode }) {
  return (
    <li>
      <NavLink to={to} end={end} className={link}>
        <Icon className="size-4.5 shrink-0" aria-hidden />
        {children}
      </NavLink>
    </li>
  );
}

function NavHeading({ children }: { children: ReactNode }) {
  return <h2 className="mt-5 mb-1.5 px-3 text-xs font-bold tracking-wider text-muted uppercase">{children}</h2>;
}

function Navigation() {
  const me = useMe();
  const { servers } = useLive();
  return (
    <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        <NavHeading>Servers</NavHeading>
        <ul className="flex flex-col gap-1">
          <NavItem to="/" icon={LayoutGrid} end>
            All servers
          </NavItem>
          {servers?.map((server) => (
            <li key={server.id}>
              <NavLink to={`/servers/${encodeURIComponent(server.id)}`} className={link}>
                <ServerIcon server={server} className="size-6 rounded" />
                <span className="min-w-0 flex-1 truncate">{server.name}</span>
                <StateDot state={server.state} />
                <span className="sr-only">{stateWord(server)}</span>
              </NavLink>
            </li>
          ))}
        </ul>
        {me.isAdmin && (
          <>
            <NavHeading>Settings</NavHeading>
            <ul className="flex flex-col gap-1">
              <NavItem to="/settings/users" icon={Users}>
                Users
              </NavItem>
              <NavItem to="/settings/ports" icon={Network}>
                Ports
              </NavItem>
              <NavItem to="/settings/addresses" icon={Globe}>
                Addresses
              </NavItem>
              <NavItem to="/settings/history" icon={Clock}>
                History
              </NavItem>
              <NavItem to="/settings/app" icon={CloudDownload}>
                Application
              </NavItem>
            </ul>
          </>
        )}
      </div>
      <div className="border-t border-line/60 p-3">
        <NavLink to="/account" className={link}>
          <CircleUser className="size-6 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 py-1.5 leading-tight">
            <span className="block truncate text-ink">{me.name}</span>
            <span className="block text-xs">{me.isAdmin ? 'Admin' : 'Your account'}</span>
          </span>
        </NavLink>
      </div>
    </nav>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { connected, servers } = useLive();
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => live.onJob((job) => void (job.status === 'failed' && toast.bad(job.error ?? `${job.title} failed.`))), []);
  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);

  return (
    <div className="min-h-dvh lg:pl-60">
      <a href="#content" className="sr-only rounded-lg bg-main px-4 py-2 font-bold text-main-ink focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50">
        Skip to content
      </a>
      <header className="sticky top-0 z-20 flex items-center gap-2 border-b border-line/60 bg-side px-3 py-2 lg:hidden">
        <IconButton icon={open ? X : Menu} label={open ? 'Close menu' : 'Open menu'} aria-expanded={open} aria-controls="menu" onClick={() => setOpen(!open)} />
        <NavLink to="/" aria-label="Unlucky Hosting, all servers">
          <img src={mark} alt="" className="h-9 w-auto" />
        </NavLink>
      </header>
      {open && <div className="fixed inset-0 z-20 bg-black/60 lg:hidden" onClick={() => setOpen(false)} aria-hidden />}
      <aside
        id="menu"
        className={cx(
          'fixed inset-y-0 left-0 z-30 w-60 flex-col border-r border-line/60 bg-side lg:flex',
          open ? 'flex max-lg:top-14 max-lg:w-72 max-lg:animate-appear' : 'hidden',
        )}
      >
        <NavLink to="/" className="mx-auto mt-5 hidden lg:block">
          <img src={logo} alt="Unlucky Hosting" className="h-auto w-44" />
        </NavLink>
        <Navigation />
      </aside>
      <main id="content" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-5 outline-none sm:px-6 lg:py-7">
        {!connected && servers && (
          <Notice kind="warn" className="mb-4">
            Connection lost. Trying again… What you see may be out of date.
          </Notice>
        )}
        {children}
      </main>
    </div>
  );
}
