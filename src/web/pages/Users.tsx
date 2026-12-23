import { Link2, Pencil, Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import type { Invite, User } from '../../shared/api.ts';
import { CopyButton } from '../components/CopyButton.tsx';
import { ConfirmDialog, Dialog, DialogButtons } from '../components/dialog.tsx';
import { attempt } from '../components/toasts.tsx';
import { Button, Chip, Field, IconButton, LoadState, Notice, PageTitle, Select, Switch, TextInput } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { useLoad, useTitle } from '../lib/hooks.ts';
import { useLive } from '../lib/live.ts';
import { useMe } from '../lib/session.tsx';

type Role = User['grants'][number]['role'];
const ROLES: Record<Role, string> = { operator: 'Operator', manager: 'Manager' };
const MANAGER_WARNING = 'All servers share one container. Anyone who can add mods or plugins could reach the files of every server.';

function UserDialog({ user, onSaved, onClose }: { user: User | null; onSaved: (invite: Invite | null) => Promise<void>; onClose: () => void }) {
  const me = useMe();
  const { servers } = useLive();
  const [name, setName] = useState(user?.name ?? '');
  const [isAdmin, setIsAdmin] = useState(user?.isAdmin ?? false);
  const [grants, setGrants] = useState<Record<string, Role>>(() => Object.fromEntries((user?.grants ?? []).map((grant) => [grant.serverId, grant.role])));

  const save = async () => {
    const body = { name: name.trim(), isAdmin, grants: isAdmin ? [] : Object.entries(grants).map(([serverId, role]) => ({ serverId, role })) };
    if (user) {
      await api.patch(`/users/${encodeURIComponent(user.id)}`, body);
      await onSaved(null);
    } else {
      await onSaved(await api.post<Invite>('/users', body));
    }
  };
  return (
    <ConfirmDialog title={user ? `Edit ${user.name}` : 'Invite a user'} confirm={user ? 'Save' : 'Create invite link'} onConfirm={save} onClose={onClose}>
      <div className="flex flex-col gap-5 text-ink">
        <Field label="Name" hint={user ? undefined : 'They sign in with it and choose their own password.'}>
          {(props) => <TextInput {...props} maxLength={32} required autoCapitalize="none" autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />}
        </Field>
        <Switch checked={isAdmin} disabled={user?.id === me.id} label="Admin" hint="Can do everything, on every server." onChange={setIsAdmin} />
        {!isAdmin && (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 font-semibold">Access to servers</legend>
            {(servers ?? []).map((server) => (
              <label key={server.id} className="flex items-center gap-3">
                <span className="min-w-0 flex-1 break-words">{server.name}</span>
                <Select
                  className="w-40"
                  value={grants[server.id] ?? ''}
                  onChange={(event) => {
                    const { [server.id]: _old, ...rest } = grants;
                    setGrants(event.target.value ? { ...rest, [server.id]: event.target.value as Role } : rest);
                  }}
                >
                  <option value="">No access</option>
                  <option value="operator">Operator</option>
                  <option value="manager">Manager</option>
                </Select>
              </label>
            ))}
            {servers?.length === 0 && <p className="text-muted">There are no servers yet. You can add access later.</p>}
            <p className="mt-1 text-sm text-muted">Operator: start, stop, console and players. Manager: also files, backups, schedules and settings.</p>
          </fieldset>
        )}
        {!isAdmin && Object.values(grants).includes('manager') && <Notice kind="warn">{MANAGER_WARNING}</Notice>}
      </div>
    </ConfirmDialog>
  );
}

function InviteDialog({ invite, onClose }: { invite: Invite; onClose: () => void }) {
  const link = `${location.origin}/invite#${invite.token}`;
  return (
    <Dialog title={`Invite link for ${invite.user.name}`} onClose={onClose}>
      <p className="mb-3 text-muted">Send it only to {invite.user.name}. It works once, until {formatDate(invite.expiresAt)}. You will not see it again.</p>
      <TextInput readOnly aria-label="Invite link" className="font-mono text-sm" value={link} onFocus={(event) => event.target.select()} />
      <DialogButtons>
        <Button onClick={onClose}>Close</Button>
        <CopyButton wide text={link} label="Copy link" />
      </DialogButtons>
    </Dialog>
  );
}

export default function UsersPage() {
  useTitle('Users');
  const me = useMe();
  const { servers } = useLive();
  const { data, error, reload } = useLoad<User[]>('/users');
  const [editing, setEditing] = useState<'new' | User | null>(null);
  const [removing, setRemoving] = useState<User | null>(null);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const serverName = (id: string) => servers?.find((server) => server.id === id)?.name ?? id;
  const newLink = async (user: User) => {
    setInvite(await api.post<Invite>(`/users/${encodeURIComponent(user.id)}/invite`));
    await reload();
  };

  return (
    <>
      <PageTitle
        action={
          <Button look="main" icon={UserPlus} onClick={() => setEditing('new')}>
            Invite a user
          </Button>
        }
      >
        Users
      </PageTitle>
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : (
        <ul className="flex flex-col gap-2">
          {data.map((user) => (
            <li key={user.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-line bg-panel p-4">
              <div className="min-w-0 flex-1 basis-60">
                <p className="flex flex-wrap items-center gap-2 text-lg font-bold">
                  <span className="break-all">{user.name}</span>
                  {user.isAdmin && <Chip className="py-0">Admin</Chip>}
                  {user.id === me.id && <Chip className="py-0">You</Chip>}
                  {user.status === 'invited' && <Chip className="py-0 text-warn">Invited</Chip>}
                </p>
                <p className="text-sm break-words text-muted">
                  {user.isAdmin ? 'All servers' : user.grants.length === 0 ? 'No servers' : user.grants.map((grant) => `${serverName(grant.serverId)} (${ROLES[grant.role]})`).join(', ')}
                </p>
                <p className="text-sm text-muted">{user.lastSeenAt ? `Last seen ${formatDate(user.lastSeenAt)}` : 'Has not signed in yet'}</p>
              </div>
              <div className="flex items-center gap-1">
                {user.id !== me.id && <IconButton icon={Link2} label={`New invite link for ${user.name}`} onClick={() => (user.status === 'invited' ? void attempt(newLink(user)) : setResetting(user))} />}
                <IconButton icon={Pencil} label={`Edit ${user.name}`} onClick={() => setEditing(user)} />
                {user.id !== me.id && <IconButton icon={Trash2} label={`Delete ${user.name}`} onClick={() => setRemoving(user)} />}
              </div>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <UserDialog
          user={editing === 'new' ? null : editing}
          onSaved={async (created) => {
            await reload();
            if (created) setInvite(created);
          }}
          onClose={() => setEditing(null)}
        />
      )}
      {invite && !editing && !resetting && <InviteDialog invite={invite} onClose={() => setInvite(null)} />}
      {resetting && (
        <ConfirmDialog title={`New password for ${resetting.name}?`} confirm="Create link" onConfirm={() => newLink(resetting)} onClose={() => setResetting(null)}>
          <p>You get a link where {resetting.name} chooses a new password. The old password works until the link is used.</p>
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          title={`Delete ${removing.name}?`}
          confirm="Delete account"
          danger
          onConfirm={async () => {
            await api.delete(`/users/${encodeURIComponent(removing.id)}`);
            await reload();
          }}
          onClose={() => setRemoving(null)}
        >
          <p>{removing.name} is signed out everywhere and loses access to all servers.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
