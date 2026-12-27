import { LogOut } from 'lucide-react';
import { useRef } from 'react';
import type { Device } from '../../shared/api.ts';
import { SOURCE_URL } from '../../shared/source.ts';
import { attempt, toast } from '../components/toasts.tsx';
import { Button, Chip, Field, LoadState, Notice, PageTitle, Section, TextInput } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { deviceName, formatDate } from '../lib/format.ts';
import { useAction, useLoad, useTitle } from '../lib/hooks.ts';
import { useSession } from '../lib/session.tsx';
import { NewPasswordFields } from './SignIn.tsx';

function PasswordForm({ onDone }: { onDone: () => Promise<void> }) {
  const form = useRef<HTMLFormElement>(null);
  const action = useAction();
  return (
    <form
      ref={form}
      className="flex max-w-md flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        void action.run(async () => {
          if (values.get('password') !== values.get('again')) throw new Error('The passwords are not the same.');
          await api.post('/me/password', { current: values.get('current'), password: values.get('password') });
          form.current?.reset();
          toast.good('Password changed. Other devices were signed out.');
          await onDone();
        });
      }}
    >
      <Field label="Current password">{(props) => <TextInput {...props} type="password" name="current" autoComplete="current-password" required />}</Field>
      <NewPasswordFields label="New password" />
      {action.error && <Notice kind="bad">{action.error}</Notice>}
      <div>
        <Button type="submit" busy={action.busy}>
          Change password
        </Button>
      </div>
    </form>
  );
}

export function AccountPage() {
  useTitle('Your account');
  const { me, signOut } = useSession();
  const devices = useLoad<Device[]>('/me/devices');
  return (
    <>
      <PageTitle
        action={
          <Button icon={LogOut} onClick={() => void attempt(signOut())}>
            Sign out
          </Button>
        }
      >
        {me?.name}
      </PageTitle>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Section title="Signed-in devices">
          {!devices.data ? (
            <LoadState error={devices.error} reload={devices.reload} />
          ) : (
            <ul className="flex flex-col gap-2">
              {devices.data.map((device) => (
                <li key={device.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-page/50 p-3">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="flex flex-wrap items-center gap-2 font-bold">
                      {deviceName(device.device)} {device.current && <Chip className="py-0">This device</Chip>}
                    </p>
                    <p className="text-sm break-words text-muted">
                      Last used {formatDate(device.lastSeenAt)} from {device.ip}
                    </p>
                  </div>
                  {!device.current && (
                    <Button small aria-label={`Sign out ${deviceName(device.device)}, last used ${formatDate(device.lastSeenAt)}`} onClick={() => void attempt(api.delete(`/me/devices/${encodeURIComponent(device.id)}`).then(devices.reload), 'Signed out.')}>
                      Sign out
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
        <Section title="Password">
          <PasswordForm onDone={devices.reload} />
        </Section>
      </div>
      <p className="mt-6 text-sm text-muted">
        Unlucky Hosting is free software under the AGPL-3.0 license.{' '}
        <a href={SOURCE_URL} target="_blank" rel="noreferrer" className="font-semibold underline hover:text-ink">
          Source code
        </a>
      </p>
    </>
  );
}
