import { z } from 'zod';
import {
  AcceptInviteBody,
  AuditEntry,
  AuditQuery,
  ChangePasswordBody,
  CreateUserBody,
  Device,
  Empty,
  Invite,
  InviteInfo,
  InviteTokenBody,
  Job,
  LoginBody,
  Me,
  SetupBody,
  SetupStatus,
  UpdateUserBody,
  User,
} from '../../shared/api.ts';
import type { SessionUser } from '../accounts.ts';
import { badRequest, notFound } from '../errors.ts';
import { clearSessionCookie, setSessionCookie, type Api, type Context } from '../http.ts';
import { record, type Services } from '../services.ts';

const me = ({ id, name, isAdmin }: SessionUser) => ({ id, name, isAdmin });

function idParam(ctx: { params: Record<string, string> }, name: string): number {
  const id = Number(ctx.params[name]);
  if (!Number.isSafeInteger(id) || id < 1) throw notFound();
  return id;
}

export function accountRoutes(api: Api, services: Services): void {
  const { accounts, audit, jobs } = services;

  const signIn = (ctx: Context, userId: number) => {
    const token = accounts.createSession(userId, ctx.device, ctx.ip);
    setSessionCookie(ctx, token);
    return me(accounts.findSession(token)!);
  };

  api.route({ method: 'GET', path: '/setup', access: 'public', summary: 'Whether the first admin still has to be created', response: SetupStatus }, () => ({
    needed: accounts.needsSetup(),
  }));
  api.route(
    { method: 'POST', path: '/setup', access: 'public', summary: 'Create the first admin with the code from the log', body: SetupBody, response: Me },
    async (ctx) => {
      const id = await accounts.setup(ctx.body.code, ctx.body.name, ctx.body.password, ctx.ip);
      audit.record(ctx.body.name, null, 'account.setup', 'Created the first admin account');
      return signIn(ctx, id);
    },
  );
  api.route({ method: 'POST', path: '/login', access: 'public', summary: 'Sign in', body: LoginBody, response: Me }, async (ctx) =>
    signIn(ctx, await accounts.login(ctx.body.name, ctx.body.password, ctx.ip)),
  );
  api.route({ method: 'POST', path: '/logout', access: 'user', summary: 'Sign out on this device', response: Empty }, (ctx) => {
    accounts.removeSession(ctx.user.id, ctx.user.sessionId);
    clearSessionCookie(ctx);
    return {};
  });

  // The token travels in the body, so it never ends up in a log.
  api.route(
    { method: 'POST', path: '/invites/check', access: 'public', summary: 'Who an invite link is for', body: InviteTokenBody, response: InviteInfo },
    (ctx) => {
      const { name, expiresAt } = accounts.checkInvite(ctx.body.token, ctx.ip);
      return { name, expiresAt };
    },
  );
  api.route(
    { method: 'POST', path: '/invites/accept', access: 'public', summary: 'Choose a password with an invite link', body: AcceptInviteBody, response: Me },
    async (ctx) => {
      const id = await accounts.acceptInvite(ctx.body.token, ctx.body.password, ctx.ip);
      audit.record(accounts.user(id).name, null, 'account.password', 'Set a password with an invite link');
      return signIn(ctx, id);
    },
  );

  api.route({ method: 'GET', path: '/me', access: 'user', summary: 'The signed-in person', response: Me }, (ctx) => me(ctx.user));
  api.route(
    { method: 'POST', path: '/me/password', access: 'user', summary: 'Change your password', body: ChangePasswordBody, response: Empty },
    async (ctx) => {
      await accounts.changePassword(ctx.user, ctx.body.current, ctx.body.password);
      record(services, ctx.user, null, 'account.password', 'Changed their password');
      return {};
    },
  );
  api.route({ method: 'GET', path: '/me/devices', access: 'user', summary: 'Where you are signed in', response: z.array(Device) }, (ctx) =>
    accounts.devices(ctx.user),
  );
  api.route({ method: 'DELETE', path: '/me/devices/:device', access: 'user', summary: 'Sign out a device', response: Empty }, (ctx) => {
    if (!accounts.removeSession(ctx.user.id, idParam(ctx, 'device'))) throw notFound('That device is already signed out.');
    return {};
  });

  api.route({ method: 'GET', path: '/users', access: 'admin', summary: 'All accounts', response: z.array(User) }, () => accounts.users());
  api.route(
    { method: 'POST', path: '/users', access: 'admin', summary: 'Add a person and get an invite link', body: CreateUserBody, response: Invite },
    (ctx) => {
      checkGrants(ctx.body.grants);
      const id = accounts.createUser(ctx.body.name, ctx.body.isAdmin, ctx.body.grants);
      record(services, ctx.user, null, 'user.create', `Added ${ctx.body.name}`);
      return { user: accounts.user(id), ...accounts.createInvite(id) };
    },
  );
  api.route(
    { method: 'PATCH', path: '/users/:user', access: 'admin', summary: 'Change a person and their access', body: UpdateUserBody, response: User },
    (ctx) => {
      const id = idParam(ctx, 'user');
      if (ctx.body.grants) checkGrants(ctx.body.grants);
      accounts.updateUser(id, ctx.body);
      const user = accounts.user(id);
      record(services, ctx.user, null, 'user.update', `Changed the account of ${user.name}`);
      services.servers.touch();
      return user;
    },
  );
  api.route(
    { method: 'POST', path: '/users/:user/invite', access: 'admin', summary: 'New link for choosing a password', response: Invite },
    (ctx) => {
      const user = accounts.user(idParam(ctx, 'user'));
      const invite = accounts.createInvite(user.id);
      record(services, ctx.user, null, 'user.invite', `Created an invite link for ${user.name}`);
      return { user, ...invite };
    },
  );
  api.route({ method: 'DELETE', path: '/users/:user', access: 'admin', summary: 'Delete an account', response: Empty }, (ctx) => {
    const user = accounts.user(idParam(ctx, 'user'));
    if (user.id === ctx.user.id) throw badRequest('You cannot delete your own account.');
    accounts.deleteUser(user.id);
    record(services, ctx.user, null, 'user.delete', `Deleted the account of ${user.name}`);
    services.servers.touch();
    return {};
  });

  api.route(
    { method: 'GET', path: '/audit', access: 'admin', summary: 'History of actions, newest first', query: AuditQuery, response: z.array(AuditEntry) },
    (ctx) => audit.list(ctx.query),
  );
  api.route({ method: 'GET', path: '/jobs/:job', access: 'user', summary: 'How a longer task is going', response: Job }, (ctx) => {
    const job = jobs.get(ctx.params['job']!);
    const visible = job && (job.serverId === null ? ctx.user.isAdmin : accounts.roleFor(ctx.user, job.serverId) !== null);
    if (!visible) throw notFound();
    return job;
  });

  function checkGrants(grants: { serverId: string }[]): void {
    for (const { serverId } of grants) services.store.get(serverId);
  }
}
