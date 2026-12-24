import { ChevronRight, Folder } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { FileList } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Checkbox, Field, LoadState, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { useLoad } from '../../lib/hooks.ts';

export const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);
export const nameOf = (path: string) => path.split('/').at(-1)!;
export const folderOf = (path: string) => path.split('/').slice(0, -1).join('/');
export const isArchive = (name: string) => /\.(?:zip|tar\.gz|tgz)$/i.test(name);

/** The folder names above a list, each one opens its folder. */
export function Crumbs({ root, path, item }: { root: string; path: string; item: (path: string, label: string) => ReactNode }) {
  const parts = path.split('/').filter(Boolean);
  return (
    <>
      {item('', root)}
      {parts.map((part, index) => (
        <span key={index} className="flex min-w-0 items-center gap-1">
          <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden />
          {item(parts.slice(0, index + 1).join('/'), part)}
        </span>
      ))}
    </>
  );
}

/** Asks for one name. The part before the extension is selected, so it can be typed over at once. */
export function NameDialog(props: { title: string; confirm: string; initial?: string; hint?: string; onConfirm: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [name, setName] = useState(props.initial ?? '');
  return (
    <ConfirmDialog title={props.title} confirm={props.confirm} disabled={name.trim() === '' || (name === props.initial && props.confirm === 'Rename')} onConfirm={() => props.onConfirm(name.trim())} onClose={props.onClose}>
      <Field label="Name" hint={props.hint}>
        {(field) => (
          <TextInput
            {...field}
            // The dialog gives the focus to the element with this attribute.
            ref={(input) => input?.setAttribute('autofocus', '')}
            value={name}
            maxLength={200}
            onFocus={(event) => {
              const dot = event.target.value.lastIndexOf('.');
              event.target.setSelectionRange(0, dot > 0 ? dot : event.target.value.length);
            }}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
    </ConfirmDialog>
  );
}

/** Picks a folder of the server to move or copy into. */
export function FolderDialog(props: { serverId: string; title: string; verb: 'Move' | 'Copy'; from: string; paths: string[]; onConfirm: (folder: string) => Promise<unknown>; onClose: () => void }) {
  const [folder, setFolder] = useState(props.from);
  const { data, error, reload } = useLoad<FileList>(serverPath(props.serverId, `/files?path=${encodeURIComponent(folder)}`));
  const folders = data?.entries.filter((entry) => entry.kind === 'folder' && !props.paths.includes(join(folder, entry.name)));
  return (
    <ConfirmDialog
      title={props.title}
      confirm={`${props.verb} here`}
      disabled={!data || (props.verb === 'Move' && folder === props.from)}
      onConfirm={() => props.onConfirm(folder)}
      onClose={props.onClose}
    >
      <nav aria-label="Target folder" className="flex flex-wrap items-center gap-1 font-semibold text-ink">
        <Crumbs
          root={props.serverId}
          path={folder}
          item={(path, label) => (
            <button type="button" className="rounded px-1 text-left break-all hover:text-main" onClick={() => setFolder(path)}>
              {label}
            </button>
          )}
        />
      </nav>
      <div className="h-64 overflow-y-auto rounded-lg border border-line bg-page/60 p-1">
        {!folders ? (
          <LoadState error={error} reload={reload} />
        ) : folders.length === 0 ? (
          <p className="p-3">No more folders here.</p>
        ) : (
          <ul>
            {folders.map((entry) => (
              <li key={entry.name}>
                <button type="button" className="flex min-h-10 w-full items-center gap-3 rounded-lg px-2 text-left font-semibold text-ink hover:bg-raised" onClick={() => setFolder(join(folder, entry.name))}>
                  <Folder className="size-5 shrink-0 text-main" aria-hidden />
                  <span className="min-w-0 break-all">{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </ConfirmDialog>
  );
}

export function UnpackDialog({ serverId, path, onClose }: { serverId: string; path: string; onClose: () => void }) {
  const [here, setHere] = useState(false);
  const [name, setName] = useState(nameOf(path).replace(/\.(?:zip|tar\.gz|tgz)$/i, ''));
  const [overwrite, setOverwrite] = useState(false);
  return (
    <ConfirmDialog
      title={`Unpack ${nameOf(path)}`}
      confirm="Unpack"
      disabled={!here && name.trim() === ''}
      onConfirm={() => api.post(serverPath(serverId, '/files/unpack'), { path, folder: here ? null : name.trim(), overwrite: here && overwrite })}
      onClose={onClose}
    >
      <fieldset className="flex flex-col gap-3 text-ink">
        <legend className="sr-only">Where to unpack</legend>
        <label className="flex items-center gap-3 font-semibold">
          <input type="radio" name="where" className="size-5" checked={!here} onChange={() => setHere(false)} /> Into a new folder
        </label>
        {!here && (
          <div className="pl-8">
            <Field label="Folder name">{(field) => <TextInput {...field} value={name} maxLength={200} onChange={(event) => setName(event.target.value)} />}</Field>
          </div>
        )}
        <label className="flex items-center gap-3 font-semibold">
          <input type="radio" name="where" className="size-5" checked={here} onChange={() => setHere(true)} /> Right here, next to the archive
        </label>
        {here && (
          <div className="pl-8">
            <Checkbox checked={overwrite} onChange={(event) => setOverwrite(event.target.checked)}>
              Replace files that already exist
              <span className="block text-sm text-muted">{overwrite ? 'The old versions will be lost.' : 'If a file is already here, nothing is unpacked.'}</span>
            </Checkbox>
          </div>
        )}
      </fieldset>
    </ConfirmDialog>
  );
}
