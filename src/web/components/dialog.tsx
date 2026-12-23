import { X } from 'lucide-react';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useAction } from '../lib/hooks.ts';
import { Button, cx, IconButton, Notice } from './ui.tsx';

/** The browser keeps the focus inside, closes it with Escape and gives the focus back. */
export function Dialog({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className={cx(
        'm-auto max-h-[calc(100dvh-1.5rem)] w-[calc(100vw-1.5rem)] animate-appear overflow-y-auto rounded-2xl border border-line bg-panel p-5 text-ink shadow-2xl',
        wide ? 'max-w-3xl' : 'max-w-lg',
      )}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <h2 id={titleId} className="min-w-0 text-xl font-bold break-words">
          {title}
        </h2>
        <IconButton icon={X} label="Close" onClick={onClose} className="-mt-1 -mr-1" />
      </div>
      {children}
    </dialog>
  );
}

export function DialogButtons({ children }: { children: ReactNode }) {
  return <div className="mt-5 flex flex-wrap justify-end gap-2 max-sm:[&>button]:flex-1">{children}</div>;
}

/** Asks once and runs the action. It stays open with the reason when the action fails. */
export function ConfirmDialog(props: {
  title: string;
  children?: ReactNode;
  confirm: string;
  danger?: boolean;
  disabled?: boolean;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const action = useAction();
  return (
    <Dialog title={props.title} onClose={props.onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(props.onConfirm).then((ok) => ok && props.onClose());
        }}
      >
        <div className="flex flex-col gap-3 text-muted">{props.children}</div>
        {action.error && (
          <Notice kind="bad" className="mt-4">
            {action.error}
          </Notice>
        )}
        <DialogButtons>
          <Button onClick={props.onClose}>Cancel</Button>
          <Button type="submit" look={props.danger ? 'danger' : 'main'} busy={action.busy} disabled={props.disabled}>
            {props.confirm}
          </Button>
        </DialogButtons>
      </form>
    </Dialog>
  );
}
