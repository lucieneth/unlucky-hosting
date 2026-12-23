import { ArrowDown, Download, SendHorizontal } from 'lucide-react';
import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router';
import type { ConsoleLine, LogContent, LogFile, Server } from '../../../shared/api.ts';
import { toast } from '../../components/toasts.tsx';
import { Button, cx, IconButton, LoadState, SearchInput, Select } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { formatBytes } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';
import { useConsole } from '../../lib/live.ts';

type Level = 'plain' | 'warn' | 'bad' | 'in' | 'app';
interface Row {
  key: number;
  text: string;
  level: Level;
}

const LOOK: Record<Level, string> = {
  plain: 'text-ink',
  warn: 'text-warn',
  bad: 'text-bad',
  in: 'text-main',
  app: 'text-main italic',
};

/** Lines that follow an error, like the parts of a stack trace, belong to it. */
function levelOf(text: string, before: Level): Level {
  if (/^\s+at |^\s*Caused by: |^\s*\.\.\. \d+ more/.test(text)) return before === 'warn' ? 'warn' : 'bad';
  const level = /[[/ ](WARN|WARNING|ERROR|FATAL|SEVERE)[\]: ]/.exec(text.slice(0, 160))?.[1];
  if (!level) return /^(WARNING: |[\w.$]+(Exception|Error)\b)/.test(text) ? (text.startsWith('WARNING') ? 'warn' : 'bad') : 'plain';
  return level.startsWith('WARN') ? 'warn' : 'bad';
}

function toRows(lines: { seq: number; stream: ConsoleLine['stream']; text: string }[]): Row[] {
  let before: Level = 'plain';
  return lines.map(({ seq, stream, text }) => {
    if (stream === 'in') return { key: seq, text: `> ${text}`, level: 'in' };
    if (stream === 'app') return { key: seq, text, level: 'app' };
    before = levelOf(text, before);
    return { key: seq, text, level: before };
  });
}

function Marked({ text, search }: { text: string; search: string }) {
  const parts = [];
  let from = 0;
  const lower = text.toLowerCase();
  for (let at = lower.indexOf(search); at !== -1; at = lower.indexOf(search, from)) {
    parts.push(text.slice(from, at), <mark key={at} className="rounded-xs bg-main text-main-ink">{text.slice(at, at + search.length)}</mark>);
    from = at + search.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}

const Line = memo(function Line({ text, level, search }: { text: string; level: Level; search: string }) {
  return <div className={cx('min-h-[1.5em] whitespace-pre-wrap [overflow-wrap:anywhere] [content-visibility:auto] [contain-intrinsic-size:auto_1.5em]', LOOK[level])}>{search ? <Marked text={text} search={search} /> : text}</div>;
});

/** Follows the end until the reader scrolls up. */
function LogView({ rows, search, empty }: { rows: Row[]; search: string; empty: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [following, setFollowing] = useState(true);
  const needle = useDeferredValue(search.trim().toLowerCase());
  const shown = useMemo(() => (needle ? rows.filter((row) => row.text.toLowerCase().includes(needle)) : rows), [rows, needle]);

  const toEnd = () => box.current && (box.current.scrollTop = box.current.scrollHeight);
  useLayoutEffect(() => {
    if (following) toEnd();
  }, [shown, following]);
  // The keyboard of a phone or turning it changes the height.
  useEffect(() => {
    const observer = new ResizeObserver(() => following && toEnd());
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [following]);

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={box}
        tabIndex={0}
        role="log"
        aria-label="Console output"
        aria-live="off"
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          setFollowing(scrollHeight - scrollTop - clientHeight < 40);
        }}
        className="h-full overflow-y-auto overscroll-contain px-3 py-2 font-mono text-[13px] leading-normal"
      >
        {shown.map((row) => (
          <Line key={row.key} text={row.text} level={row.level} search={needle} />
        ))}
        {shown.length === 0 && <p className="text-muted">{needle ? 'Nothing matches your search.' : empty}</p>}
      </div>
      {!following && (
        <Button small icon={ArrowDown} className="absolute right-4 bottom-3 shadow-lg" onClick={() => setFollowing(true)}>
          Latest
        </Button>
      )}
    </div>
  );
}

/** Commands sent earlier, kept until the browser tab is closed. */
function useHistory(serverId: string) {
  const key = `commands:${serverId}`;
  const [commands] = useState<string[]>(() => JSON.parse(sessionStorage.getItem(key) ?? '[]') as string[]);
  const position = useRef(commands.length);
  return {
    add(command: string) {
      if (commands.at(-1) !== command) commands.push(command);
      if (commands.length > 100) commands.shift();
      position.current = commands.length;
      sessionStorage.setItem(key, JSON.stringify(commands));
    },
    move(step: number): string | null {
      const next = position.current + step;
      if (next < 0 || next > commands.length) return null;
      position.current = next;
      return commands[next] ?? '';
    },
  };
}

function CommandInput({ server }: { server: Server }) {
  const [command, setCommand] = useState('');
  const history = useHistory(server.id);
  const isUp = server.processState === 'running' || server.processState === 'starting';

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = command.trim().replace(/^\//, '');
    if (!text) return;
    try {
      await api.post(serverPath(server.id, '/command'), { command: text });
      history.add(text);
      setCommand('');
    } catch (error) {
      toast.bad(error);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const older = history.move(event.key === 'ArrowUp' ? -1 : 1);
    if (older !== null) setCommand(older);
  };
  return (
    <form onSubmit={(event) => void send(event)} className="flex items-center gap-1 border-t border-line pr-1">
      <input
        value={command}
        onChange={(event) => setCommand(event.target.value)}
        onKeyDown={onKeyDown}
        disabled={!isUp}
        maxLength={1000}
        aria-label="Command"
        placeholder={isUp ? 'Type a command' : 'Start the server to send commands'}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="send"
        // Text smaller than 16 px makes an iPhone zoom in.
        className="min-h-12 min-w-0 flex-1 bg-transparent px-3 font-mono text-base -outline-offset-2 disabled:opacity-60 sm:text-sm"
      />
      <IconButton type="submit" icon={SendHorizontal} label="Send" disabled={!isUp || !command.trim()} />
    </form>
  );
}

function LiveLog({ server, search }: { server: Server; search: string }) {
  const lines = useConsole(server.id);
  const rows = useMemo(() => toRows(lines ?? []), [lines]);
  return (
    <>
      <LogView rows={rows} search={search} empty={lines ? 'Nothing here yet. The output appears after the server starts.' : 'Loading…'} />
      <CommandInput server={server} />
    </>
  );
}

function SavedLog({ server, name, search }: { server: Server; name: string; search: string }) {
  const log = useLoad<LogContent>(serverPath(server.id, `/logs/${encodeURIComponent(name)}`));
  const rows = useMemo(() => toRows((log.data?.content ?? '').split(/\r?\n/).map((text, seq) => ({ seq, stream: 'out', text }))), [log.data]);
  if (!log.data) {
    return (
      <div className="p-4">
        <LoadState error={log.error} reload={log.reload} />
      </div>
    );
  }
  return (
    <>
      {log.data.truncated && <p className="border-b border-line px-3 py-2 text-sm text-muted">Only the end is shown. Download the file to read all of it.</p>}
      <LogView rows={rows} search={search} empty="The file is empty." />
    </>
  );
}

export function ConsoleTab({ server }: { server: Server }) {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const log = params.get('log') ?? '';
  const logs = useLoad<LogFile[]>(serverPath(server.id, '/logs'));
  const files = logs.data ?? [];
  return (
    <section aria-label="Console" className="flex h-[max(24rem,calc(100dvh-23rem))] flex-col overflow-hidden rounded-xl border border-line bg-[#0b1022]">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel p-2">
        <SearchInput label="Search the log" className="min-w-0 flex-1 basis-40" value={search} onChange={(event) => setSearch(event.target.value)} />
        <Select aria-label="Which log to show" className="min-w-0 flex-1 basis-40 sm:max-w-64" value={log} onChange={(event) => setParams(event.target.value ? { log: event.target.value } : {}, { replace: true })}>
          <option value="">Live console</option>
          {log && !files.some((file) => file.name === log) && <option value={log}>{log}</option>}
          {files.map((file) => (
            <option key={file.name} value={file.name}>
              {file.name} ({formatBytes(file.size)})
            </option>
          ))}
        </Select>
        {log && (
          <a
            href={api.url(serverPath(server.id, `/logs/${encodeURIComponent(log)}/download`))}
            download
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-line bg-raised px-4 font-semibold hover:bg-raised-hover sm:min-h-10"
          >
            <Download className="size-4" aria-hidden /> Download
          </a>
        )}
      </div>
      {log ? <SavedLog key={log} server={server} name={log} search={search} /> : <LiveLog server={server} search={search} />}
    </section>
  );
}
