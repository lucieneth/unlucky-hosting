import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Button, Field, Section, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import type { SettingsProps } from './Settings.tsx';

export function DeleteSettings({ server }: SettingsProps) {
  const [asking, setAsking] = useState(false);
  const [name, setName] = useState('');
  return (
    <Section title="Delete server">
      <p className="mb-4 text-muted">The server stops, a final backup is saved and then its folder is deleted. You can bring it back from New server.</p>
      <Button icon={Trash2} disabled={server.job !== null} onClick={() => setAsking(true)}>
        Delete {server.name}…
      </Button>
      {asking && (
        <ConfirmDialog
          title={`Delete ${server.name}?`}
          confirm="Delete server"
          danger
          disabled={name.trim() !== server.name}
          onConfirm={() => api.delete(serverPath(server.id), { confirmName: name.trim() })}
          onClose={() => {
            setAsking(false);
            setName('');
          }}
        >
          <p>A final backup is saved first. If the backup fails, nothing is deleted.</p>
          <div className="text-ink">
            <Field label={`Type ${server.name} to confirm`}>
              {(props) => <TextInput {...props} autoComplete="off" autoCapitalize="none" value={name} onChange={(event) => setName(event.target.value)} />}
            </Field>
          </div>
        </ConfirmDialog>
      )}
    </Section>
  );
}
