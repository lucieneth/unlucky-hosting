import { ChevronDown, CircleAlert, Info, LoaderCircle, Search, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useId, type ComponentProps, type ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router';

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

type Look = 'main' | 'normal' | 'quiet' | 'danger';
const LOOKS: Record<Look, string> = {
  main: 'bg-main text-main-ink hover:bg-main-hover font-bold',
  normal: 'border border-line bg-raised text-ink hover:bg-raised-hover font-semibold',
  quiet: 'text-muted hover:bg-raised hover:text-ink font-semibold',
  danger: 'bg-bad text-[#2a0a0a] hover:bg-[#fca5a5] font-bold',
};
const buttonClass = (look: Look, small?: boolean) =>
  cx(
    'inline-flex shrink-0 items-center justify-center gap-2 rounded-lg whitespace-nowrap transition-colors',
    'disabled:cursor-not-allowed disabled:opacity-50',
    small ? 'min-h-9 px-3 text-sm' : 'min-h-11 px-4 sm:min-h-10',
    LOOKS[look],
  );

interface ButtonLook {
  look?: Look;
  small?: boolean;
  icon?: LucideIcon;
}

export function Button({ look = 'normal', small, icon: Icon, busy, className, children, disabled, ...rest }: ComponentProps<'button'> & ButtonLook & { busy?: boolean }) {
  return (
    <button type="button" {...rest} disabled={disabled || busy} aria-busy={busy || undefined} className={cx(buttonClass(look, small), className)}>
      {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : Icon && <Icon className="size-4" aria-hidden />}
      {children}
    </button>
  );
}

export function ButtonLink({ look = 'normal', small, icon: Icon, className, children, ...rest }: LinkProps & ButtonLook) {
  return (
    <Link {...rest} className={cx(buttonClass(look, small), className)}>
      {Icon && <Icon className="size-4" aria-hidden />}
      {children}
    </Link>
  );
}

/** A button with a picture only. The label is read aloud and shown as a hint. */
export function IconButton({ icon: Icon, label, className, ...rest }: Omit<ComponentProps<'button'>, 'children'> & { icon: LucideIcon; label: string }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      {...rest}
      className={cx(
        'inline-flex size-10 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-raised-hover hover:text-ink sm:size-9',
        'disabled:cursor-not-allowed disabled:opacity-40',
        className,
      )}
    >
      <Icon className="size-4.5" aria-hidden />
    </button>
  );
}

const INPUT = 'w-full rounded-lg border border-line bg-page px-3 text-ink disabled:opacity-60 min-h-11 sm:min-h-10';

export function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | null; children: (props: { id: string; 'aria-describedby'?: string }) => ReactNode }) {
  const id = useId();
  const hasNote = Boolean(hint || error);
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-bold">
        {label}
      </label>
      {children(hasNote ? { id, 'aria-describedby': `${id}-note` } : { id })}
      {hasNote && (
        <p id={`${id}-note`} className={cx('text-sm', error ? 'text-bad' : 'text-muted')}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}

export function TextInput({ className, ...rest }: ComponentProps<'input'>) {
  return <input type="text" autoComplete="off" spellCheck={false} {...rest} className={cx(INPUT, className)} />;
}

export function TextArea({ className, ...rest }: ComponentProps<'textarea'>) {
  return <textarea spellCheck={false} {...rest} className={cx(INPUT, 'py-2', className)} />;
}

export function Select({ className, children, ...rest }: ComponentProps<'select'>) {
  return (
    <span className={cx('relative block', className)}>
      <select {...rest} className={cx(INPUT, 'appearance-none pr-9')}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
    </span>
  );
}

export function SearchInput({ label, className, ...rest }: ComponentProps<'input'> & { label: string }) {
  return (
    <span className={cx('relative block', className)}>
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" aria-hidden />
      <input type="search" aria-label={label} placeholder={label} autoComplete="off" spellCheck={false} {...rest} className={cx(INPUT, 'pl-9')} />
    </span>
  );
}

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: ReactNode;
  disabled?: boolean;
  /** Without the text next to it, for lists where the row already says what it is. */
  bare?: boolean;
}

export function Switch({ checked, onChange, label, hint, disabled, bare }: SwitchProps) {
  return (
    <label title={bare ? label : undefined} className={cx('flex gap-3', bare ? 'min-h-10 items-center px-1' : 'items-start', disabled && 'opacity-60')}>
      <input type="checkbox" role="switch" className="peer sr-only" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span
        aria-hidden
        className={cx(
          !bare && 'mt-0.5',
          'flex h-6 w-10 shrink-0 items-center rounded-full border border-line bg-page p-0.5 transition-colors peer-checked:bg-main peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-main [&>span]:bg-muted peer-checked:[&>span]:translate-x-4 peer-checked:[&>span]:bg-main-ink',
        )}
      >
        <span className="size-4.5 rounded-full transition-transform" />
      </span>
      <span className={bare ? 'sr-only' : 'min-w-0'}>
        <span className="font-bold">{label}</span>
        {hint && <span className="block text-sm text-muted">{hint}</span>}
      </span>
    </label>
  );
}

export function Checkbox({ children, ...rest }: ComponentProps<'input'>) {
  return (
    <label className="flex items-start gap-3">
      <input type="checkbox" {...rest} className="mt-0.5 size-5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </label>
  );
}

export function Card({ className, ...rest }: ComponentProps<'div'>) {
  return <div {...rest} className={cx('rounded-xl border border-line bg-panel', className)} />;
}

/** A card with a heading, used on every settings page. */
export function Section({ title, hint, action, children }: { title: string; hint?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-bold">{title}</h2>
          {hint && <p className="text-sm text-muted">{hint}</p>}
        </div>
        {action}
      </div>
      {children}
    </Card>
  );
}

export function PageTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1 className="font-title text-2xl break-words">{children}</h1>
      {action}
    </div>
  );
}

export function Chip({ icon: Icon, children, className }: { icon?: LucideIcon; children: ReactNode; className?: string }) {
  return (
    <span className={cx('inline-flex items-center gap-1.5 rounded-full border border-line bg-page/60 px-2.5 py-1 text-sm font-semibold', className)}>
      {Icon && <Icon className="size-3.5 text-muted" aria-hidden />}
      {children}
    </span>
  );
}

const NOTICE = {
  info: { icon: Info, look: 'border-line bg-raised/60', color: 'text-main' },
  warn: { icon: TriangleAlert, look: 'border-warn/40 bg-warn/10', color: 'text-warn' },
  bad: { icon: CircleAlert, look: 'border-bad/50 bg-bad/10', color: 'text-bad' },
};

export function Notice({ kind = 'info', action, children, className }: { kind?: keyof typeof NOTICE; action?: ReactNode; children: ReactNode; className?: string }) {
  const { icon: Icon, look, color } = NOTICE[kind];
  return (
    <div role={kind === 'bad' ? 'alert' : undefined} className={cx('flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3', look, className)}>
      <Icon className={cx('size-5 shrink-0', color)} aria-label={kind === 'info' ? undefined : kind === 'warn' ? 'Warning' : 'Error'} />
      <div className="min-w-0 flex-1 basis-48 break-words">{children}</div>
      {action}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p role="status" className="flex items-center gap-2 py-6 text-muted">
      <LoaderCircle className="size-4 animate-spin" aria-hidden /> {label}
    </p>
  );
}

/** Shows loading or the error until there is something to show. */
export function LoadState({ error, reload }: { error: string | null; reload: () => Promise<void> }) {
  if (!error) return <Loading />;
  return (
    <Notice kind="bad" action={<Button small onClick={() => void reload()}>Try again</Button>}>
      {error}
    </Notice>
  );
}

export function Progress({ value, label }: { value: number | null; label: string }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value === null ? undefined : Math.round(value * 100)}
      className="h-1.5 overflow-hidden rounded-full bg-page"
    >
      <div className={cx('h-full rounded-full bg-main transition-[width]', value === null && 'w-1/3 animate-pulse')} style={value === null ? undefined : { width: `${value * 100}%` }} />
    </div>
  );
}

export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line px-6 py-12 text-center">
      <Icon className="size-9 text-muted" aria-hidden />
      <p className="text-lg font-bold">{title}</p>
      {children}
    </div>
  );
}
