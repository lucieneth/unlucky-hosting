import {
  Empty, InstallModsBody, JobStarted, Mod, ModFileQuery, ModList, ModPlan, ModPlanQuery, ModSearch, ModSearchQuery, SwitchModBody, UpdateModsBody, UploadModQuery,
} from '../../shared/api.ts';
import type { Api, Context } from '../http.ts';
import { record, type Services } from '../services.ts';

export function modRoutes(api: Api, services: Services): void {
  const { mods, store, jobs } = services;
  const idle = (ctx: Context<unknown>) => jobs.assertIdle(ctx.serverId, store.get(ctx.serverId).name);

  api.route({ method: 'GET', path: '/servers/:id/mods', access: 'manager', summary: 'Installed mods or plugins', response: ModList }, (ctx) => mods.list(ctx.serverId));
  api.route({ method: 'POST', path: '/servers/:id/mods/check', access: 'manager', summary: 'Look for updates now', response: ModList }, async (ctx) => {
    await mods.check(ctx.serverId);
    return mods.list(ctx.serverId);
  });
  api.route(
    { method: 'GET', path: '/servers/:id/mods/search', access: 'manager', summary: 'Search a catalogue for this version and software', query: ModSearchQuery, response: ModSearch },
    (ctx) => mods.search(ctx.serverId, ctx.query.source, ctx.query.query, ctx.query.offset),
  );
  api.route(
    { method: 'GET', path: '/servers/:id/mods/plan', access: 'manager', summary: 'What would be installed, with everything it needs', query: ModPlanQuery, response: ModPlan },
    (ctx) => mods.plan(ctx.serverId, ctx.query.source, ctx.query.projectId),
  );
  api.route(
    { method: 'POST', path: '/servers/:id/mods/install', access: 'manager', summary: 'Install mods or plugins', body: InstallModsBody, response: JobStarted },
    async (ctx) => {
      idle(ctx);
      const job = await mods.install(ctx.serverId, ctx.body.source, ctx.body.items);
      record(services, ctx.user, ctx.serverId, 'mods.install', job.title);
      return { jobId: job.id };
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/mods/update', access: 'manager', summary: 'Update some or all of them', body: UpdateModsBody, response: JobStarted },
    async (ctx) => {
      idle(ctx);
      const job = await mods.update(ctx.serverId, ctx.body.files);
      record(services, ctx.user, ctx.serverId, 'mods.update', job.title);
      return { jobId: job.id };
    },
  );
  api.route({ method: 'POST', path: '/servers/:id/mods/undo', access: 'manager', summary: 'Take back the last update', response: JobStarted }, async (ctx) => {
    idle(ctx);
    const job = await mods.undo(ctx.serverId);
    record(services, ctx.user, ctx.serverId, 'mods.undo', 'Took back the last update');
    return { jobId: job.id };
  });
  api.route({ method: 'PATCH', path: '/servers/:id/mods', access: 'manager', summary: 'Turn one on or off', body: SwitchModBody, response: Mod }, async (ctx) => {
    idle(ctx);
    const mod = await mods.setEnabled(ctx.serverId, ctx.body.file, ctx.body.enabled);
    record(services, ctx.user, ctx.serverId, 'mods.switch', `Turned ${ctx.body.enabled ? 'on' : 'off'} ${mod.name}`);
    return mod;
  });
  api.route({ method: 'DELETE', path: '/servers/:id/mods', access: 'manager', summary: 'Delete one', query: ModFileQuery, response: Empty }, async (ctx) => {
    idle(ctx);
    const name = await mods.remove(ctx.serverId, ctx.query.file);
    record(services, ctx.user, ctx.serverId, 'mods.delete', `Deleted ${name}`);
    return {};
  });
  api.route(
    { method: 'POST', path: '/servers/:id/mods/upload', access: 'manager', summary: 'Upload a .jar file', query: UploadModQuery, response: Empty, upload: true },
    async (ctx) => {
      idle(ctx);
      await mods.upload(ctx.serverId, ctx.query.name, ctx.query.overwrite === 'true', ctx.upload);
      record(services, ctx.user, ctx.serverId, 'mods.upload', `Uploaded ${ctx.query.name}`);
      return {};
    },
  );
}
