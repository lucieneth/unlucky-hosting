import { indentWithTab } from '@codemirror/commands';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage } from '@codemirror/language';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { linter, lintGutter } from '@codemirror/lint';
import { openSearchPanel } from '@codemirror/search';
import { Compartment, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import { basicSetup, EditorView } from 'codemirror';
import { Download, Save, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker } from 'react-router';
import type { FileContent } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Button, Card, LoadState, Notice, Switch } from '../../components/ui.tsx';
import { api, ApiFailure, serverPath } from '../../lib/api.ts';
import { formatBytes } from '../../lib/format.ts';
import { useAction, useLoad } from '../../lib/hooks.ts';
import { Crumbs, folderOf } from './FileDialogs.tsx';

const WRAP_KEY = 'uh-wrap-lines';
const checkJson = jsonParseLinter();

function language(name: string): Extension {
  // JSON5 allows comments and more, so its mistakes cannot be shown.
  if (/\.json5$/i.test(name)) return json();
  if (/\.(json|mcmeta)$/i.test(name)) return [json(), lintGutter(), linter((view) => (view.state.doc.toString().trim() === '' ? [] : checkJson(view)))];
  if (/\.ya?ml$/i.test(name)) return yaml();
  if (/\.toml$/i.test(name)) return StreamLanguage.define(toml);
  if (/\.(properties|cfg|conf|ini)$/i.test(name)) return StreamLanguage.define(properties);
  if (/\.(sh|bash)$/i.test(name)) return StreamLanguage.define(shell);
  return [];
}

function TextEditor({ serverId, file, onChanged }: { serverId: string; file: FileContent; onChanged: (isChanged: boolean) => void }) {
  const place = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef({ text: file.content, version: file.version });
  const [isChanged, setIsChanged] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [wrap, setWrap] = useState(() => (localStorage.getItem(WRAP_KEY) ?? (innerWidth < 640 ? 'on' : 'off')) === 'on');
  const wrapping = useRef(new Compartment());
  const action = useAction();
  const name = file.path.split('/').at(-1)!;

  const note = (changed: boolean) => {
    setIsChanged(changed);
    onChanged(changed);
  };
  const save = (overwrite = false) =>
    action.run(async () => {
      const text = view.current!.state.doc.toString();
      try {
        const { version } = await api.put<{ version: string }>(serverPath(serverId, '/files/text'), { path: file.path, content: text, version: overwrite ? null : saved.current.version });
        saved.current = { text, version };
        note(view.current!.state.doc.toString() !== text);
        setConflict(false);
        setJustSaved(true);
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== 'file-changed') throw error;
        setConflict(true);
      }
    });
  const latestSave = useRef(save);
  latestSave.current = save;

  useEffect(() => {
    const editor = new EditorView({
      parent: place.current!,
      doc: file.content,
      extensions: [
        keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => (void latestSave.current(), true) }, indentWithTab]),
        basicSetup,
        // Listed before the theme, so its colors win.
        EditorView.theme(
          {
            '&': { height: '100%', fontSize: '14px', backgroundColor: 'var(--color-side)' },
            '.cm-scroller': { fontFamily: 'var(--font-mono)' },
            '.cm-gutters': { backgroundColor: 'var(--color-side)', color: '#8296bf' },
            '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'rgb(59 77 119 / 0.3)' },
          },
          { dark: true },
        ),
        oneDark,
        language(name),
        wrapping.current.of(wrap ? EditorView.lineWrapping : []),
        EditorView.contentAttributes.of({ 'aria-label': `Contents of ${name}` }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          note(update.state.doc.toString() !== saved.current.text);
          setJustSaved(false);
        }),
      ],
    });
    view.current = editor;
    editor.focus();
    return () => editor.destroy();
    // The editor keeps its own text, it is only made again for another file.
  }, [file]);

  const wrapLines = (on: boolean) => {
    setWrap(on);
    localStorage.setItem(WRAP_KEY, on ? 'on' : 'off');
    view.current?.dispatch({ effects: wrapping.current.reconfigure(on ? EditorView.lineWrapping : []) });
  };

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p role="status" className="mr-auto min-w-0 text-sm text-muted max-sm:w-full">
          {isChanged ? 'Not saved yet' : justSaved ? 'Saved. Most changes need a restart of the server.' : formatBytes(new Blob([saved.current.text]).size)}
        </p>
        <Switch label="Wrap lines" checked={wrap} onChange={wrapLines} />
        <Button
          icon={Search}
          onClick={() => {
            view.current!.focus();
            openSearchPanel(view.current!);
          }}
        >
          Find
        </Button>
        <Button look="main" icon={Save} busy={action.busy} disabled={!isChanged} onClick={() => void save()}>
          Save
        </Button>
      </div>
      {conflict && (
        <Notice
          kind="warn"
          className="mb-3"
          action={
            <Button small onClick={() => void save(true)}>
              Overwrite
            </Button>
          }
        >
          Somebody else, or the server, changed this file since you opened it. Overwrite it with your text, or close it and open it again.
        </Notice>
      )}
      {action.error && (
        <Notice kind="bad" className="mb-3">
          {action.error}
        </Notice>
      )}
      <div ref={place} className="h-[max(20rem,72dvh)] overflow-hidden rounded-lg border border-line" />
    </>
  );
}

/** A text file on the whole tab. It has its own address, so it survives a reload and the Back button closes it. */
export default function Editor({ serverId, path }: { serverId: string; path: string }) {
  const { data, error, reload } = useLoad<FileContent>(serverPath(serverId, `/files/text?path=${encodeURIComponent(path)}`));
  const [isChanged, setIsChanged] = useState(false);
  const blocker = useBlocker(isChanged);
  const leaving = useRef(false);
  const folder = folderOf(path);
  const linkTo = (to: string) => `?${new URLSearchParams(to ? { path: to } : {})}`;

  useEffect(() => {
    if (!isChanged) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [isChanged]);

  return (
    <Card className="p-4 sm:p-5">
      <div className="mb-3 flex items-start justify-between gap-2">
        <nav aria-label="Folder" className="flex min-w-0 flex-wrap items-center gap-1 pt-1.5 font-semibold">
          <Crumbs
            root={serverId}
            path={path}
            item={(to, label) =>
              to === path ? (
                <h2 className="px-1 font-bold break-all">{label}</h2>
              ) : (
                <Link to={linkTo(to)} className="rounded px-1 break-all text-muted hover:text-main">
                  {label}
                </Link>
              )
            }
          />
        </nav>
        <div className="flex shrink-0">
          <a
            href={api.url(serverPath(serverId, `/files/download?path=${encodeURIComponent(path)}`))}
            download
            title="Download"
            aria-label="Download"
            className="grid size-10 place-items-center rounded-lg text-muted hover:bg-raised hover:text-ink sm:size-9"
          >
            <Download className="size-4.5" aria-hidden />
          </a>
          <Link to={linkTo(folder)} title="Close" aria-label="Close" className="grid size-10 place-items-center rounded-lg text-muted hover:bg-raised hover:text-ink sm:size-9">
            <X className="size-4.5" aria-hidden />
          </Link>
        </div>
      </div>
      {data ? <TextEditor serverId={serverId} file={data} onChanged={setIsChanged} /> : <LoadState error={error} reload={reload} />}
      {blocker.state === 'blocked' && (
        <ConfirmDialog
          title="Close without saving?"
          confirm="Throw changes away"
          danger
          onConfirm={async () => {
            leaving.current = true;
            blocker.proceed();
          }}
          onClose={() => {
            // The dialog also closes after the changes were thrown away, and that must not stop the way out.
            if (!leaving.current) blocker.reset();
            leaving.current = false;
          }}
        >
          <p>Your changes in this file will be lost.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}
