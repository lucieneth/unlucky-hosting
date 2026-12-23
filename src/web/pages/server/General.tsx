import { Upload } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import type { ServerSettings } from '../../../shared/api.ts';
import { ServerIcon } from '../../components/ServerIcon.tsx';
import { attempt, toast } from '../../components/toasts.tsx';
import { Button, Field, Notice, SearchInput, Section, Select, Switch, TextArea, TextInput } from '../../components/ui.tsx';
import { api, serverPath, upload } from '../../lib/api.ts';
import { useAction } from '../../lib/hooks.ts';
import { Motd, MOTD_COLORS } from '../../lib/motd.tsx';
import type { SettingsProps } from './Settings.tsx';

const ICON_SIZE = 64;
/** They have their own field here, or only make sense together with something else in the app. */
const SHOWN_ABOVE = new Set(['motd', 'difficulty', 'gamemode', 'max-players', 'white-list', 'view-distance', 'server-port']);

/** Minecraft only takes a PNG of 64 × 64, so any picture is cut to a square and made smaller here. */
async function toIcon(file: File): Promise<Blob> {
  const picture = await createImageBitmap(file).catch(() => {
    throw new Error('This file is not a picture the browser can open. Use PNG, JPG or WebP.');
  });
  const side = Math.min(picture.width, picture.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = ICON_SIZE;
  const context = canvas.getContext('2d')!;
  context.imageSmoothingEnabled = side > ICON_SIZE;
  context.imageSmoothingQuality = 'high';
  context.drawImage(picture, (picture.width - side) / 2, (picture.height - side) / 2, side, side, 0, 0, ICON_SIZE, ICON_SIZE);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('The picture could not be changed to an icon.'))), 'image/png'));
}

function IconPicker({ server }: Pick<SettingsProps, 'server'>) {
  const input = useRef<HTMLInputElement>(null);
  const action = useAction();
  return (
    <div className="flex items-center gap-4">
      <ServerIcon server={server} className="size-16" />
      <div>
        <input
          ref={input}
          type="file"
          accept="image/*"
          hidden
          aria-label="Icon file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void action.run(() => attempt(toIcon(file).then((icon) => upload('PUT', serverPath(server.id, '/icon'), icon)), 'Icon changed.'));
          }}
        />
        <Button icon={Upload} busy={action.busy} onClick={() => input.current?.click()}>
          Change icon
        </Button>
        <p className="mt-1 text-sm text-muted">Players see it in their server list after a restart.</p>
      </div>
    </div>
  );
}

const STYLES = [
  { code: 'l', label: 'Bold', className: 'font-bold' },
  { code: 'o', label: 'Italic', className: 'italic' },
  { code: 'n', label: 'Underlined', className: 'underline' },
  { code: 'r', label: 'Reset', className: '' },
];

function MotdEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const insert = (code: string) => {
    const { selectionStart = value.length, selectionEnd = value.length } = area.current ?? {};
    onChange(`${value.slice(0, selectionStart)}§${code}${value.slice(selectionEnd)}`);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(selectionStart + 2, selectionStart + 2);
    });
  };
  return (
    <div className="flex flex-col gap-2">
      <Field label="Description" hint="Two lines at most. Players see it in their server list.">
        {(props) => (
          <TextArea
            {...props}
            ref={area}
            rows={2}
            maxLength={400}
            value={value}
            onChange={(event) => onChange(event.target.value.split('\n').slice(0, 2).join('\n'))}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Colors and styles">
        {MOTD_COLORS.map(([code, color]) => (
          <button key={code} type="button" title={`§${code}`} aria-label={`Insert color ${code}`} onClick={() => insert(code)} className="size-8 rounded-md border border-line" style={{ backgroundColor: color }} />
        ))}
        {STYLES.map(({ code, label, className }) => (
          <button key={code} type="button" onClick={() => insert(code)} className={`h-8 rounded-md border border-line px-2 text-sm hover:bg-raised ${className}`}>
            {label}
          </button>
        ))}
      </div>
      <div aria-label="Preview" role="img" className="min-h-14 overflow-x-auto rounded-lg border border-line bg-black px-3 py-2 font-title text-sm whitespace-pre text-[#aaaaaa]">
        <Motd text={value} />
      </div>
    </div>
  );
}

function AllSettings({ values, set }: { values: Record<string, string>; set: (key: string, value: string) => void }) {
  const [search, setSearch] = useState('');
  const keys = Object.keys(values)
    .filter((key) => !SHOWN_ABOVE.has(key) && key.includes(search.trim().toLowerCase()))
    .sort();
  return (
    <details className="rounded-xl border border-line bg-panel">
      <summary className="cursor-pointer px-4 py-3 text-lg font-bold sm:px-5">All settings</summary>
      <div className="flex flex-col gap-4 px-4 pb-5 sm:px-5">
        <p className="text-muted">Everything else from server.properties.</p>
        <SearchInput label="Search settings" value={search} onChange={(event) => setSearch(event.target.value)} />
        <div className="grid gap-4 sm:grid-cols-2">
          {keys.map((key) => {
            const value = values[key] ?? '';
            return value === 'true' || value === 'false' ? (
              <Switch key={key} checked={value === 'true'} label={key} onChange={(on) => set(key, String(on))} />
            ) : (
              <Field key={key} label={key}>
                {(props) => <TextInput {...props} type={/password|secret/.test(key) ? 'password' : 'text'} autoComplete="off" value={value} onChange={(event) => set(key, event.target.value)} />}
              </Field>
            );
          })}
        </div>
        {keys.length === 0 && <p className="text-muted">No setting matches your search.</p>}
      </div>
    </details>
  );
}

export function GeneralSettings({ server, settings, loaded }: SettingsProps) {
  const [name, setName] = useState(settings.name);
  const [playerAddress, setPlayerAddress] = useState(settings.playerAddress);
  const [changed, setChanged] = useState<Record<string, string>>({});
  const action = useAction();

  const values = { ...settings.properties, ...changed };
  const get = (key: string, fallback: string) => values[key] ?? fallback;
  const set = (key: string, value: string) => setChanged((old) => ({ ...old, [key]: value }));
  const isChanged = name !== settings.name || playerAddress !== settings.playerAddress || Object.entries(changed).some(([key, value]) => value !== (settings.properties[key] ?? ''));

  const save = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      const saved = await api.patch<ServerSettings>(serverPath(server.id, '/settings'), { name, playerAddress, properties: changed });
      loaded.set(saved);
      setName(saved.name);
      setPlayerAddress(saved.playerAddress);
      setChanged({});
      toast.good(saved.pendingRestart.length > 0 ? 'Saved. It applies after a restart.' : 'Saved.');
    });
  };

  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <Section title="General">
        <div className="flex flex-col gap-5">
          <IconPicker server={server} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">{(props) => <TextInput {...props} maxLength={40} required value={name} onChange={(event) => setName(event.target.value)} />}</Field>
            <Field label="Address for players" hint="What friends type into Minecraft. It is only shown here.">
              {(props) => <TextInput {...props} maxLength={200} placeholder="play.example.com" autoCapitalize="none" value={playerAddress} onChange={(event) => setPlayerAddress(event.target.value)} />}
            </Field>
          </div>
          <MotdEditor value={get('motd', '')} onChange={(value) => set('motd', value)} />
        </div>
      </Section>
      <Section title="Game">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Difficulty">
            {(props) => (
              <Select {...props} value={get('difficulty', 'easy')} onChange={(event) => set('difficulty', event.target.value)}>
                <Options value={get('difficulty', 'easy')} options={{ peaceful: 'Peaceful', easy: 'Easy', normal: 'Normal', hard: 'Hard' }} />
              </Select>
            )}
          </Field>
          <Field label="Game mode">
            {(props) => (
              <Select {...props} value={get('gamemode', 'survival')} onChange={(event) => set('gamemode', event.target.value)}>
                <Options value={get('gamemode', 'survival')} options={{ survival: 'Survival', creative: 'Creative', adventure: 'Adventure', spectator: 'Spectator' }} />
              </Select>
            )}
          </Field>
          <Field label="Max players">
            {(props) => <TextInput {...props} type="number" min={1} max={10000} value={get('max-players', '20')} onChange={(event) => set('max-players', event.target.value)} />}
          </Field>
          <Field label="View distance (chunks)" hint="A lower number helps a slow server the most.">
            {(props) => <TextInput {...props} type="number" min={3} max={32} value={get('view-distance', '10')} onChange={(event) => set('view-distance', event.target.value)} />}
          </Field>
          <Switch checked={get('white-list', 'false') === 'true'} label="Only players on the whitelist can join" onChange={(on) => set('white-list', String(on))} />
        </div>
      </Section>
      <AllSettings values={values} set={set} />
      {action.error && <Notice kind="bad">{action.error}</Notice>}
      <div className="sticky bottom-0 -mx-1 flex justify-end bg-page/90 px-1 py-3">
        <Button type="submit" busy={action.busy} disabled={!isChanged}>
          Save changes
        </Button>
      </div>
    </form>
  );
}

/** Keeps a value the app does not know, such as an old numeric difficulty. */
function Options({ value, options }: { value: string; options: Record<string, string> }) {
  return (
    <>
      {!(value in options) && <option value={value}>{value}</option>}
      {Object.entries(options).map(([id, label]) => (
        <option key={id} value={id}>
          {label}
        </option>
      ))}
    </>
  );
}
