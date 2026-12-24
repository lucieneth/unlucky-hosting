import { Copy, Download, FileArchive, FilePlus, FileText, Folder, FolderInput, FolderPlus, Link2, PackageOpen, Pencil, Trash2, Upload } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState, type DragEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { FileEntry, FileList, Server } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Menu, type MenuItem } from '../../components/Menu.tsx';
import { toast } from '../../components/toasts.tsx';
import { Button, Card, cx, Loading, LoadState, Notice, Progress, SearchInput } from '../../components/ui.tsx';
import { api, ApiFailure, serverPath, upload } from '../../lib/api.ts';
import { formatBytes, formatDate, plural } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';
import { useJobEnd } from '../../lib/live.ts';
import { Crumbs, FolderDialog, isArchive, join, NameDialog, nameOf, UnpackDialog } from './FileDialogs.tsx';

const Editor = lazy(() => import('./Editor.tsx'));

type Asking = { what: 'new-file' | 'new-folder' } | { what: 'rename' | 'unpack'; path: string } | { what: 'zip' | 'move' | 'copy' | 'delete'; paths: string[] };

const linkTo = (path: string) => `?${new URLSearchParams(path ? { path } : {})}`;
const editLink = (path: string) => `?${new URLSearchParams({ edit: path })}`;
const listed = (paths: string[]) => (paths.length === 1 ? nameOf(paths[0]!) : `${paths.length} items`);

export default function FilesTab({ server }: { server: Server }) {
  const [query] = useSearchParams();
  const editing = query.get('edit');
  if (editing === null) return <Browser server={server} folder={query.get('path') ?? ''} />;
  return (
    <Suspense fallback={<Loading />}>
      <Editor key={editing} serverId={server.id} path={editing} />
    </Suspense>
  );
}

function Browser({ server, folder }: { server: Server; folder: string }) {
  const { data, error, reload } = useLoad<FileList>(serverPath(server.id, `/files?path=${encodeURIComponent(folder)}`));
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<Asking | null>(null);
  const [sending, setSending] = useState<{ name: string; part: number } | null>(null);
  const [existing, setExisting] = useState<{ folder: string; files: File[] } | null>(null);
  const [filter, setFilter] = useState('');
  const [isOver, setIsOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    setMarked(new Set());
    setFilter('');
  }, [folder]);
  useJobEnd(server.id, (job) => {
    if (job.kind === 'files' && job.status === 'done' && job.message) toast.good(job.message);
    void reload();
  });

  const post = (action: string, body: unknown) => api.post(serverPath(server.id, `/files/${action}`), body);
  const close = () => setAsking(null);
  /** For actions that are done as soon as they answer. */
  const change = async (work: Promise<unknown>) => {
    await work;
    setMarked(new Set());
    await reload();
  };

  const send = async (to: string, files: File[], overwrite = false) => {
    const taken: File[] = [];
    let sent = 0;
    for (const file of files) {
      setSending({ name: file.name, part: 0 });
      const target = new URLSearchParams({ path: to, name: file.name, overwrite: String(overwrite) });
      try {
        await upload('POST', serverPath(server.id, `/files/upload?${target}`), file, (part) => setSending({ name: file.name, part }));
        sent++;
      } catch (failure) {
        if (failure instanceof ApiFailure && failure.code === 'file-exists') taken.push(file);
        else toast.bad(failure);
      }
    }
    setSending(null);
    setExisting(taken.length > 0 ? { folder: to, files: taken } : null);
    if (sent > 0) toast.good(`Uploaded ${plural(sent, 'file')}.`);
    await reload();
  };

  const busy = server.job !== null;
  const drop = {
    onDragOver: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      setIsOver(true);
    },
    onDragLeave: (event: DragEvent) => !event.currentTarget.contains(event.relatedTarget as Node | null) && setIsOver(false),
    onDrop: (event: DragEvent) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      setIsOver(false);
      if (busy || sending) return toast.bad('Wait until the current work is finished.');
      const items = [...event.dataTransfer.items].filter((item) => item.kind === 'file');
      const files = items.filter((item) => !item.webkitGetAsEntry()?.isDirectory).flatMap((item) => item.getAsFile() ?? []);
      if (files.length < items.length) toast.bad('Folders cannot be uploaded. Pack them into a ZIP, upload it and unpack it here.');
      if (files.length > 0) void send(folder, files);
    },
  };

  const entries = data?.entries ?? [];
  const shown = entries.filter((entry) => entry.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const selected = shown.map((entry) => join(folder, entry.name)).filter((path) => marked.has(path));
  const mark = (paths: string[], on: boolean) => {
    const next = new Set(marked);
    for (const path of paths) on ? next.add(path) : next.delete(path);
    setMarked(next);
  };
  const isUp = server.processState !== 'stopped' && server.processState !== 'crashed';

  const actions = (entry: FileEntry): MenuItem[] => {
    const path = join(folder, entry.name);
    const url = (action: string) => api.url(serverPath(server.id, `/files/${action}?path=${encodeURIComponent(path)}`));
    const isLink = entry.kind === 'link';
    return [
      ...(entry.kind === 'file' ? [{ label: 'Download', icon: Download, download: url('download') }] : []),
      ...(entry.kind === 'folder' ? [{ label: 'Download as ZIP', icon: Download, download: url('download-zip') }] : []),
      ...(entry.kind === 'file' && isArchive(entry.name) ? [{ label: 'Unpack', icon: PackageOpen, disabled: busy, onSelect: () => setAsking({ what: 'unpack', path }) }] : []),
      { label: 'Rename', icon: Pencil, disabled: busy, onSelect: () => setAsking({ what: 'rename', path }) },
      { label: 'Move', icon: FolderInput, disabled: busy, onSelect: () => setAsking({ what: 'move', paths: [path] }) },
      ...(isLink
        ? []
        : [
            { label: 'Copy', icon: Copy, disabled: busy, onSelect: () => setAsking({ what: 'copy', paths: [path] }) },
            { label: 'Pack into a ZIP', icon: FileArchive, disabled: busy, onSelect: () => setAsking({ what: 'zip', paths: [path] }) },
          ]),
      { label: 'Delete', icon: Trash2, disabled: busy, onSelect: () => setAsking({ what: 'delete', paths: [path] }) },
    ];
  };

  return (
    <Card className={cx('p-4 sm:p-5', isOver && 'outline-2 outline-main outline-dashed')} {...drop}>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="Files to upload"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void send(folder, files);
        }}
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-bold">Files</h2>
        <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:[&>button]:flex-1">
          <Button icon={FilePlus} disabled={busy} onClick={() => setAsking({ what: 'new-file' })}>
            New file
          </Button>
          <Button icon={FolderPlus} disabled={busy} onClick={() => setAsking({ what: 'new-folder' })}>
            New folder
          </Button>
          <Button icon={Upload} busy={sending !== null} disabled={busy} onClick={() => input.current?.click()}>
            Upload
          </Button>
        </div>
      </div>
      {isUp && (
        <Notice kind="info" className="mb-4">
          The server is running. It may write its own version over your changes, so stop it before you edit the world or settings.
        </Notice>
      )}
      <nav aria-label="Folder" className="mb-3 flex flex-wrap items-center gap-1 font-semibold">
        <Crumbs
          root={server.id}
          path={folder}
          item={(path, label) => (
            <Link to={linkTo(path)} aria-current={path === folder ? 'page' : undefined} className="rounded px-1 break-all hover:text-main">
              {label}
            </Link>
          )}
        />
      </nav>
      {sending && (
        <div className="mb-4">
          <p className="mb-1 text-sm break-all text-muted">Uploading {sending.name}</p>
          <Progress value={sending.part} label={`Uploading ${sending.name}`} />
        </div>
      )}
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : entries.length === 0 ? (
        <p className="py-6 text-muted">This folder is empty. Create something, or drop files here to upload them.</p>
      ) : (
        <>
          {entries.length > 12 && <SearchInput label="Find in this folder" className="mb-3" value={filter} onChange={(event) => setFilter(event.target.value)} />}
          <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-2 py-1.5">
            <label className="flex min-h-9 items-center gap-3">
              <input
                type="checkbox"
                className="size-5 shrink-0"
                checked={shown.length > 0 && selected.length === shown.length}
                ref={(box) => {
                  if (box) box.indeterminate = selected.length > 0 && selected.length < shown.length;
                }}
                onChange={(event) => mark(shown.map((entry) => join(folder, entry.name)), event.target.checked)}
              />
              <span className="font-semibold text-muted">{selected.length > 0 ? `${selected.length} selected` : 'Select all'}</span>
            </label>
            {selected.length > 0 && (
              <div role="group" aria-label="With the selected" className="flex flex-wrap gap-2">
                {(
                  [
                    ['ZIP', FileArchive, 'zip'],
                    ['Move', FolderInput, 'move'],
                    ['Copy', Copy, 'copy'],
                    ['Delete', Trash2, 'delete'],
                  ] as const
                ).map(([label, icon, what]) => (
                  <Button key={what} small icon={icon} disabled={busy} onClick={() => setAsking({ what, paths: selected })}>
                    {label}
                  </Button>
                ))}
              </div>
            )}
          </div>
          {shown.length === 0 && <p className="py-6 text-muted">Nothing here has that name.</p>}
          <ul className="divide-y divide-line/60">
            {shown.map((entry) => {
              const path = join(folder, entry.name);
              const archive = entry.kind === 'file' && isArchive(entry.name);
              const Icon = entry.kind === 'folder' ? Folder : entry.kind === 'link' ? Link2 : archive ? FileArchive : FileText;
              const label = (
                <>
                  <Icon className={cx('size-5 shrink-0', entry.kind === 'folder' ? 'text-main' : 'text-muted')} aria-hidden />
                  <span className="min-w-0 flex-1 sm:flex sm:items-center sm:gap-4">
                    <span className="block min-w-0 flex-1 font-semibold break-all">{entry.name}</span>
                    <span className="block shrink-0 text-sm text-muted">
                      {entry.kind === 'link' ? "Link, can't be opened here" : entry.kind === 'file' ? `${formatBytes(entry.size)}, ${formatDate(entry.modifiedAt)}` : ''}
                    </span>
                  </span>
                </>
              );
              const row = 'flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left';
              const to = entry.kind === 'folder' ? linkTo(path) : entry.editable ? editLink(path) : null;
              return (
                <li key={entry.name} className={cx('flex items-center gap-1 py-0.5 pl-2', marked.has(path) && 'bg-raised/40')}>
                  <label className="grid size-9 shrink-0 cursor-pointer place-items-center -ml-2">
                    <input type="checkbox" className="size-5" aria-label={`Select ${entry.name}`} checked={marked.has(path)} onChange={(event) => mark([path], event.target.checked)} />
                  </label>
                  {to ? (
                    <Link to={to} className={cx(row, 'hover:bg-raised/60')}>
                      {label}
                    </Link>
                  ) : archive ? (
                    <button type="button" disabled={busy} onClick={() => setAsking({ what: 'unpack', path })} className={cx(row, 'hover:bg-raised/60')}>
                      {label}
                    </button>
                  ) : (
                    <span className={row}>{label}</span>
                  )}
                  <Menu label={`More for ${entry.name}`} items={actions(entry)} />
                </li>
              );
            })}
          </ul>
        </>
      )}

      {(asking?.what === 'new-file' || asking?.what === 'new-folder') && (
        <NameDialog
          title={asking.what === 'new-file' ? 'New file' : 'New folder'}
          confirm="Create"
          hint={asking.what === 'new-file' ? 'With its ending, for example notes.txt or config.json.' : undefined}
          onConfirm={async (name) => {
            const kind = asking.what === 'new-file' ? 'file' : 'folder';
            await post('new', { path: folder, name, kind });
            await navigate(kind === 'file' ? editLink(join(folder, name)) : linkTo(join(folder, name)));
          }}
          onClose={close}
        />
      )}
      {asking?.what === 'rename' && (
        <NameDialog title={`Rename ${nameOf(asking.path)}`} confirm="Rename" initial={nameOf(asking.path)} onConfirm={(name) => change(post('rename', { path: asking.path, name }))} onClose={close} />
      )}
      {asking?.what === 'zip' && (
        <NameDialog
          title={`Pack ${listed(asking.paths)} into a ZIP`}
          confirm="Pack"
          initial={`${asking.paths.length === 1 ? nameOf(asking.paths[0]!) : nameOf(folder) || server.id}.zip`}
          hint="The ZIP is saved in this folder. The originals stay."
          onConfirm={(name) => change(post('zip', { paths: asking.paths, folder, name }))}
          onClose={close}
        />
      )}
      {(asking?.what === 'move' || asking?.what === 'copy') && (
        <FolderDialog
          serverId={server.id}
          title={`${asking.what === 'move' ? 'Move' : 'Copy'} ${listed(asking.paths)}`}
          verb={asking.what === 'move' ? 'Move' : 'Copy'}
          from={folder}
          paths={asking.paths}
          onConfirm={(to) => change(post(asking.what, { paths: asking.paths, to }))}
          onClose={close}
        />
      )}
      {asking?.what === 'unpack' && <UnpackDialog serverId={server.id} path={asking.path} onClose={close} />}
      {asking?.what === 'delete' && (
        <ConfirmDialog
          title={`Delete ${listed(asking.paths)}?`}
          confirm="Delete"
          danger
          onConfirm={async () => {
            try {
              for (const path of asking.paths) await api.delete(serverPath(server.id, `/files?path=${encodeURIComponent(path)}`));
            } finally {
              await reload();
            }
          }}
          onClose={close}
        >
          {asking.paths.length > 1 && <p className="max-h-40 overflow-y-auto break-words">{asking.paths.map(nameOf).join(', ')}</p>}
          <p>Folders are deleted with everything in them. Only a backup can bring them back.</p>
        </ConfirmDialog>
      )}
      {existing && (
        <ConfirmDialog
          title={existing.files.length === 1 ? `Replace ${existing.files[0]!.name}?` : `Replace ${existing.files.length} files?`}
          confirm="Replace"
          danger
          onConfirm={async () => void send(existing.folder, existing.files, true)}
          onClose={() => setExisting(null)}
        >
          <p>{existing.files.length === 1 ? 'A file with this name is' : 'Files with these names are'} already in the folder. The old version will be lost.</p>
          {existing.files.length > 1 && <p className="break-words">{existing.files.map((file) => file.name).join(', ')}</p>}
        </ConfirmDialog>
      )}
    </Card>
  );
}
