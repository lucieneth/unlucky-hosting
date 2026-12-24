import { ExternalLink, PackagePlus, Puzzle, RefreshCw, Trash2, Undo2, Upload } from 'lucide-react';
import { useRef, useState, type DragEvent } from 'react';
import type { Mod, ModList, Server } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { attempt, toast } from '../../components/toasts.tsx';
import { Button, Card, cx, Empty, IconButton, LoadState, Notice, Progress, Switch } from '../../components/ui.tsx';
import { api, ApiFailure, serverPath, upload } from '../../lib/api.ts';
import { formatDate, plural } from '../../lib/format.ts';
import { useAction, useLoad } from '../../lib/hooks.ts';
import { useJobEnd } from '../../lib/live.ts';
import { ModCatalog, ModIcon, SOURCES } from './ModCatalog.tsx';

function ModRow({ mod, busy, onSwitch, onUpdate, onRemove }: { mod: Mod; busy: boolean; onSwitch: (enabled: boolean) => void; onUpdate: () => void; onRemove: () => void }) {
  const isManual = mod.source === 'manual';
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className={cx('flex min-w-0 flex-1 basis-40 items-center gap-3 sm:basis-64', !mod.enabled && 'opacity-60')}>
        <ModIcon url={mod.iconUrl} />
        <div className="min-w-0">
          {mod.pageUrl ? (
            <a href={mod.pageUrl} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1.5 font-bold hover:text-main">
              <span className="min-w-0 break-words">{mod.name}</span>
              <ExternalLink className="size-3.5 shrink-0 text-muted" aria-label="Opens a new tab" />
            </a>
          ) : (
            <p className="font-bold break-words">{mod.name}</p>
          )}
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted">
            <span className="break-all">{mod.version ?? mod.file}</span>
            <span
              className={cx('rounded border px-1.5 text-xs font-semibold', isManual ? 'border-warn/40 text-warn' : 'border-line')}
              title={isManual ? 'No catalogue knows this file, so it is not updated.' : undefined}
            >
              {mod.source === 'manual' ? 'Manual' : SOURCES[mod.source]}
            </span>
            {!mod.enabled && <span>Off</span>}
          </p>
          {mod.side === 'client_only' && <p className="text-sm text-warn">Made for the computers of players, not for a server.</p>}
        </div>
      </div>
      {mod.update !== null && (
        <Button
          small
          aria-label={`Update ${mod.name} to ${mod.update}`}
          title={`Update to ${mod.update}`}
          disabled={busy}
          onClick={onUpdate}
          className="max-sm:order-last max-sm:w-full sm:max-w-48"
        >
          <span className="truncate">Update to {mod.update}</span>
        </Button>
      )}
      <div className="ml-auto flex items-center gap-2">
        <Switch bare label={`${mod.name} is on`} checked={mod.enabled} disabled={busy} onChange={onSwitch} />
        <IconButton icon={Trash2} label={`Delete ${mod.name}`} disabled={busy} onClick={onRemove} />
      </div>
    </li>
  );
}

export default function ModsTab({ server }: { server: Server }) {
  const { data, error, reload, set } = useLoad<ModList>(serverPath(server.id, '/mods'));
  const check = useAction();
  const [isAdding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Mod | null>(null);
  const [sending, setSending] = useState<{ name: string; part: number } | null>(null);
  const [existing, setExisting] = useState<File[]>([]);
  const [isOver, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useJobEnd(server.id, () => void reload());

  if (!data) return <LoadState error={error} reload={reload} />;
  const { kind, items, undo } = data;
  const one = kind === 'mods' ? 'mod' : 'plugin';
  const updates = items.filter((mod) => mod.update !== null).length;
  const busy = server.job !== null || sending !== null;
  const start = (path: string, body: object) => void attempt(api.post(serverPath(server.id, `/mods/${path}`), body));

  const send = async (files: File[], overwrite = false) => {
    const taken: File[] = [];
    let sent = 0;
    for (const file of files) {
      setSending({ name: file.name, part: 0 });
      try {
        await upload('POST', serverPath(server.id, `/mods/upload?${new URLSearchParams({ name: file.name, overwrite: String(overwrite) })}`), file, (part) => setSending({ name: file.name, part }));
        sent++;
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.code === 'file-exists') taken.push(file);
        else toast.bad(failure);
      }
    }
    setSending(null);
    setExisting(taken);
    if (sent > 0) toast.good(`Uploaded ${plural(sent, one)}.`);
    await reload();
  };
  const isFileDrag = (event: DragEvent) => event.dataTransfer.types.includes('Files');

  const buttons = (
    <>
      <Button icon={PackagePlus} disabled={busy} onClick={() => setAdding(true)}>
        Add {kind}
      </Button>
      <Button icon={Upload} disabled={busy} onClick={() => input.current?.click()}>
        Upload .jar
      </Button>
    </>
  );
  return (
    <div
      className={cx('flex flex-col gap-4 rounded-xl', isOver && 'outline-2 outline-offset-4 outline-main outline-dashed')}
      onDragOver={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
        setOver(!busy);
      }}
      onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node | null) && setOver(false)}
      onDrop={(event) => {
        if (!isFileDrag(event)) return;
        event.preventDefault();
        setOver(false);
        const files = [...event.dataTransfer.files];
        if (!busy && files.length > 0) void send(files);
      }}
    >
      <input
        ref={input}
        type="file"
        accept=".jar"
        multiple
        hidden
        aria-label={`Upload ${kind}`}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void send(files);
        }}
      />
      {data.problem && <Notice kind="warn">{data.problem}</Notice>}
      {check.error && <Notice kind="bad">{check.error}</Notice>}
      {undo && (
        <Notice
          action={
            <Button small icon={Undo2} disabled={busy} onClick={() => start('undo', {})}>
              Undo update
            </Button>
          }
        >
          Updated {plural(undo.count, one)} on {formatDate(undo.at)}. The old files are kept.
        </Notice>
      )}
      {sending && <Progress value={sending.part} label={`Uploading ${sending.name}`} />}
      {items.length === 0 ? (
        <Empty icon={Puzzle} title={`No ${kind} yet`}>
          <p className="text-muted">Pick them from a catalogue, or drop .jar files here.</p>
          <div className="flex flex-wrap justify-center gap-2">{buttons}</div>
        </Empty>
      ) : (
        <Card>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-line p-4">
            <div className="min-w-0 flex-1 basis-48">
              <h2 className="text-lg font-bold">{plural(items.length, one)}</h2>
              <p className="text-sm text-muted">{data.checkedAt ? `Checked for updates on ${formatDate(data.checkedAt)}` : 'Not checked for updates yet'}</p>
            </div>
            <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:[&>button]:flex-1">
              {buttons}
              {updates > 0 ? (
                <Button icon={RefreshCw} disabled={busy} onClick={() => start('update', { files: null })}>
                  Update all ({updates})
                </Button>
              ) : (
                <Button icon={RefreshCw} busy={check.busy} disabled={busy} onClick={() => void check.run(async () => set(await api.post<ModList>(serverPath(server.id, '/mods/check'), {})))}>
                  Check for updates
                </Button>
              )}
            </div>
          </div>
          <ul className="divide-y divide-line/60">
            {items.map((mod) => (
              <ModRow
                key={mod.file}
                mod={mod}
                busy={busy}
                onSwitch={(enabled) => void attempt(api.patch(serverPath(server.id, '/mods'), { file: mod.file, enabled }).finally(reload))}
                onUpdate={() => start('update', { files: [mod.file] })}
                onRemove={() => setRemoving(mod)}
              />
            ))}
          </ul>
        </Card>
      )}
      {isAdding && <ModCatalog server={server} kind={kind} sources={data.sources} onClose={() => setAdding(false)} />}
      {removing && (
        <ConfirmDialog
          title={`Delete ${removing.name}?`}
          confirm="Delete"
          danger
          onConfirm={async () => {
            await api.delete(serverPath(server.id, `/mods?${new URLSearchParams({ file: removing.file })}`));
            await reload();
          }}
          onClose={() => setRemoving(null)}
        >
          <p className="break-words">
            The file {removing.file} will be deleted. To keep it for later, turn the {one} off instead.
          </p>
          {kind === 'mods' && <p>If it added blocks or items, they disappear from the world the next time the server starts.</p>}
        </ConfirmDialog>
      )}
      {existing.length > 0 && (
        <ConfirmDialog title="Replace files?" confirm="Replace" danger onConfirm={() => send(existing, true)} onClose={() => setExisting([])}>
          <p>These files are already there:</p>
          <ul className="list-disc pl-5">
            {existing.map((file) => (
              <li key={file.name} className="break-all">
                {file.name}
              </li>
            ))}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  );
}
