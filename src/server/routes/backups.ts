import { z } from 'zod';
import { BackupLimitBody, BackupOverview, CreateBackupBody, DeletedServerBackup, DeleteServerBody, Empty, JobStarted, RestoreBody, Schedule, ScheduleBody } from '../../shared/api.ts';
import { formatDateIn } from '../../shared/dates.ts';
import { badRequest, notFound } from '../errors.ts';
import type { Api } from '../http.ts';
import { record, type Services } from '../services.ts';

export function backupRoutes(api: Api, services: Services): void {
  const { backups, restores, scheduler, store } = services;

  // Everything shown here comes from the database, so the backup disks can keep sleeping.
  api.route({ method: 'GET', path: '/servers/:id/backups', access: 'manager', summary: 'Backups of a server', response: BackupOverview }, (ctx) =>
    backups.overview(ctx.serverId),
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/backups/limit', access: 'manager', summary: 'Set how many automatic backups are kept', body: BackupLimitBody, response: Empty },
    (ctx) => {
      const { keep } = ctx.body;
      backups.setKeep(ctx.serverId, keep);
      record(services, ctx.user, ctx.serverId, 'backup.limit', keep === null ? 'Set automatic backups to keep 7 daily and 4 weekly' : `Set automatic backups to keep the newest ${keep}`);
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/backups', access: 'manager', summary: 'Back up now', body: CreateBackupBody, response: JobStarted },
    (ctx) => {
      const jobId = backups.manual(ctx.serverId, ctx.body.note);
      record(services, ctx.user, ctx.serverId, 'backup.create', 'Started a backup');
      return { jobId };
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/backups/:backup/restore', access: 'manager', summary: 'Restore a backup', body: RestoreBody, response: JobStarted },
    (ctx) => {
      const backup = backups.find(ctx.serverId, ctx.params['backup']!);
      const jobId = restores.restore(ctx.serverId, backup.id, ctx.body.scope);
      const what = ctx.body.scope === 'world' ? 'the world' : 'the whole server';
      record(services, ctx.user, ctx.serverId, 'backup.restore', `Restored ${what} from the backup of ${formatDateIn(services.config.timeZone, backup.createdAt)}`);
      return { jobId };
    },
  );

  api.route(
    { method: 'DELETE', path: '/servers/:id', access: 'server-admin', summary: 'Back up and delete a server', body: DeleteServerBody, response: JobStarted },
    (ctx) => {
      const { name } = store.get(ctx.serverId);
      const jobId = restores.delete(ctx.serverId, ctx.body.confirmName);
      record(services, ctx.user, ctx.serverId, 'server.delete', `Deleted the server ${name}`);
      return { jobId };
    },
  );
  api.route({ method: 'GET', path: '/deleted-servers', access: 'admin', summary: 'Backups of deleted servers', response: z.array(DeletedServerBackup) }, () =>
    backups.ofDeletedServers(),
  );
  api.route(
    { method: 'POST', path: '/deleted-servers/:folder/:backup/restore', access: 'admin', summary: 'Put the folder of a deleted server back', response: JobStarted },
    (ctx) => {
      const folder = ctx.params['folder']!;
      const jobId = restores.recover(ctx.params['backup']!, folder);
      record(services, ctx.user, null, 'server.recover', `Restored the folder ${folder} of a deleted server`);
      return { jobId };
    },
  );

  api.route({ method: 'GET', path: '/servers/:id/schedules', access: 'manager', summary: 'Schedules', response: z.array(Schedule) }, (ctx) =>
    scheduler.list(ctx.serverId),
  );
  api.route(
    { method: 'POST', path: '/servers/:id/schedules', access: 'manager', summary: 'Add a schedule', body: ScheduleBody, response: Schedule },
    (ctx) => {
      const schedule = scheduler.create(ctx.serverId, ctx.body);
      record(services, ctx.user, ctx.serverId, 'schedule.create', `Added a schedule: ${describe(schedule)}`);
      return schedule;
    },
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/schedules/:schedule', access: 'manager', summary: 'Change a schedule', body: ScheduleBody, response: Schedule },
    (ctx) => {
      const schedule = scheduler.update(ctx.serverId, scheduleId(ctx.params['schedule']), ctx.body);
      record(services, ctx.user, ctx.serverId, 'schedule.change', `Changed a schedule: ${describe(schedule)}${schedule.enabled ? '' : ' (off)'}`);
      return schedule;
    },
  );
  api.route(
    { method: 'DELETE', path: '/servers/:id/schedules/:schedule', access: 'manager', summary: 'Remove a schedule', response: Empty },
    (ctx) => {
      const schedule = scheduler.get(ctx.serverId, scheduleId(ctx.params['schedule']));
      scheduler.remove(ctx.serverId, schedule.id);
      record(services, ctx.user, ctx.serverId, 'schedule.remove', `Removed a schedule: ${describe(schedule)}`);
      return {};
    },
  );
}

function scheduleId(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw notFound('That schedule no longer exists.');
  return id;
}

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function describe({ action, command, repeat }: Schedule): string {
  const what = action === 'command' ? `run ${command}` : action === 'backup' ? 'back up' : action;
  switch (repeat.kind) {
    case 'daily':
      return `${what} every day at ${repeat.time}`;
    case 'weekly':
      return `${what} every ${repeat.days.map((day) => DAYS[day - 1]).join(', ')} at ${repeat.time}`;
    case 'hours':
      return `${what} every ${repeat.every === 1 ? 'hour' : `${repeat.every} hours`}`;
    default:
      throw badRequest('Unknown repeat.');
  }
}
