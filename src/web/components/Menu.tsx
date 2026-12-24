import { EllipsisVertical, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cx, IconButton } from './ui.tsx';

export interface MenuItem {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  /** Either a file to download or something to do. */
  download?: string;
  onSelect?: () => void;
}

/** A button with three dots that shows more actions. */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => !box.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      box.current?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  const row = 'flex min-h-10 w-full items-center gap-3 rounded-lg px-3 text-left font-semibold hover:bg-raised-hover disabled:cursor-not-allowed disabled:opacity-40';
  return (
    <div ref={box} className="relative">
      <IconButton
        icon={EllipsisVertical}
        label={label}
        aria-expanded={open}
        onClick={(event) => {
          const { bottom, top } = event.currentTarget.getBoundingClientRect();
          const height = items.length * 40 + 24;
          setAbove(bottom + height > innerHeight && top > height);
          setOpen(!open);
        }}
      />
      {open && (
        <ul className={cx('absolute right-0 z-20 w-56 animate-appear rounded-xl border border-line bg-raised p-1 shadow-2xl', above ? 'bottom-full' : 'top-full')}>
          {items.map(({ label: text, icon: Icon, disabled, download, onSelect }) => (
            <li key={text}>
              {download ? (
                <a href={download} download className={row} onClick={() => setOpen(false)}>
                  <Icon className="size-4.5 shrink-0 text-muted" aria-hidden /> {text}
                </a>
              ) : (
                <button
                  type="button"
                  disabled={disabled}
                  className={row}
                  onClick={() => {
                    setOpen(false);
                    onSelect?.();
                  }}
                >
                  <Icon className="size-4.5 shrink-0 text-muted" aria-hidden /> {text}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
