import { Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { PortOverview, ServerPort, ServerSettings } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { attempt, toast } from '../../components/toasts.tsx';
import { Button, Field, IconButton, LoadState, Notice, Section, Select, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { useAction, useLoad } from '../../lib/hooks.ts';
import { PORT_PURPOSE, PortSelect, RegisterPortButton } from '../Ports.tsx';
import type { SettingsProps } from './Settings.tsx';

function AddPortDialog({ ports, path, onDone, onClose }: { ports: PortOverview; path: string; onDone: () => Promise<unknown>; onClose: () => void }) {
  const [purpose, setPurpose] = useState<'voice' | 'map' | 'other'>('voice');
  const [label, setLabel] = useState('');
  const [port, setPort] = useState<number | null>(ports.ports.find((row) => row.status === 'free')?.port ?? null);
  return (
    <ConfirmDialog
      title="Add a port"
      confirm="Add"
      disabled={port === null}
      onConfirm={async () => {
        await api.post(path, { port, purpose, label: label.trim() || PORT_PURPOSE[purpose] });
        await onDone();
      }}
      onClose={onClose}
    >
      <p>For add-ons that need their own port. Set the same number in the settings of the add-on.</p>
      <div className="flex flex-col gap-4 text-ink">
        <Field label="Used for">
          {(props) => (
            <Select {...props} value={purpose} onChange={(event) => setPurpose(event.target.value as typeof purpose)}>
              <option value="voice">Voice chat</option>
              <option value="map">Map</option>
              <option value="other">Other</option>
            </Select>
          )}
        </Field>
        <Field label="Description (optional)">{(props) => <TextInput {...props} maxLength={60} placeholder="BlueMap" value={label} onChange={(event) => setLabel(event.target.value)} />}</Field>
        <Field label="Port">{(props) => <PortSelect {...props} ports={ports} value={port} onChange={setPort} />}</Field>
      </div>
    </ConfirmDialog>
  );
}

export function NetworkSettings({ server, settings, loaded }: SettingsProps) {
  const overview = useLoad<PortOverview>('/ports');
  const [port, setPort] = useState(server.port);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ServerPort | null>(null);
  const action = useAction();
  const others = settings.ports.filter((entry) => entry.purpose !== 'game');
  const unregistered = overview.data?.ports.filter((row) => row.unregistered && row.serverId === server.id) ?? [];
  const isUp = server.processState !== 'stopped' && server.processState !== 'crashed';
  const reload = () => Promise.all([loaded.reload(), overview.reload()]);

  if (!overview.data) return <LoadState error={overview.error} reload={overview.reload} />;
  const save = () =>
    action.run(async () => {
      loaded.set(await api.put<ServerSettings>(serverPath(server.id, '/port'), { port }));
      await overview.reload();
      toast.good(isUp ? 'Saved. It applies after a restart.' : 'Saved.');
    });
  return (
    <div className="flex flex-col gap-4">
      <Section title="Main port" hint="Players connect to this one.">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Field label="Port">{(props) => <PortSelect {...props} ports={overview.data!} value={port} own={server.port} onChange={setPort} />}</Field>
          {port !== server.port && (
            <Notice kind="warn">
              Players will need the new address. Change the DNS record or tell them the new port
              {server.playerAddress && <>, and update {server.playerAddress} in General</>}.
            </Notice>
          )}
          {action.error && <Notice kind="bad">{action.error}</Notice>}
          <div className="flex justify-end">
            <Button type="submit" busy={action.busy} disabled={port === null || port === server.port}>
              Change port
            </Button>
          </div>
        </form>
      </Section>
      <Section
        title="Other ports"
        action={
          <Button icon={Plus} onClick={() => setAdding(true)}>
            Add port
          </Button>
        }
      >
        {others.length + unregistered.length === 0 ? (
          <p className="text-muted">Voice chat or a web map needs its own port. There are none yet.</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {others.map((entry) => (
              <li key={entry.port} className="flex items-center gap-3 rounded-lg border border-line bg-page/50 py-1.5 pr-1.5 pl-3">
                <span className="font-mono">{entry.port}</span>
                <span className="min-w-0 flex-1 break-words">
                  {entry.label} {entry.label !== PORT_PURPOSE[entry.purpose] && <span className="text-sm text-muted">({PORT_PURPOSE[entry.purpose]})</span>}
                </span>
                <IconButton icon={Trash2} label={`Remove port ${entry.port}`} onClick={() => setRemoving(entry)} />
              </li>
            ))}
            {unregistered.map((row) => (
              <li key={row.port} className="flex items-center gap-3 rounded-lg border border-line bg-page/50 py-1.5 pr-1.5 pl-3">
                <span className="font-mono">{row.port}</span>
                <span className="min-w-0 flex-1 break-words">
                  {row.label ?? PORT_PURPOSE[row.purpose ?? 'other']} <span className="block text-sm text-warn">Open, but not registered yet</span>
                </span>
                <RegisterPortButton row={row} serverId={server.id} reload={reload} />
              </li>
            ))}
          </ul>
        )}
      </Section>
      {overview.data.unreachable
        .filter((entry) => entry.serverId === server.id)
        .map((entry) => (
          <Notice key={entry.port} kind="warn">
            {entry.message}
          </Notice>
        ))}
      {adding && <AddPortDialog ports={overview.data} path={serverPath(server.id, '/ports')} onDone={reload} onClose={() => setAdding(false)} />}
      {removing && (
        <ConfirmDialog
          title={`Remove port ${removing.port}?`}
          confirm="Remove"
          danger
          onConfirm={() => attempt(api.delete(serverPath(server.id, `/ports/${removing.port}`)).then(reload))}
          onClose={() => setRemoving(null)}
        >
          <p>Another server can take it then. {removing.label} stops working from outside if it still uses this port.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
