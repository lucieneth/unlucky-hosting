import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import logo from '../assets/logo.webp';
import { Button, ButtonLink, Card, Field, Loading, Notice, TextInput } from '../components/ui.tsx';
import type { InviteInfo } from '../../shared/api.ts';
import { api, messageOf } from '../lib/api.ts';
import { useAction, useTitle } from '../lib/hooks.ts';
import { useSession } from '../lib/session.tsx';

export const PASSWORD_HINT = 'At least 10 characters.';
const SAME_ERROR = 'The passwords are not the same.';

function Page({ title, children }: { title: string; children: ReactNode }) {
  useTitle(title);
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 p-4">
      <img src={logo} alt="Unlucky Hosting" className="h-auto w-64" />
      <Card className="w-full max-w-sm p-5 sm:p-6">
        <h1 className="font-title mb-4 text-xl">{title}</h1>
        {children}
      </Card>
    </main>
  );
}

function Form({ button, submit, children }: { button: string; submit: (values: FormData) => Promise<unknown>; children: ReactNode }) {
  const action = useAction();
  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void action.run(() => submit(values));
  };
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      {children}
      {action.error && <Notice kind="bad">{action.error}</Notice>}
      <Button type="submit" look="main" busy={action.busy}>
        {button}
      </Button>
    </form>
  );
}

const text = (values: FormData, name: string) => String(values.get(name) ?? '');

function newPassword(values: FormData): string {
  if (text(values, 'password') !== text(values, 'again')) throw new Error(SAME_ERROR);
  return text(values, 'password');
}

export function NewPasswordFields({ label = 'Password' }: { label?: string }) {
  return (
    <>
      <Field label={label} hint={PASSWORD_HINT}>
        {(props) => <TextInput {...props} type="password" name="password" autoComplete="new-password" minLength={10} maxLength={200} required />}
      </Field>
      <Field label={`${label} again`}>{(props) => <TextInput {...props} type="password" name="again" autoComplete="new-password" required />}</Field>
    </>
  );
}

export function LoginPage() {
  const { refresh } = useSession();
  return (
    <Page title="Sign in">
      <Form
        button="Sign in"
        submit={async (values) => {
          await api.post('/login', { name: text(values, 'name'), password: text(values, 'password') });
          await refresh();
        }}
      >
        <Field label="Name">{(props) => <TextInput {...props} name="name" autoComplete="username" autoCapitalize="none" autoFocus required />}</Field>
        <Field label="Password">{(props) => <TextInput {...props} type="password" name="password" autoComplete="current-password" required />}</Field>
      </Form>
    </Page>
  );
}

export function SetupPage() {
  const { refresh } = useSession();
  return (
    <Page title="Create the first admin">
      <Form
        button="Create account"
        submit={async (values) => {
          await api.post('/setup', { code: text(values, 'code').trim(), name: text(values, 'name'), password: newPassword(values) });
          await refresh();
        }}
      >
        <Field label="Setup code" hint="You will find it in the log of the container.">
          {(props) => <TextInput {...props} name="code" className="font-mono" autoCapitalize="none" autoFocus required />}
        </Field>
        <Field label="Your name">{(props) => <TextInput {...props} name="name" autoComplete="username" autoCapitalize="none" maxLength={32} required />}</Field>
        <NewPasswordFields />
      </Form>
    </Page>
  );
}

export function InvitePage() {
  const { refresh } = useSession();
  const navigate = useNavigate();
  // The token is behind #, so it never gets into the logs of a server or a proxy.
  const [token] = useState(() => location.hash.slice(1));
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.post<InviteInfo>('/invites/check', { token }).then(setInvite, (failure: unknown) => setError(messageOf(failure)));
  }, [token]);

  return (
    <Page title={invite ? `Welcome, ${invite.name}` : 'Invitation'}>
      {error ? (
        <div className="flex flex-col gap-4">
          <Notice kind="bad">{error}</Notice>
          <ButtonLink to="/">Go to sign in</ButtonLink>
        </div>
      ) : !invite ? (
        <Loading />
      ) : (
        <Form
          button="Save and sign in"
          submit={async (values) => {
            await api.post('/invites/accept', { token, password: newPassword(values) });
            await refresh();
            void navigate('/', { replace: true });
          }}
        >
          <p className="text-muted">Choose a password for your account. You will sign in as {invite.name}.</p>
          <input type="text" name="username" autoComplete="username" value={invite.name} readOnly hidden />
          <NewPasswordFields />
        </Form>
      )}
    </Page>
  );
}
