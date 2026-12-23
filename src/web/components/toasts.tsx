import { CircleAlert, CircleCheck, X } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { messageOf } from '../lib/api.ts';
import { IconButton } from './ui.tsx';

interface Toast {
  id: number;
  kind: 'good' | 'bad';
  text: string;
}

let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function change(next: readonly Toast[]): void {
  toasts = next;
  for (const listener of listeners) listener();
}
const dismiss = (id: number) => change(toasts.filter((toast) => toast.id !== id));

function show(kind: Toast['kind'], text: string): void {
  const id = nextId++;
  change([...toasts.filter((toast) => toast.text !== text), { id, kind, text }].slice(-4));
  setTimeout(() => dismiss(id), kind === 'bad' ? 12_000 : 4_000);
}

export const toast = {
  good: (text: string) => show('good', text),
  bad: (error: unknown) => show('bad', messageOf(error)),
};

/** For buttons that only need to say when something went wrong. */
export function attempt(action: Promise<unknown>, done?: string): Promise<boolean> {
  return action.then(
    () => {
      if (done) toast.good(done);
      return true;
    },
    (error: unknown) => {
      toast.bad(error);
      return false;
    },
  );
}

export function Toasts() {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => toasts,
  );
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex flex-col items-end gap-2">
      {shown.map((toast) => (
        <div key={toast.id} className="pointer-events-auto flex w-full max-w-md animate-appear items-center gap-3 rounded-xl border border-line bg-raised py-2 pr-2 pl-4 shadow-xl">
          {toast.kind === 'good' ? (
            <CircleCheck className="size-5 shrink-0 text-good" aria-label="Done" />
          ) : (
            <CircleAlert className="size-5 shrink-0 text-bad" aria-label="Error" />
          )}
          <span className="min-w-0 flex-1 break-words">{toast.text}</span>
          <IconButton icon={X} label="Dismiss" onClick={() => dismiss(toast.id)} />
        </div>
      ))}
    </div>
  );
}
