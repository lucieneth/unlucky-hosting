import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { api, messageOf } from './api.ts';

export interface Loaded<T> {
  data: T | null;
  error: string | null;
  reload: () => Promise<void>;
  set: (data: T) => void;
}

/** Loads something from the API. The old data stay on the screen while they are loaded again. */
export function useLoad<T>(path: string | null, refreshMs?: number): Loaded<T> {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path, data: null, error: null });
  const running = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    running.current?.abort();
    if (path === null) return;
    const controller = new AbortController();
    running.current = controller;
    try {
      const data = await api.get<T>(path, controller.signal);
      if (!controller.signal.aborted) setState({ path, data, error: null });
    } catch (error) {
      if (!controller.signal.aborted) setState((old) => ({ path, data: old.path === path ? old.data : null, error: messageOf(error) }));
    }
  }, [path]);

  useEffect(() => {
    void reload();
    const timer = refreshMs ? setInterval(() => document.visibilityState === 'visible' && void reload(), refreshMs) : null;
    return () => {
      if (timer) clearInterval(timer);
      running.current?.abort();
    };
  }, [reload, refreshMs]);

  const set = useCallback((data: T) => setState({ path, data, error: null }), [path]);
  const current = state.path === path;
  return { data: current ? state.data : null, error: current ? state.error : null, reload, set };
}

/** Runs one action at a time and keeps its error for the form that started it. */
export function useAction(): { busy: boolean; error: string | null; clear: () => void; run: (action: () => Promise<unknown>) => Promise<boolean> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isBusy = useRef(false);
  const run = useCallback(async (action: () => Promise<unknown>) => {
    if (isBusy.current) return false;
    isBusy.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (failure) {
      setError(messageOf(failure));
      return false;
    } finally {
      isBusy.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, error, clear: useCallback(() => setError(null), []), run };
}

export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title ? `${title} · Unlucky Hosting` : 'Unlucky Hosting';
  }, [title]);
}

/** Keeps the open tab of a bar in sight: on a phone the bar is wider than the screen. */
export function useOpenTabInView<T extends HTMLElement>(active: string): RefObject<T | null> {
  const bar = useRef<T>(null);
  useEffect(() => {
    // Newer browsers return a promise here, and an effect must not return one.
    void bar.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [active]);
  return bar;
}
