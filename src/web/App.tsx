import { lazy, Suspense, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { Layout } from './components/Layout.tsx';
import { Button, Loading, Notice } from './components/ui.tsx';
import { useSession } from './lib/session.tsx';
import { AccountPage } from './pages/Account.tsx';
import { HomePage } from './pages/Home.tsx';
import { NotFoundPage } from './pages/NotFound.tsx';
import { ServerPage } from './pages/Server.tsx';
import { InvitePage, LoginPage, SetupPage } from './pages/SignIn.tsx';

const NewServerPage = lazy(() => import('./pages/NewServer.tsx'));
const ImportPage = lazy(() => import('./pages/Import.tsx'));
const UsersPage = lazy(() => import('./pages/Users.tsx'));
const PortsPage = lazy(() => import('./pages/Ports.tsx'));
const DnsPage = lazy(() => import('./pages/Dns.tsx'));
const HistoryPage = lazy(() => import('./pages/History.tsx'));
const ApplicationPage = lazy(() => import('./pages/Application.tsx'));

function AdminOnly({ children }: { children: ReactNode }) {
  return useSession().me?.isAdmin ? children : <NotFoundPage />;
}

export function App() {
  const { me, needsSetup, error, refresh } = useSession();
  const location = useLocation();

  if (location.pathname === '/invite') return <InvitePage />;
  if (me === undefined) {
    return (
      <main className="mx-auto max-w-md p-6">
        {error ? (
          <Notice kind="bad" action={<Button small onClick={() => void refresh()}>Try again</Button>}>
            {error}
          </Notice>
        ) : (
          <Loading />
        )}
      </main>
    );
  }
  if (me === null) {
    return (
      <Routes>
        <Route path="/login" element={needsSetup ? <Navigate to="/setup" replace /> : <LoginPage />} />
        <Route path="/setup" element={needsSetup ? <SetupPage /> : <Navigate to="/login" replace />} />
        <Route path="*" element={<Navigate to={needsSetup ? '/setup' : '/login'} state={{ from: location.pathname }} replace />} />
      </Routes>
    );
  }
  const from = (location.state as { from?: string } | null)?.from ?? '/';
  return (
    <Layout>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route path="/login" element={<Navigate to={from} replace />} />
          <Route path="/setup" element={<Navigate to="/" replace />} />
          <Route path="/" element={<HomePage />} />
          <Route path="/servers/:id/:tab?/:sub?" element={<ServerPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/new" element={<AdminOnly><NewServerPage /></AdminOnly>} />
          <Route path="/new/import" element={<AdminOnly><ImportPage /></AdminOnly>} />
          <Route path="/settings/users" element={<AdminOnly><UsersPage /></AdminOnly>} />
          <Route path="/settings/ports" element={<AdminOnly><PortsPage /></AdminOnly>} />
          <Route path="/settings/addresses" element={<AdminOnly><DnsPage /></AdminOnly>} />
          <Route path="/settings/history" element={<AdminOnly><HistoryPage /></AdminOnly>} />
          <Route path="/settings/app" element={<AdminOnly><ApplicationPage /></AdminOnly>} />
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </Layout>
  );
}
