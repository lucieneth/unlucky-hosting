import { Blocks, Box, FolderInput, Plug, Plus, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import type { GameVersion, InstallableSoftware, NewServerBody, NewServerDefaults, PortOverview, SystemInfo } from '../../shared/api.ts';
import { EulaCheckbox } from '../components/ServerActions.tsx';
import { toast } from '../components/toasts.tsx';
import { Button, ButtonLink, cx, Field, LoadState, Notice, PageTitle, Progress, Section, Select, TextInput } from '../components/ui.tsx';
import { api, messageOf } from '../lib/api.ts';
import { formatMemory, softwareName } from '../lib/format.ts';
import { useLoad, useTitle } from '../lib/hooks.ts';
import { live, useLive } from '../lib/live.ts';
import { PortSelect } from './Ports.tsx';
import { MemoryField } from './server/Performance.tsx';

interface Kind {
  title: string;
  text: string;
  icon: LucideIcon;
  /** The first one is the usual choice. */
  options: { software: InstallableSoftware; text: string }[];
}

const KINDS: Kind[] = [
  { title: 'Plain Minecraft', text: 'The game as it comes from Mojang.', icon: Box, options: [{ software: 'vanilla', text: '' }] },
  {
    title: 'Plugins',
    text: 'Players join with normal Minecraft.',
    icon: Plug,
    options: [
      { software: 'paper', text: 'The usual choice. Fast, and most plugins are made for it.' },
      { software: 'purpur', text: 'Paper with many more settings.' },
    ],
  },
  {
    title: 'Mods',
    text: 'Players usually need the same mods.',
    icon: Blocks,
    options: [
      { software: 'fabric', text: 'Light, and quickly ready for new versions.' },
      { software: 'neoforge', text: 'For big mods, Minecraft 1.20.2 and newer.' },
      { software: 'forge', text: 'For older mods, mostly up to Minecraft 1.20.1.' },
    ],
  },
];
const kindOf = (software: InstallableSoftware) => KINDS.find(({ options }) => options.some((option) => option.software === software))!;

function Choice({ name, checked, onChoose, title, text, icon: Icon }: { name: string; checked: boolean; onChoose: () => void; title: string; text: string; icon?: LucideIcon }) {
  return (
    <label className={cx('flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors', checked ? 'border-main bg-raised' : 'border-line bg-page/50 hover:bg-raised/60')}>
      <input type="radio" name={name} checked={checked} onChange={onChoose} className="mt-0.5 size-5 shrink-0" />
      <span className="min-w-0 flex-1">
        <span className="block font-bold">{title}</span>
        {text && <span className="block text-sm text-muted">{text}</span>}
      </span>
      {Icon && <Icon className="size-5 shrink-0 text-muted" aria-hidden />}
    </label>
  );
}

function VersionField({ software, value, onChange }: { software: InstallableSoftware; value: string | null; onChange: (version: string | null) => void }) {
  const { data, error, reload } = useLoad<GameVersion[]>(`/software/${software}/versions`);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => latest.current((data?.find(({ stable }) => stable) ?? data?.[0])?.mcVersion ?? null), [data]);
  const chosen = data?.find(({ mcVersion }) => mcVersion === value);
  if (error) {
    return (
      <Notice kind="bad" action={<Button small onClick={() => void reload()}>Try again</Button>}>
        {error}
      </Notice>
    );
  }
  return (
    <Field label="Minecraft version" hint={chosen && !chosen.stable ? `${softwareName(software)} for ${chosen.mcVersion} is still a test version and can damage worlds.` : undefined}>
      {(props) => (
        <Select {...props} required disabled={!data} value={value ?? ''} onChange={(event) => onChange(event.target.value)}>
          {!data && <option value="">Loading…</option>}
          {data?.map(({ mcVersion, stable }) => (
            <option key={mcVersion} value={mcVersion}>
              {mcVersion}
              {stable ? '' : ' (test version)'}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function NewServerForm({ defaults, ports, system }: { defaults: NewServerDefaults; ports: PortOverview; system: SystemInfo }) {
  const navigate = useNavigate();
  const { jobs } = useLive();
  const [software, setSoftware] = useState<InstallableSoftware>('vanilla');
  const [mcVersion, setMcVersion] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [memoryMb, setMemoryMb] = useState(defaults.memoryMb);
  const [port, setPort] = useState(defaults.port);
  const [acceptEula, setAcceptEula] = useState(false);
  const [sent, setSent] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => void (isOpen.current = false);
  }, []);

  const kind = kindOf(software);
  const job = jobId ? jobs.get(jobId) : undefined;
  const choose = (next: InstallableSoftware) => {
    if (next === software) return;
    setSoftware(next);
    setMcVersion(null);
  };

  const install = async () => {
    if (!mcVersion || port === null) return;
    setSent(true);
    setError(null);
    try {
      const body: NewServerBody = { software, mcVersion, name, memoryMb, port, acceptEula };
      const started = await api.post<{ serverId: string; jobId: string }>('/servers', body);
      setJobId(started.jobId);
      const done = await live.finished(started.jobId);
      if (done.status === 'failed') throw new Error(done.error ?? 'The server could not be installed.');
      toast.good(done.message || `${name.trim()} was installed.`);
      if (isOpen.current) void navigate(`/servers/${encodeURIComponent(started.serverId)}`);
    } catch (failure) {
      if (isOpen.current) setError(messageOf(failure));
      else toast.bad(failure);
    } finally {
      setSent(false);
      setJobId(null);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void install();
  };

  return (
    <form onSubmit={submit}>
      <fieldset disabled={sent} className="flex flex-col gap-4">
        <Section title="What do you want to run?">
          <div role="radiogroup" aria-label="What do you want to run?" className="grid gap-3 md:grid-cols-3">
            {KINDS.map((entry) => (
              <Choice key={entry.title} name="kind" checked={entry === kind} onChoose={() => choose(entry.options[0]!.software)} title={entry.title} text={entry.text} icon={entry.icon} />
            ))}
          </div>
          {kind.options.length > 1 && (
            <div role="radiogroup" aria-label={`Software for ${kind.title.toLowerCase()}`} className="mt-4 grid gap-3 border-t border-line pt-4 md:grid-cols-3">
              {kind.options.map((option) => (
                <Choice key={option.software} name="software" checked={option.software === software} onChoose={() => choose(option.software)} title={softwareName(option.software)} text={option.text} />
              ))}
            </div>
          )}
        </Section>
        <Section title="Settings" hint="All of this can be changed later.">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">{(props) => <TextInput {...props} maxLength={40} required placeholder="Weekend SMP" value={name} onChange={(event) => setName(event.target.value)} />}</Field>
            <VersionField key={software} software={software} value={mcVersion} onChange={setMcVersion} />
            <MemoryField value={memoryMb} max={system.memoryTotalMb} onChange={setMemoryMb} hint={`${formatMemory(system.memoryAvailableMb)} is free right now. The server takes about 15 % more than you set.`} />
            <Field label="Port" error={port === null ? 'Every port is taken. Free one in Settings, Ports.' : null}>
              {(props) => <PortSelect {...props} ports={ports} value={port} onChange={setPort} />}
            </Field>
          </div>
          <div className="mt-5">
            <EulaCheckbox checked={acceptEula} onChange={setAcceptEula} />
          </div>
        </Section>
        {error && <Notice kind="bad">{error}</Notice>}
        {sent && (
          <div role="status" className="flex flex-col gap-1.5 text-sm text-muted">
            {job?.message || 'Getting ready…'}
            <Progress value={job?.progress ?? null} label={`Installing ${name}`} />
            You can leave this page, the installation goes on.
          </div>
        )}
        <div className="flex justify-end">
          <Button type="submit" look="main" icon={Plus} busy={sent} disabled={!acceptEula || !mcVersion || port === null}>
            {sent ? 'Installing' : 'Install and start'}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}

export default function NewServerPage() {
  useTitle('New server');
  const defaults = useLoad<NewServerDefaults>('/new-server');
  const ports = useLoad<PortOverview>('/ports');
  const system = useLoad<SystemInfo>('/system');
  return (
    <>
      <PageTitle
        action={
          <ButtonLink to="/new/import" icon={FolderInput}>
            Import existing folder
          </ButtonLink>
        }
      >
        New server
      </PageTitle>
      {defaults.data && ports.data && system.data ? (
        <NewServerForm defaults={defaults.data} ports={ports.data} system={system.data} />
      ) : (
        <LoadState error={defaults.error ?? ports.error ?? system.error} reload={async () => void (await Promise.all([defaults.reload(), ports.reload(), system.reload()]))} />
      )}
    </>
  );
}
