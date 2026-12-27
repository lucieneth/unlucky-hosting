import type { AppConfig } from '../supervisor/config.ts';
import type { Accounts, SessionUser } from './accounts.ts';
import type { Audit } from './audit.ts';
import type { Backups } from './backups.ts';
import type { Db, KeyValue } from './db.ts';
import type { Dns } from './dns.ts';
import type { Importer } from './importer.ts';
import type { JavaManager } from './java.ts';
import type { Jobs } from './jobs.ts';
import type { Mods } from './mods.ts';
import type { NewServers } from './new-server.ts';
import type { PlayerLists } from './players.ts';
import type { Ports } from './ports.ts';
import type { Restic } from './restic.ts';
import type { Restores } from './restore.ts';
import type { Scheduler } from './scheduler.ts';
import type { SettingsEditor } from './server-settings.ts';
import type { Servers } from './servers.ts';
import type { Sleep } from './sleep.ts';
import type { SoftwareSources } from './software.ts';
import type { ServerStore } from './store.ts';
import type { SupervisorClient } from './supervisor-client.ts';
import type { AppUpdates } from './updates.ts';

/** Everything the routes work with. Built once in app.ts. */
export interface Services {
  config: AppConfig;
  log: (message: string) => void;
  db: Db;
  kv: KeyValue;
  accounts: Accounts;
  audit: Audit;
  jobs: Jobs;
  java: JavaManager;
  store: ServerStore;
  ports: Ports;
  servers: Servers;
  players: PlayerLists;
  settings: SettingsEditor;
  importer: Importer;
  sources: SoftwareSources;
  newServers: NewServers;
  restic: Restic;
  backups: Backups;
  restores: Restores;
  mods: Mods;
  scheduler: Scheduler;
  sleep: Sleep;
  dns: Dns;
  supervisor: SupervisorClient;
  updater: AppUpdates;
}

/** Writes one line to the history of actions. */
export function record(services: Services, user: SessionUser, serverId: string | null, action: string, summary: string): void {
  const server = serverId === null ? null : { id: serverId, name: services.store.find(serverId)?.name ?? serverId };
  services.audit.record(user.name, server, action, summary);
}
