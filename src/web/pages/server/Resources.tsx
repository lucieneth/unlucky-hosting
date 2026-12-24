import { Clock, Cpu, HardDrive, MemoryStick, Users, Workflow, type LucideIcon } from 'lucide-react';
import type { ResourceSample, Server, ServerResources } from '../../../shared/api.ts';
import { Card, LoadState, Notice } from '../../components/ui.tsx';
import { serverPath } from '../../lib/api.ts';
import { formatBytes, formatDuration, formatMemory, formatTime } from '../../lib/format.ts';
import { useLoad, useNow } from '../../lib/hooks.ts';

function Fact({ icon: Icon, label, value, detail }: { icon: LucideIcon; label: string; value: string; detail: string }) {
  return (
    <Card className="p-4">
      <dt className="flex items-center gap-2 text-sm text-muted"><Icon className="size-4" aria-hidden />{label}</dt>
      <dd className="my-1 text-xl font-bold tabular-nums">{value}</dd>
      <dd className="text-sm text-muted">{detail}</dd>
    </Card>
  );
}

function Chart({ samples, metric, active }: { samples: ResourceSample[]; metric: 'cpuPercent' | 'residentMb'; active: boolean }) {
  const cpu = metric === 'cpuPercent';
  const label = cpu ? 'CPU usage' : 'Resident memory';
  const Icon = cpu ? Cpu : MemoryStick;
  const points = samples.flatMap((s) => s[metric] === null ? [] : [{ time: s.at, value: s[metric] }]);
  const last = points.at(-1);
  const first = points[0];
  const peak = Math.max(0, ...points.map((p) => p.value));
  const format = (n: number) => cpu ? n.toFixed(1) + '%' : formatBytes(n * 1024 ** 2);
  const max = cpu ? Math.max(100, Math.ceil(peak / 100) * 100) : Math.max(256, Math.ceil(peak / 256) * 256);
  const range = Math.max(1, (last?.time ?? 0) - (first?.time ?? 0));
  const path = points.map((p, i) => (i ? 'L' : 'M') + (p.time - first!.time) / range * 400 + ' ' + (110 - 106 * p.value / max)).join(' ');
  return (
    <Card className="min-w-0 p-4 sm:p-5">
      <h2 className="flex items-center gap-2 font-bold"><Icon className="size-5 text-main" aria-hidden />{label}</h2>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2 tabular-nums">
        <strong className="text-2xl">{last ? format(last.value) : '—'}</strong>
        {last && <span className="text-sm text-muted">Peak {format(peak)}</span>}
      </div>
      {first && last && points.length > 1 ? (
        <div className="mt-3 text-xs text-muted tabular-nums">
          <div>{format(max)}</div>
          <svg className="my-1 h-28 w-full" viewBox="0 0 400 112" preserveAspectRatio="none" role="img" aria-label={label + ' from ' + formatTime(first.time) + ' to ' + formatTime(last.time)}>
            <path d="M0 4H400 M0 57H400 M0 110H400" stroke="var(--color-line)" fill="none" strokeDasharray="4 4" />
            <g className={cpu ? 'text-main' : 'text-good'}>
              <path d={path + ' L400 110 L0 110 Z'} fill="currentColor" opacity=".12" />
              <path d={path} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
            </g>
          </svg>
          <div className="flex justify-between"><span>{formatTime(first.time)}</span><span>{formatTime(last.time)}</span></div>
        </div>
      ) : (
        <p className="my-4 rounded-lg bg-side p-4 text-sm text-muted">{active ? 'Waiting for process samples. Charts require a Linux host.' : 'History begins when the server starts.'}</p>
      )}
      <p className="mt-3 text-sm text-muted">{cpu ? '100% equals one full CPU core.' : 'Includes the Java heap and native memory.'}</p>
    </Card>
  );
}

export default function ResourcesTab({ server }: { server: Server }) {
  const { data, error, reload } = useLoad<ServerResources>(serverPath(server.id, '/resources'), 10_000);
  const now = useNow(10_000);
  if (!data) return <LoadState error={error} reload={reload} />;
  const active = server.startedAt !== null;
  const samples = active ? data.samples.filter((s) => s.at >= server.startedAt!) : [];
  const latest = samples.at(-1);
  return (
    <div className="flex flex-col gap-4">
      {error && <Notice kind="warn">Could not refresh the readings. {error}</Notice>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold">Resources</h2>
        <span className="text-sm text-muted">{latest ? 'Last 15 minutes · Updated ' + formatTime(latest.at) : active ? 'Collecting samples' : 'No running process'}</span>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Chart samples={samples} metric="cpuPercent" active={active} />
        <Chart samples={samples} metric="residentMb" active={active} />
      </div>
      <dl className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Fact label="Server files" icon={HardDrive} value={data.folderBytes === null ? 'Unavailable' : formatBytes(data.folderBytes)} detail={data.measuredAt ? 'Measured ' + formatTime(data.measuredAt) : 'Excludes backups'} />
        <Fact label="Java heap limit" icon={Workflow} value={formatMemory(server.memoryMb)} detail={latest?.threads ? latest.threads + ' process threads' : 'Configured maximum'} />
        <Fact label="Uptime" icon={Clock} value={server.startedAt === null ? '—' : formatDuration(now - server.startedAt)} detail={server.startedAt === null ? 'Server is offline' : 'Started at ' + formatTime(server.startedAt)} />
        <Fact label="Players" icon={Users} value={server.players ? server.players.online + ' / ' + server.players.max : '—'} detail="Online / maximum" />
      </dl>
    </div>
  );
}
