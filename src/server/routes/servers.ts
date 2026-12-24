import path from 'node:path';
import { z } from 'zod';
import {
  AddPortBody,
  BlockPortBody,
  CommandBody,
  Detection,
  Empty,
  EulaBody,
  GameVersion,
  GeneralBody,
  ImportBody,
  ImportFolder,
  ImportResult,
  InstallableSoftware,
  LogContent,
  LogFile,
  MainPortBody,
  MaybeJobStarted,
  MovePortBody,
  NewServerBody,
  NewServerDefaults,
  PerformanceBody,
  PlayerActionBody,
  Players,
  PortOverview,
  Server,
  ServerPort,
  ServerResources,
  ServerSettings,
  SleepBody,
  StartBody,
  SystemInfo,
  WhitelistBody,
} from '../../shared/api.ts';
import { badRequest, conflict, notFound } from '../errors.ts';
import { openFile } from '../files.ts';
import type { Api, Context } from '../http.ts';
import { listLogs, logPath, readLog } from '../logs.ts';
import { FolderSizes } from '../resources.ts';
import { ICON_FILE } from '../servers.ts';
import { MAX_ICON_BYTES } from '../server-settings.ts';
import { record, type Services } from '../services.ts';
import { APP_VERSION } from '../version.ts';
import { readAll, sendFile } from './send.ts';

const PLAYER_ACTIONS = {
  kick: 'Kicked',
  ban: 'Banned',
  pardon: 'Unbanned',
  op: 'Made an operator:',
  deop: 'Removed from operators:',
  'whitelist-add': 'Added to the whitelist:',
  'whitelist-remove': 'Removed from the whitelist:',
} as const;

export function serverRoutes(api: Api, services: Services): void {
  const { servers, store, players, settings, importer, ports, sources, newServers } = services;
  const dir = (ctx: Context<unknown>) => store.dir(ctx.serverId);
  const sizes = new FolderSizes();
  api.route({ method: 'GET', path: '/servers/:id/resources', access: 'operator', summary: 'Recent process usage and server folder size', response: ServerResources }, async (ctx) => ({
    ...await sizes.get(dir(ctx)),
    samples: servers.resourceSamples(ctx.serverId),
  }));

  /** Only an admin may start a server that does not fit into the memory. */
  const mayForce = (ctx: Context<unknown, { force: boolean }>) => {
    if (ctx.body.force && ctx.role !== 'admin') throw badRequest('Only an admin can start a server without enough free memory.', 'admin-only');
    return { force: ctx.body.force };
  };

  api.route({ method: 'GET', path: '/servers', access: 'user', summary: 'Servers you have access to', response: z.array(Server) }, (ctx) =>
    servers.list(ctx.user),
  );
  api.route({ method: 'GET', path: '/servers/:id', access: 'operator', summary: 'One server', response: Server }, (ctx) =>
    servers.view(store.get(ctx.serverId), ctx.role),
  );
  api.file({ path: '/servers/:id/icon', access: 'operator', summary: 'The icon of a server as PNG' }, async (ctx) => {
    const icon = await openFile(dir(ctx), ICON_FILE).catch(() => null);
    if (!icon) throw notFound('This server has no icon.');
    if (icon.size > MAX_ICON_BYTES) {
      await icon.close();
      throw notFound('This server has no icon.');
    }
    ctx.reply.header('cache-control', 'private, max-age=31536000, immutable');
    return sendFile(ctx, icon, 'image/png');
  });

  api.route(
    { method: 'POST', path: '/servers/:id/start', access: 'operator', summary: 'Start', body: StartBody, response: MaybeJobStarted },
    async (ctx) => {
      const wasAsleep = store.get(ctx.serverId).asleep;
      const jobId = await services.sleep.wake(ctx.serverId, mayForce(ctx));
      record(services, ctx.user, ctx.serverId, 'server.start', ctx.body.force ? 'Started without enough free memory' : wasAsleep ? 'Woke it up' : 'Started');
      return { jobId };
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/restart', access: 'operator', summary: 'Restart', body: StartBody, response: MaybeJobStarted },
    async (ctx) => {
      const jobId = await servers.restart(ctx.serverId, mayForce(ctx));
      record(services, ctx.user, ctx.serverId, 'server.restart', 'Restarted');
      return { jobId };
    },
  );
  api.route({ method: 'POST', path: '/servers/:id/sleep', access: 'operator', summary: 'Put an empty server to sleep', response: Empty }, async (ctx) => {
    await services.sleep.putToSleep(ctx.serverId);
    record(services, ctx.user, ctx.serverId, 'server.sleep', 'Put it to sleep');
    return {};
  });
  api.route({ method: 'POST', path: '/servers/:id/stop', access: 'operator', summary: 'Save the world and stop', response: Empty }, async (ctx) => {
    await servers.stop(ctx.serverId);
    record(services, ctx.user, ctx.serverId, 'server.stop', 'Stopped');
    return {};
  });
  api.route(
    { method: 'POST', path: '/servers/:id/kill', access: 'operator', summary: 'End a server that does not react to Stop', response: Empty },
    async (ctx) => {
      await servers.kill(ctx.serverId);
      record(services, ctx.user, ctx.serverId, 'server.kill', 'Force stopped');
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/eula', access: 'server-admin', summary: 'Accept the Minecraft EULA', body: EulaBody, response: Empty },
    async (ctx) => {
      await servers.acceptEula(ctx.serverId);
      record(services, ctx.user, ctx.serverId, 'server.eula', 'Accepted the Minecraft EULA');
      return {};
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/command', access: 'operator', summary: 'Send one line to the console', body: CommandBody, response: Empty },
    async (ctx) => {
      const line = await servers.command(ctx.serverId, ctx.body.command);
      record(services, ctx.user, ctx.serverId, 'server.command', `Console: ${line}`);
      return {};
    },
  );

  api.route({ method: 'GET', path: '/servers/:id/logs', access: 'operator', summary: 'Saved logs', response: z.array(LogFile) }, (ctx) => listLogs(dir(ctx)));
  api.route({ method: 'GET', path: '/servers/:id/logs/:name', access: 'operator', summary: 'The end of a saved log', response: LogContent }, (ctx) =>
    readLog(dir(ctx), ctx.params['name']!),
  );
  api.file({ path: '/servers/:id/logs/:name/download', access: 'operator', summary: 'Download a saved log' }, async (ctx) => {
    const name = ctx.params['name']!;
    await logPath(dir(ctx), name);
    return sendFile(ctx, await openFile(dir(ctx), `logs/${name}`));
  });

  // Players

  api.route({ method: 'GET', path: '/servers/:id/players', access: 'operator', summary: 'Players and lists', response: Players }, (ctx) =>
    players.view(ctx.serverId),
  );
  api.route(
    { method: 'POST', path: '/servers/:id/players', access: 'operator', summary: 'Kick, ban, op or whitelist a player', body: PlayerActionBody, response: Empty },
    async (ctx) => {
      const { action, name, reason } = ctx.body;
      services.jobs.assertIdle(ctx.serverId, store.get(ctx.serverId).name);
      await players.act(ctx.serverId, action, name, reason);
      record(services, ctx.user, ctx.serverId, `player.${action}`, `${PLAYER_ACTIONS[action]} ${name}${reason ? ` (${reason})` : ''}`);
      return {};
    },
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/whitelist', access: 'operator', summary: 'Turn the whitelist on or off', body: WhitelistBody, response: Empty },
    async (ctx) => {
      await players.setWhitelist(ctx.serverId, ctx.body.enabled);
      record(services, ctx.user, ctx.serverId, 'player.whitelist', `Turned the whitelist ${ctx.body.enabled ? 'on' : 'off'}`);
      return {};
    },
  );

  // Settings

  api.route({ method: 'GET', path: '/servers/:id/settings', access: 'manager', summary: 'Settings', response: ServerSettings }, (ctx) =>
    settings.view(ctx.serverId),
  );
  api.route(
    { method: 'PATCH', path: '/servers/:id/settings', access: 'manager', summary: 'Change general settings', body: GeneralBody, response: ServerSettings },
    async (ctx) => {
      const changed = await settings.setGeneral(ctx.serverId, ctx.body);
      if (changed.length > 0) record(services, ctx.user, ctx.serverId, 'settings.general', `Changed ${changed.join(', ')}`);
      return settings.view(ctx.serverId);
    },
  );
  api.route(
    { method: 'PATCH', path: '/servers/:id/performance', access: 'server-admin', summary: 'Change memory, Java and its arguments', body: PerformanceBody, response: ServerSettings },
    async (ctx) => {
      const changed = await settings.setPerformance(ctx.serverId, ctx.body);
      if (changed.length > 0) record(services, ctx.user, ctx.serverId, 'settings.performance', `Changed ${changed.join(', ')}`);
      return settings.view(ctx.serverId);
    },
  );
  api.route(
    { method: 'PATCH', path: '/servers/:id/sleep', access: 'server-admin', summary: 'Change when it falls asleep and who can wake it up', body: SleepBody, response: ServerSettings },
    async (ctx) => {
      const changed = settings.setSleep(ctx.serverId, ctx.body);
      if (changed.length > 0) record(services, ctx.user, ctx.serverId, 'settings.sleep', `Changed ${changed.join(', ')}`);
      return settings.view(ctx.serverId);
    },
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/icon', access: 'manager', summary: 'Change the icon (PNG, 64 × 64)', upload: true, response: Empty },
    async (ctx) => {
      await settings.setIcon(ctx.serverId, await readAll(ctx.upload, MAX_ICON_BYTES));
      record(services, ctx.user, ctx.serverId, 'settings.icon', 'Changed the icon');
      return {};
    },
  );
  api.route(
    { method: 'PUT', path: '/servers/:id/port', access: 'server-admin', summary: 'Change the main port', body: MainPortBody, response: ServerSettings },
    async (ctx) => {
      const from = await settings.setMainPort(ctx.serverId, ctx.body.port);
      if (from !== ctx.body.port) record(services, ctx.user, ctx.serverId, 'port.main', `Changed the port from ${from ?? 'none'} to ${ctx.body.port}`);
      void services.dns.sync(false);
      return settings.view(ctx.serverId);
    },
  );
  api.route(
    { method: 'POST', path: '/servers/:id/ports', access: 'server-admin', summary: 'Add another port', body: AddPortBody, response: ServerPort },
    async (ctx) => {
      const added = await settings.addPort(ctx.serverId, ctx.body.port, ctx.body.purpose, ctx.body.label);
      record(services, ctx.user, ctx.serverId, 'port.add', `Added port ${added.port} for ${added.label}`);
      return added;
    },
  );
  api.route({ method: 'DELETE', path: '/servers/:id/ports/:port', access: 'server-admin', summary: 'Free another port', response: Empty }, (ctx) => {
    const port = Number(ctx.params['port']);
    if (!store.removePort(ctx.serverId, port)) throw notFound('This server has no such extra port. The main port can only be changed.');
    record(services, ctx.user, ctx.serverId, 'port.remove', `Removed port ${port}`);
    return {};
  });
  api.route(
    { method: 'POST', path: '/servers/:id/ports/move', access: 'server-admin', summary: 'Move an add-on to a free port', body: MovePortBody, response: Empty },
    async (ctx) => {
      if (servers.isUp(ctx.serverId)) throw conflict('Stop the server first, so it does not overwrite the change.', 'running');
      const moved = await ports.moveAddOn(ctx.serverId, ctx.body.from, ctx.body.to);
      record(services, ctx.user, ctx.serverId, 'port.move', `Moved ${moved.label} from port ${ctx.body.from} to ${ctx.body.to}`);
      return {};
    },
  );

  // The whole machine

  api.route({ method: 'GET', path: '/ports', access: 'admin', summary: 'Every port in the range and who uses it', response: PortOverview }, () => ports.overview());
  api.route(
    { method: 'PUT', path: '/ports/:port', access: 'admin', summary: 'Block or unblock a port', body: BlockPortBody, response: Empty },
    (ctx) => {
      const port = Number(ctx.params['port']);
      if (!ports.inRange(port)) throw notFound('That port is outside the range.');
      store.setBlocked(port, ctx.body.blocked);
      record(services, ctx.user, null, 'port.block', `${ctx.body.blocked ? 'Blocked' : 'Unblocked'} port ${port}`);
      return {};
    },
  );
  api.route({ method: 'GET', path: '/system', access: 'user', summary: 'Version and memory', response: SystemInfo }, () => {
    const { totalMb, availableMb } = servers.hostMemory();
    return { version: APP_VERSION, memoryTotalMb: totalMb, memoryAvailableMb: availableMb, timeZone: services.config.timeZone };
  });

  // Import

  api.route({ method: 'GET', path: '/import', access: 'admin', summary: 'Folders that are not a server yet', response: z.array(ImportFolder) }, () => importer.folders());
  api.route({ method: 'GET', path: '/import/:folder', access: 'admin', summary: 'What is in a folder', response: Detection }, (ctx) =>
    importer.detect(path.basename(ctx.params['folder']!)),
  );
  api.route({ method: 'POST', path: '/import', access: 'admin', summary: 'Take over an existing folder', body: ImportBody, response: ImportResult }, async (ctx) => {
    const server = await importer.import(ctx.body);
    record(services, ctx.user, server.id, 'server.import', `Imported the folder ${server.id}${ctx.body.acceptEula ? ' and accepted the Minecraft EULA' : ''}`);
    return { serverId: server.id, jobId: null };
  });

  // New server

  api.route({ method: 'GET', path: '/new-server', access: 'admin', summary: 'What to fill in for a new server', response: NewServerDefaults }, () => newServers.defaults());
  api.route(
    { method: 'GET', path: '/software/:software/versions', access: 'user', summary: 'Minecraft versions that can be installed, newest first', response: z.array(GameVersion) },
    (ctx) => {
      const software = InstallableSoftware.safeParse(ctx.params['software']);
      if (!software.success) throw notFound('That software does not exist.');
      return sources.versions(software.data);
    },
  );
  api.route({ method: 'POST', path: '/servers', access: 'admin', summary: 'Install a new server', body: NewServerBody, response: ImportResult }, async (ctx) => {
    const result = await newServers.create(ctx.body);
    record(services, ctx.user, null, 'server.install', `Started installing ${ctx.body.name} and accepted the Minecraft EULA`);
    return result;
  });
}
