import { ChevronRight, Download, FileText, Folder, Link2, Trash2, Upload } from 'lucide-react';
import { lazy, Suspense, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { FileEntry, FileList } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { toast } from '../../components/toasts.tsx';
import { Button, cx, IconButton, LoadState, Notice, Progress, Section } from '../../components/ui.tsx';
import { api, ApiFailure, serverPath, upload } from '../../lib/api.ts';
import { formatBytes, formatDate, plural } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';
import type { SettingsProps } from './Settings.tsx';

const EditorDialog = lazy(() => import('./Editor.tsx'));
const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

export default function FilesSettings({ server }: SettingsProps) {
  const [query] = useSearchParams();
  const folder = query.get('path') ?? '';
  const { data, error, reload } = useLoad<FileList>(serverPath(server.id, `/files?path=${encodeURIComponent(folder)}`));
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<FileEntry | null>(null);
  const [sending, setSending] = useState<{ name: string; part: number } | null>(null);
  const [existing, setExisting] = useState<File[]>([]);
  const input = useRef<HTMLInputElement>(null);

  const send = async (files: File[], overwrite = false) => {
    const taken: File[] = [];
    let sent = 0;
    for (const file of files) {
      setSending({ name: file.name, part: 0 });
      const to = new URLSearchParams({ path: folder, name: file.name, overwrite: String(overwrite) });
      try {
        await upload('POST', serverPath(server.id, `/files/upload?${to}`), file, (part) => setSending({ name: file.name, part }));
        sent++;
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.code === 'file-exists') taken.push(file);
        else toast.bad(failure);
      }
    }
    setSending(null);
    setExisting(taken);
    if (sent > 0) toast.good(`Uploaded ${plural(sent, 'file')}.`);
    await reload();
  };
  const linkTo = (path: string) => `?${new URLSearchParams(path ? { path } : {})}`;
  const parts = folder.split('/').filter(Boolean);
  const isUp = server.processState !== 'stopped' && server.processState !== 'crashed';

  return (
    <Section
      title="Files"
      action={
        <Button icon={Upload} busy={sending !== null} onClick={() => input.current?.click()}>
          Upload
        </Button>
      }
    >
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="Files to upload"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void send(files);
        }}
      />
      {isUp && (
        <Notice kind="info" className="mb-4">
          The server is running. It may write its own version over your changes, so stop it before you edit the world or settings.
        </Notice>
      )}
      <nav aria-label="Folder" className="mb-3 flex flex-wrap items-center gap-1 font-semibold">
        <Link to={linkTo('')} className="rounded px-1 hover:text-main">
          {server.id}
        </Link>
        {parts.map((part, index) => (
          <span key={index} className="flex min-w-0 items-center gap-1">
            <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
            <Link to={linkTo(parts.slice(0, index + 1).join('/'))} className="rounded px-1 break-all hover:text-main">
              {part}
            </Link>
          </span>
        ))}
      </nav>
      {sending && (
        <div className="mb-4">
          <Progress value={sending.part} label={`Uploading ${sending.name}`} />
        </div>
      )}
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : data.entries.length === 0 ? (
        <p className="text-muted">This folder is empty.</p>
      ) : (
        <ul className="divide-y divide-line/60">
          {data.entries.map((entry) => {
            const path = join(folder, entry.name);
            const Icon = entry.kind === 'folder' ? Folder : entry.kind === 'link' ? Link2 : FileText;
            const label = (
              <>
                <Icon className={cx('size-5 shrink-0', entry.kind === 'folder' ? 'text-main' : 'text-muted')} aria-hidden />
                <span className="min-w-0">
                  <span className="block font-semibold break-all">{entry.name}</span>
                  {entry.kind === 'file' && (
                    <span className="block text-sm text-muted">
                      {formatBytes(entry.size)}, {formatDate(entry.modifiedAt)}
                    </span>
                  )}
                  {entry.kind === 'link' && <span className="block text-sm text-muted">Link, can't be opened here</span>}
                </span>
              </>
            );
            const row = 'flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left';
            return (
              <li key={entry.name} className="flex items-center gap-1 py-0.5">
                {entry.kind === 'folder' ? (
                  <Link to={linkTo(path)} className={cx(row, 'hover:bg-raised/60')}>
                    {label}
                  </Link>
                ) : entry.editable ? (
                  <button type="button" onClick={() => setEditing(path)} className={cx(row, 'hover:bg-raised/60')}>
                    {label}
                  </button>
                ) : (
                  <span className={row}>{label}</span>
                )}
                {entry.kind === 'file' && (
                  <a
                    href={api.url(serverPath(server.id, `/files/download?path=${encodeURIComponent(path)}`))}
                    download={entry.name}
                    title={`Download ${entry.name}`}
                    aria-label={`Download ${entry.name}`}
                    className="grid size-10 shrink-0 place-items-center rounded-lg text-muted hover:bg-raised hover:text-ink"
                  >
                    <Download className="size-5" aria-hidden />
                  </a>
                )}
                <IconButton icon={Trash2} label={`Delete ${entry.name}`} onClick={() => setRemoving(entry)} />
              </li>
            );
          })}
        </ul>
      )}
      {editing && (
        <Suspense fallback={null}>
          <EditorDialog
            serverId={server.id}
            path={editing}
            onClose={() => {
              setEditing(null);
              void reload();
            }}
          />
        </Suspense>
      )}
      {existing.length > 0 && (
        <ConfirmDialog
          title={existing.length === 1 ? `Replace ${existing[0]!.name}?` : `Replace ${existing.length} files?`}
          confirm="Replace"
          danger
          onConfirm={async () => void send(existing, true)}
          onClose={() => setExisting([])}
        >
          <p>{existing.length === 1 ? 'A file with this name is' : 'Files with these names are'} already in the folder. The old version will be lost.</p>
          {existing.length > 1 && <p className="break-words">{existing.map((file) => file.name).join(', ')}</p>}
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          title={`Delete ${removing.name}?`}
          confirm="Delete"
          danger
          onConfirm={async () => {
            await api.delete(serverPath(server.id, `/files?path=${encodeURIComponent(join(folder, removing.name))}`));
            await reload();
          }}
          onClose={() => setRemoving(null)}
        >
          <p>{removing.kind === 'folder' ? 'The folder and everything in it is deleted.' : 'The file is deleted.'} Only a backup can bring it back.</p>
        </ConfirmDialog>
      )}
    </Section>
  );
}
