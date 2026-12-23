import { indentWithTab } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage } from '@codemirror/language';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import type { Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import { basicSetup, EditorView } from 'codemirror';
import { Save } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useBlocker } from 'react-router';
import type { FileContent } from '../../../shared/api.ts';
import { ConfirmDialog, Dialog, DialogButtons } from '../../components/dialog.tsx';
import { Button, LoadState, Notice } from '../../components/ui.tsx';
import { api, ApiFailure, serverPath } from '../../lib/api.ts';
import { useAction, useLoad } from '../../lib/hooks.ts';

function language(name: string): Extension {
  if (/\.(json5?|mcmeta)$/i.test(name)) return json();
  if (/\.ya?ml$/i.test(name)) return yaml();
  if (/\.toml$/i.test(name)) return StreamLanguage.define(toml);
  if (/\.(properties|cfg|conf|ini)$/i.test(name)) return StreamLanguage.define(properties);
  if (/\.(sh|bash)$/i.test(name)) return StreamLanguage.define(shell);
  return [];
}

function TextEditor({ serverId, file, onChanged, onClose }: { serverId: string; file: FileContent; onChanged: (isChanged: boolean) => void; onClose: () => void }) {
  const place = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const saved = useRef({ text: file.content, version: file.version });
  const [isChanged, setIsChanged] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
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

  return (
    <>
      <div ref={place} className="h-[min(60dvh,40rem)] overflow-hidden rounded-lg border border-line" />
      {conflict && (
        <Notice
          kind="warn"
          className="mt-3"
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
        <Notice kind="bad" className="mt-3">
          {action.error}
        </Notice>
      )}
      <DialogButtons>
        <p role="status" className="mr-auto self-center text-sm text-muted">
          {isChanged ? 'Not saved yet' : justSaved ? 'Saved. Most changes need a restart of the server.' : ''}
        </p>
        <Button onClick={onClose}>Close</Button>
        <Button look="main" icon={Save} busy={action.busy} disabled={!isChanged} onClick={() => void save()}>
          Save
        </Button>
      </DialogButtons>
    </>
  );
}

export default function EditorDialog({ serverId, path, onClose }: { serverId: string; path: string; onClose: () => void }) {
  const { data, error, reload } = useLoad<FileContent>(serverPath(serverId, `/files/text?path=${encodeURIComponent(path)}`));
  const [isChanged, setIsChanged] = useState(false);
  const [asking, setAsking] = useState(false);
  const blocker = useBlocker(isChanged);

  useEffect(() => {
    if (!isChanged) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener('beforeunload', warn);
    return () => removeEventListener('beforeunload', warn);
  }, [isChanged]);

  const close = () => (isChanged ? setAsking(true) : onClose());
  return (
    <Dialog wide title={path} onClose={close}>
      {data ? <TextEditor serverId={serverId} file={data} onChanged={setIsChanged} onClose={close} /> : <LoadState error={error} reload={reload} />}
      {(asking || blocker.state === 'blocked') && (
        <ConfirmDialog
          title="Close without saving?"
          confirm="Throw changes away"
          danger
          onConfirm={async () => {
            if (blocker.state === 'blocked') blocker.proceed();
            else onClose();
          }}
          onClose={() => {
            setAsking(false);
            if (blocker.state === 'blocked') blocker.reset();
          }}
        >
          <p>Your changes in this file will be lost.</p>
        </ConfirmDialog>
      )}
    </Dialog>
  );
}
