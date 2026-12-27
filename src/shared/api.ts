import { z } from 'zod';

/** Every request and response of the API. The OpenAPI file is generated from these schemas. */

export const JAVA_VERSIONS = [8, 17, 21, 25] as const;
export const SOFTWARE = ['vanilla', 'paper', 'purpur', 'fabric', 'neoforge', 'forge', 'unknown'] as const;
export const MIN_PASSWORD_LENGTH = 10;
export const MIN_MEMORY_MB = 512;

const timestamp = z.number().int().describe('Milliseconds since 1970');
const portNumber = z.number().int().min(1).max(65535);

export const Role = z.enum(['operator', 'manager', 'admin']);
export const GrantRole = z.enum(['operator', 'manager']);
export const Software = z.enum(SOFTWARE);
/** What the application can download by itself. */
export const InstallableSoftware = Software.exclude(['unknown']);
export const JavaVersion = z.union([z.literal(8), z.literal(17), z.literal(21), z.literal(25)]);

export const ApiErrorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const Empty = z.object({});

// Accounts

const userName = z
  .string()
  .trim()
  .min(2, 'The name needs at least 2 characters.')
  .max(32, 'The name can have at most 32 characters.')
  .regex(/^[\p{L}\p{N}._ -]+$/u, 'The name can only contain letters, numbers, spaces, dots, dashes and underscores.');
const newPassword = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `The password needs at least ${MIN_PASSWORD_LENGTH} characters.`)
  .max(200, 'The password can have at most 200 characters.');

export const Health = z.object({ status: z.literal('ok'), version: z.string(), protocol: z.number().int() });
export const SetupStatus = z.object({ needed: z.boolean() });
export const SetupBody = z.object({ code: z.string().max(100), name: userName, password: newPassword });
export const LoginBody = z.object({ name: z.string().max(100), password: z.string().max(200) });
export const Me = z.object({ id: z.number().int(), name: z.string(), isAdmin: z.boolean() });
export const Device = z.object({
  id: z.number().int(),
  device: z.string(),
  ip: z.string(),
  createdAt: timestamp,
  lastSeenAt: timestamp,
  current: z.boolean(),
});
export const ChangePasswordBody = z.object({ current: z.string().max(200), password: newPassword });
export const InviteTokenBody = z.object({ token: z.string().max(200) });
export const InviteInfo = z.object({ name: z.string(), expiresAt: timestamp });
export type InviteInfo = z.infer<typeof InviteInfo>;
export const AcceptInviteBody = z.object({ token: z.string().max(200), password: newPassword });

export const Grant = z.object({ serverId: z.string(), role: GrantRole });
export const User = z.object({
  id: z.number().int(),
  name: z.string(),
  isAdmin: z.boolean(),
  status: z.enum(['active', 'invited']),
  createdAt: timestamp,
  lastSeenAt: timestamp.nullable(),
  grants: z.array(Grant),
});
export const CreateUserBody = z.object({ name: userName, isAdmin: z.boolean().default(false), grants: z.array(Grant).default([]) });
export const UpdateUserBody = z.object({ name: userName.optional(), isAdmin: z.boolean().optional(), grants: z.array(Grant).optional() });
export const Invite = z.object({ user: User, token: z.string(), expiresAt: timestamp });

export const AuditEntry = z.object({
  id: z.number().int(),
  at: timestamp,
  userName: z.string(),
  serverId: z.string().nullable(),
  serverName: z.string().nullable(),
  action: z.string(),
  summary: z.string(),
});
export const AuditQuery = z.object({
  serverId: z.string().optional(),
  before: z.coerce.number().int().optional(),
});

// Jobs

export const Job = z.object({
  id: z.string(),
  serverId: z.string().nullable(),
  kind: z.string(),
  title: z.string(),
  status: z.enum(['running', 'done', 'failed']),
  message: z.string().nullable(),
  progress: z.number().min(0).max(1).nullable(),
  error: z.string().nullable(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
});
export const JobStarted = z.object({ jobId: z.string() });
export const MaybeJobStarted = z.object({ jobId: z.string().nullable() });

// Servers

export const ServerState = z.enum(['stopped', 'starting', 'running', 'paused', 'sleeping', 'stopping', 'crashed', 'working']);
export const WhoCanWake = z.enum(['known', 'anyone', 'nobody']);
export const SleepAfter = z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(30), z.literal(60)]).describe('Minutes without players, 0 means never');
export const ResourceSample = z.object({
  at: timestamp,
  cpuPercent: z.number().nonnegative().nullable(),
  residentMb: z.number().nonnegative().nullable(),
  threads: z.number().int().nonnegative().nullable(),
});
export const ServerResources = z.object({
  samples: z.array(ResourceSample),
  folderBytes: z.number().nonnegative().nullable(),
  measuredAt: timestamp.nullable(),
});
export type ResourceSample = z.infer<typeof ResourceSample>;
export type ServerResources = z.infer<typeof ServerResources>;
export const Server = z.object({
  id: z.string(),
  name: z.string(),
  software: Software,
  mcVersion: z.string().nullable(),
  loaderVersion: z.string().nullable(),
  role: Role,
  state: ServerState,
  /** What the Minecraft process is doing, also while a job runs. */
  processState: z.enum(['stopped', 'starting', 'running', 'stopping', 'crashed']),
  note: z.string().nullable(),
  startedAt: timestamp.nullable(),
  stoppingSince: timestamp.nullable(),
  players: z.object({ online: z.number().int(), max: z.number().int() }).nullable(),
  memoryMb: z.number().int(),
  memoryUsedMb: z.number().int().nullable(),
  port: portNumber.nullable(),
  playerAddress: z.string(),
  iconVersion: z.string().nullable(),
  needsRestart: z.boolean(),
  /** Minutes without players after which it is put to sleep, 0 means never. */
  sleepAfter: z.number().int(),
  /** Mods or plugins with a newer version. Operators can not change them, so for them it is 0. */
  modUpdates: z.number().int(),
  backupError: z.string().nullable(),
  job: Job.nullable(),
});
export const StartBody = z.object({ force: z.boolean().default(false).describe('Admin only: start even when memory is short') });
export const EulaBody = z.object({ accept: z.literal(true) });
export const CommandBody = z.object({ command: z.string().max(1000) });

export const LogFile = z.object({ name: z.string(), size: z.number(), modifiedAt: timestamp });
export const LogContent = z.object({ name: z.string(), content: z.string(), truncated: z.boolean() });

// Import

export const ImportFolder = z.object({ folder: z.string(), problem: z.string().nullable() });
export const Detection = z.object({
  folder: z.string(),
  name: z.string(),
  software: Software,
  mcVersion: z.string().nullable(),
  loaderVersion: z.string().nullable(),
  java: JavaVersion,
  memoryMb: z.number().int(),
  memorySource: z.enum(['file', 'default']),
  jvmArgs: z.string(),
  jars: z.array(z.string()).describe('Possible files to start when it is not certain which one is right'),
  jar: z.string().nullable(),
  port: portNumber,
  portInFolder: portNumber.nullable(),
  portNote: z.string().nullable(),
  eulaAccepted: z.boolean(),
  warnings: z.array(z.string()),
});
const newName = z.string().trim().min(1, 'Give the server a name.').max(40, 'The name can have at most 40 characters.');

export const ImportBody = z.object({
  folder: z.string(),
  name: newName,
  mcVersion: z.string().trim().max(40).nullable(),
  java: JavaVersion,
  memoryMb: z.number().int().min(MIN_MEMORY_MB),
  jvmArgs: z.string().max(4000).default(''),
  jar: z.string().max(200).nullable(),
  port: portNumber,
  playerAddress: z.string().trim().max(200).default(''),
  acceptEula: z.boolean().default(false),
});
export const ImportResult = z.object({ serverId: z.string(), jobId: z.string().nullable() });

// New server

export const GameVersion = z.object({ mcVersion: z.string(), stable: z.boolean().describe('False when the software only has test builds for this version') });
export const NewServerDefaults = z.object({ memoryMb: z.number().int(), port: z.number().int().nullable().describe('Null when no port is free') });
export const NewServerBody = z.object({
  software: InstallableSoftware,
  mcVersion: z.string().trim().min(1).max(40),
  name: newName,
  memoryMb: z.number().int().min(MIN_MEMORY_MB),
  port: portNumber,
  acceptEula: z.boolean().default(false),
});

// Players

export const PlayerEntry = z.object({ name: z.string(), uuid: z.string().nullable(), detail: z.string().nullable() });
export const Players = z.object({
  online: z.array(z.string()),
  onlineCount: z.number().int().nullable(),
  whitelistEnabled: z.boolean(),
  whitelist: z.array(PlayerEntry),
  operators: z.array(PlayerEntry),
  banned: z.array(PlayerEntry),
});
export const PlayerAction = z.enum(['kick', 'ban', 'pardon', 'op', 'deop', 'whitelist-add', 'whitelist-remove']);
export const PlayerActionBody = z.object({
  action: PlayerAction,
  name: z.string().trim().regex(/^[A-Za-z0-9_.*-]{1,32}$/, 'That is not a valid player name.'),
  reason: z.string().trim().max(200).default(''),
});
export const WhitelistBody = z.object({ enabled: z.boolean() });

// Settings

export const ServerPort = z.object({ port: portNumber, purpose: z.enum(['game', 'voice', 'map', 'other']), label: z.string() });
export const ServerSettings = z.object({
  name: z.string(),
  playerAddress: z.string(),
  properties: z.record(z.string(), z.string()),
  pendingRestart: z.array(z.string()),
  performance: z.object({
    memoryMb: z.number().int(),
    maxMemoryMb: z.number().int(),
    java: JavaVersion,
    recommendedJava: JavaVersion.nullable(),
    jvmArgs: z.string(),
    sleepAfter: SleepAfter,
    sleepWake: WhoCanWake,
    /** Why the server cannot be put to sleep although it is turned on. */
    sleepProblem: z.string().nullable(),
  }),
  ports: z.array(ServerPort),
});
export const GeneralBody = z.object({
  name: z.string().trim().min(1, 'Give the server a name.').max(40, 'The name can have at most 40 characters.').optional(),
  playerAddress: z.string().trim().max(200).optional(),
  properties: z.record(z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), z.string().max(4000).regex(/^[^\r\0]*$/, 'Settings cannot contain control characters.')).optional(),
});
export const PerformanceBody = z.object({
  memoryMb: z.number().int().min(MIN_MEMORY_MB).optional(),
  java: JavaVersion.optional(),
  jvmArgs: z.string().max(4000).optional(),
});
export const SleepBody = z.object({ sleepAfter: SleepAfter.optional(), sleepWake: WhoCanWake.optional() });
export const MainPortBody = z.object({ port: portNumber });

// Addresses in Cloudflare

export const DnsAddress = z.enum(['public', 'private', 'tailscale']).describe('Which IP address of this machine players connect to');
export const ServerDns = z.object({
  /** Null while Cloudflare is not connected. */
  zone: z.string().nullable(),
  enabled: z.boolean(),
  subdomain: z.string(),
  address: DnsAddress,
  ip: z.string().nullable(),
  state: z.enum(['off', 'waiting', 'ready', 'failed']),
  problem: z.string().nullable(),
});
export const DnsStatus = z.object({
  zone: z.string().nullable(),
  publicIp: z.string().nullable(),
  privateIp: z.string().nullable(),
  tailscaleIp: z.string().nullable(),
  defaultAddress: DnsAddress,
  automatic: z.boolean(),
  problem: z.string().nullable(),
  servers: z.array(z.object({ id: z.string(), name: z.string(), dns: ServerDns })),
});
const dnsToken = z.string().trim().min(20, 'That does not look like an API token.').max(300).regex(/^[\x21-\x7e]+$/, 'That does not look like an API token.');
const optionalIp = z.string().trim().min(7).max(15).nullable();
export const DnsTokenBody = z.object({ token: dnsToken });
export const DnsZone = z.object({ id: z.string(), name: z.string() });
export const DnsConnectBody = z.object({ token: dnsToken, zoneId: z.string().regex(/^[0-9a-f]{32}$/) });
export const DnsDisconnectBody = z.object({ removeRecords: z.boolean() });
export const DnsOptionsBody = z.object({
  privateIp: optionalIp,
  tailscaleIp: optionalIp,
  defaultAddress: DnsAddress,
  automatic: z.boolean().describe('New servers get an address by themselves'),
});
export const ServerDnsBody = z.object({ enabled: z.boolean(), subdomain: z.string().trim().max(200), address: DnsAddress });

export const AddPortBody = z.object({
  port: portNumber.optional().describe('The lowest free port when left out'),
  purpose: z.enum(['voice', 'map', 'other']),
  label: z.string().trim().min(1, 'Describe what the port is for.').max(60),
});
export const DeleteServerBody = z.object({ confirmName: z.string() });

// Ports

export const PortStatus = z.enum(['free', 'in-use', 'reserved', 'blocked']);
export const PortRow = z.object({
  port: portNumber,
  status: PortStatus,
  serverId: z.string().nullable(),
  serverName: z.string().nullable(),
  purpose: z.enum(['game', 'voice', 'map', 'other']).nullable(),
  label: z.string().nullable(),
  protocols: z.array(z.enum(['tcp', 'udp'])),
  /** A server opened this port on its own and it is not written down yet. */
  unregistered: z.boolean(),
});
export const UnreachablePort = z.object({
  port: portNumber,
  serverId: z.string(),
  serverName: z.string(),
  label: z.string(),
  protocols: z.array(z.enum(['tcp', 'udp'])),
  suggestedPort: portNumber.nullable(),
  canMove: z.boolean(),
  message: z.string(),
});
export const PortOverview = z.object({ min: portNumber, max: portNumber, ports: z.array(PortRow), unreachable: z.array(UnreachablePort) });
export const BlockPortBody = z.object({ blocked: z.boolean() });
export const MovePortBody = z.object({ from: portNumber, to: portNumber });

// Files

export const FileEntry = z.object({
  name: z.string(),
  kind: z.enum(['file', 'folder', 'link']),
  size: z.number(),
  modifiedAt: timestamp,
  editable: z.boolean(),
});
export const FileList = z.object({ path: z.string(), entries: z.array(FileEntry) });
export const PathQuery = z.object({ path: z.string().max(4096).default('') });
export const FileContent = z.object({ path: z.string(), content: z.string(), version: z.string() });
export const SaveFileBody = z.object({
  path: z.string().min(1).max(4096),
  content: z.string(),
  version: z.string().nullable().describe('The version that was opened, or null to overwrite whatever is there'),
});
export const SavedFile = z.object({ version: z.string() });
export const UploadQuery = z.object({
  path: z.string().max(4096).default(''),
  name: z.string().min(1).max(255),
  overwrite: z.enum(['true', 'false']).default('false'),
});
const filePath = z.string().max(4096);
const fileName = z.string().min(1).max(200);
const filePaths = z.array(filePath.min(1)).min(1).max(1000);
export const NewFileBody = z.object({ path: filePath.default('').describe('The folder it goes to'), name: fileName, kind: z.enum(['file', 'folder']) });
export const RenameFileBody = z.object({ path: filePath.min(1), name: fileName });
export const MoveFilesBody = z.object({ paths: filePaths, to: filePath.describe('A folder, empty for the server folder') });
export const ZipFilesBody = z.object({ paths: filePaths, folder: filePath.default('').describe('Where the ZIP is saved'), name: fileName });
export const UnpackFileBody = z.object({
  path: filePath.min(1),
  folder: fileName.nullable().describe('Name of a new folder next to the archive, or null to unpack right next to it'),
  overwrite: z.boolean().default(false),
});

// Backups

export const BackupReason = z.enum(['schedule', 'manual', 'before-restore', 'before-delete']);
export const Backup = z.object({
  id: z.string(),
  createdAt: timestamp,
  reason: BackupReason,
  note: z.string(),
  addedBytes: z.number(),
  totalBytes: z.number(),
  mcVersion: z.string().nullable(),
});
export const BackupStorage = z.object({
  repositoryBytes: z.number().nullable(),
  freeBytes: z.number().nullable(),
  measuredAt: timestamp.nullable(),
});
/** How many automatic backups of a server stay. Null keeps 7 daily and 4 weekly ones. */
export const BackupLimit = z.number().int().min(1).max(500).nullable();
export const BackupLimitBody = z.object({ keep: BackupLimit });
export const BackupOverview = z.object({
  storage: BackupStorage,
  keep: BackupLimit,
  lastSuccessAt: timestamp.nullable(),
  lastCheckedAt: timestamp.nullable(),
  unchanged: z.boolean(),
  error: z.string().nullable(),
  backups: z.array(Backup),
});
export const CreateBackupBody = z.object({ note: z.string().trim().max(200).default('') });
export const RestoreBody = z.object({ scope: z.enum(['server', 'world']) });
export const DeletedServerBackup = z.object({ serverId: z.string(), serverName: z.string(), backup: Backup, folderExists: z.boolean() });

// Schedules

export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 04:00.');
export const Repeat = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('daily'), time: TimeOfDay }),
  z.object({
    kind: z.literal('weekly'),
    time: TimeOfDay,
    days: z.array(z.number().int().min(1).max(7)).min(1, 'Pick at least one day.').describe('1 is Monday, 7 is Sunday'),
  }),
  z.object({ kind: z.literal('hours'), every: z.number().int().min(1).max(168) }),
]);
export const ScheduleAction = z.enum(['restart', 'start', 'stop', 'backup', 'command', 'check-updates']);
export const ScheduleBody = z
  .object({
    action: ScheduleAction,
    command: z.string().trim().max(1000).default(''),
    repeat: Repeat,
    warnMinutes: z.array(z.number().int().min(1).max(60)).max(5).default([5, 1]),
    enabled: z.boolean().default(true),
  })
  .refine((body) => body.action !== 'command' || body.command !== '', { message: 'Write the command to run.', path: ['command'] });
export const Schedule = z.object({
  id: z.number().int(),
  action: ScheduleAction,
  command: z.string(),
  repeat: Repeat,
  warnMinutes: z.array(z.number().int()),
  enabled: z.boolean(),
  nextRunAt: timestamp.nullable(),
  lastRunAt: timestamp.nullable(),
  lastResult: z.string().nullable(),
  lastOk: z.boolean().nullable(),
});

// Mods and plugins

export const CatalogSource = z.enum(['modrinth', 'hangar']);
export const Mod = z.object({
  file: z.string().describe('Name in the mods or plugins folder'),
  enabled: z.boolean(),
  name: z.string(),
  version: z.string().nullable(),
  source: z.enum(['modrinth', 'hangar', 'manual']).describe('Manual means that no catalogue knows this file'),
  projectId: z.string().nullable(),
  versionId: z.string().nullable(),
  side: z.string().nullable().describe('Where it belongs, in the words of the source'),
  iconUrl: z.string().nullable(),
  pageUrl: z.string().nullable(),
  update: z.string().nullable().describe('The newer version, if there is one'),
});
export const ModList = z.object({
  kind: z.enum(['mods', 'plugins']),
  sources: z.array(CatalogSource),
  items: z.array(Mod),
  checkedAt: timestamp.nullable(),
  undo: z.object({ at: timestamp, count: z.number().int() }).nullable().describe('The last update that can be taken back'),
  problem: z.string().nullable().describe('Why some of this may be out of date'),
});
export const ModSearchQuery = z.object({
  source: CatalogSource,
  query: z.string().trim().max(100).default(''),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
export const ModHit = z.object({
  projectId: z.string(),
  title: z.string(),
  author: z.string(),
  description: z.string(),
  downloads: z.number().int(),
  iconUrl: z.string().nullable(),
  pageUrl: z.string(),
  installed: z.boolean(),
});
export const ModSearch = z.object({ total: z.number().int(), hits: z.array(ModHit) });
const catalogId = z.string().min(1).max(100);
export const ModPlanQuery = z.object({ source: CatalogSource, projectId: catalogId });
export const ModPlan = z.object({
  items: z
    .array(z.object({ projectId: z.string(), versionId: z.string(), title: z.string(), iconUrl: z.string().nullable(), version: z.string(), channel: z.string() }))
    .describe('The first one is the one that was asked for, the rest is what it needs'),
  missing: z.array(z.string()).describe('What it also needs, but has no version for this server'),
});
export const InstallModsBody = z.object({
  source: CatalogSource,
  items: z.array(z.object({ projectId: catalogId, versionId: catalogId })).min(1).max(50),
});
const modFile = z.string().min(1).max(300);
export const ModFileQuery = z.object({ file: modFile });
export const SwitchModBody = z.object({ file: modFile, enabled: z.boolean() });
export const UpdateModsBody = z.object({ files: z.array(modFile).max(1000).nullable().describe('Null updates everything') });
export const UploadModQuery = z.object({ name: modFile, overwrite: z.enum(['true', 'false']).default('false') });

// Application

export const SystemInfo = z.object({
  version: z.string(),
  memoryTotalMb: z.number().int(),
  memoryAvailableMb: z.number().int(),
  timeZone: z.string(),
});
export const Change = z.object({ sha: z.string(), summary: z.string(), at: timestamp });
export const UpdateStatus = z.object({
  /** It can replace itself. Otherwise it can only say that there is a newer version. */
  supported: z.boolean(),
  /** Runs from the Docker image, so versions are numbers and not commits. */
  image: z.boolean(),
  current: z.string().nullable(),
  available: z.string().nullable(),
  changes: z.array(Change),
  checkedAt: timestamp.nullable(),
  error: z.string().nullable(),
  /** The supervisor still runs the version before. It changes with a restart of the container. */
  supervisorOutdated: z.boolean(),
  /** The update that is running right now. */
  job: Job.nullable(),
});

// WebSocket

export const ConsoleLine = z.object({
  seq: z.number().int(),
  at: timestamp,
  stream: z.enum(['out', 'err', 'in', 'app']),
  text: z.string(),
});
export const ClientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('watch-console'), serverId: z.string().max(100) }),
  z.object({ type: z.literal('unwatch-console') }),
]);
export const ServerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('servers'), servers: z.array(Server) }),
  z.object({ type: z.literal('job'), job: Job }),
  z.object({ type: z.literal('console-start'), serverId: z.string(), lines: z.array(ConsoleLine) }),
  z.object({ type: z.literal('console'), serverId: z.string(), lines: z.array(ConsoleLine) }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
]);

export type Role = z.infer<typeof Role>;
export type GrantRole = z.infer<typeof GrantRole>;
export type Software = z.infer<typeof Software>;
export type InstallableSoftware = z.infer<typeof InstallableSoftware>;
export type JavaVersion = z.infer<typeof JavaVersion>;
export type Me = z.infer<typeof Me>;
export type Device = z.infer<typeof Device>;
export type Grant = z.infer<typeof Grant>;
export type User = z.infer<typeof User>;
export type Invite = z.infer<typeof Invite>;
export type AuditEntry = z.infer<typeof AuditEntry>;
export type Job = z.infer<typeof Job>;
export type Server = z.infer<typeof Server>;
export type ServerState = z.infer<typeof ServerState>;
export type WhoCanWake = z.infer<typeof WhoCanWake>;
export type SleepAfter = z.infer<typeof SleepAfter>;
export type LogFile = z.infer<typeof LogFile>;
export type LogContent = z.infer<typeof LogContent>;
export type ImportFolder = z.infer<typeof ImportFolder>;
export type Detection = z.infer<typeof Detection>;
export type ImportBody = z.input<typeof ImportBody>;
export type GameVersion = z.infer<typeof GameVersion>;
export type NewServerDefaults = z.infer<typeof NewServerDefaults>;
export type NewServerBody = z.input<typeof NewServerBody>;
export type PlayerEntry = z.infer<typeof PlayerEntry>;
export type Players = z.infer<typeof Players>;
export type PlayerAction = z.infer<typeof PlayerAction>;
export type ServerPort = z.infer<typeof ServerPort>;
export type DnsAddress = z.infer<typeof DnsAddress>;
export type ServerDns = z.infer<typeof ServerDns>;
export type DnsStatus = z.infer<typeof DnsStatus>;
export type DnsZone = z.infer<typeof DnsZone>;
export type DnsOptionsBody = z.infer<typeof DnsOptionsBody>;
export type ServerDnsBody = z.infer<typeof ServerDnsBody>;
export type ServerSettings = z.infer<typeof ServerSettings>;
export type PortStatus = z.infer<typeof PortStatus>;
export type PortRow = z.infer<typeof PortRow>;
export type UnreachablePort = z.infer<typeof UnreachablePort>;
export type PortOverview = z.infer<typeof PortOverview>;
export type FileEntry = z.infer<typeof FileEntry>;
export type FileList = z.infer<typeof FileList>;
export type FileContent = z.infer<typeof FileContent>;
export type Backup = z.infer<typeof Backup>;
export type BackupReason = z.infer<typeof BackupReason>;
export type BackupStorage = z.infer<typeof BackupStorage>;
export type BackupOverview = z.infer<typeof BackupOverview>;
export type DeletedServerBackup = z.infer<typeof DeletedServerBackup>;
export type Repeat = z.infer<typeof Repeat>;
export type ScheduleAction = z.infer<typeof ScheduleAction>;
export type ScheduleBody = z.input<typeof ScheduleBody>;
export type Schedule = z.infer<typeof Schedule>;
export type SystemInfo = z.infer<typeof SystemInfo>;
export type UpdateStatus = z.infer<typeof UpdateStatus>;
export type ConsoleLine = z.infer<typeof ConsoleLine>;
export type ClientMessage = z.infer<typeof ClientMessage>;
export type ServerMessage = z.infer<typeof ServerMessage>;
export type CatalogSource = z.infer<typeof CatalogSource>;
export type Mod = z.infer<typeof Mod>;
export type ModList = z.infer<typeof ModList>;
export type ModHit = z.infer<typeof ModHit>;
export type ModSearch = z.infer<typeof ModSearch>;
export type ModPlan = z.infer<typeof ModPlan>;
