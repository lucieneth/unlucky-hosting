import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Me, SystemInfo } from '../../shared/api.ts';
import { api, ApiFailure, messageOf, onSignedOut } from './api.ts';
import { setTimeZone } from './format.ts';
import { live } from './live.ts';

interface Session {
  /** Undefined while loading, null when nobody is signed in. */
  me: Me | null | undefined;
  needsSetup: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Pick<Session, 'me' | 'needsSetup' | 'error'>>({ me: undefined, needsSetup: false, error: null });

  const refresh = useCallback(async () => {
    try {
      const me = await api.get<Me>('/me');
      setTimeZone((await api.get<SystemInfo>('/system')).timeZone);
      live.open();
      setState({ me, needsSetup: false, error: null });
    } catch (error) {
      if (!(error instanceof ApiFailure) || error.status !== 401) return setState((old) => ({ ...old, error: messageOf(error) }));
      const setup = await api.get<{ needed: boolean }>('/setup').catch(() => ({ needed: false }));
      setState({ me: null, needsSetup: setup.needed, error: null });
    }
  }, []);

  useEffect(() => {
    const leave = () => {
      live.close();
      setState((old) => (old.me ? { ...old, me: null } : old));
    };
    onSignedOut(leave);
    live.signedOut = leave;
    void refresh();
  }, [refresh]);

  const signOut = useCallback(async () => {
    await api.post('/logout');
    live.close();
    setState({ me: null, needsSetup: false, error: null });
  }, []);

  return <SessionContext value={{ ...state, refresh, signOut }}>{children}</SessionContext>;
}

export function useSession(): Session {
  return useContext(SessionContext)!;
}

/** Only for pages behind the sign-in. */
export function useMe(): Me {
  return useSession().me!;
}
