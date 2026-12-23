import { ArchiveRestore, FolderInput } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { DeletedServerBackup, Detection, ImportFolder, PortOverview, SystemInfo } from '../../shared/api.ts';
import { ConfirmDialog } from '../components/dialog.tsx';
import { EulaCheckbox } from '../components/ServerActions.tsx';
import { toast } from '../components/toasts.tsx';
import { Button, Field, LoadState, Notice, PageTitle, Section, Select, TextArea, TextInput } from '../components/ui.tsx';
import { api } from '../lib/api.ts';
import { formatDate, softwareName } from '../lib/format.ts';
import { useAction, useLoad, useTitle } from '../lib/hooks.ts';
import { live } from '../lib/live.ts';
import { PortSelect } from './Ports.tsx';
import { JAVA_VERSIONS, MemoryField } from './server/Performance.tsx';

function ImportForm({ found, ports, system, onBack }: { found: Detection; ports: PortOverview; system: SystemInfo; onBack: () => void }) {
  const navigate = useNavigate();
  const action = useAction();
  const [name, setName] = useState(found.name);
  const [mcVersion, setMcVersion] = useState(found.mcVersion ?? '');
  const [java, setJava] = useState(found.java);
  const [memoryMb, setMemoryMb] = useState(found.memoryMb);
  const [jvmArgs, setJvmArgs] = useState(found.jvmArgs);
  const [jar, setJar] = useState(found.jar);
  const [port, setPort] = useState<number>(found.port);
  const [playerAddress, setPlayerAddress] = useState('');
  const [acceptEula, setAcceptEula] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      const { serverId } = await api.post<{ serverId: string }>('/import', {
        folder: found.folder, name, mcVersion: mcVersion.trim() || null, java, memoryMb, jvmArgs, jar, port, playerAddress, acceptEula,
      });
      toast.good(`${name.trim()} was imported.`);
      void navigate(`/servers/${encodeURIComponent(serverId)}`);
    });
  };
  const softwareText = found.software === 'unknown' ? 'The software was not recognized.' : `Found ${[softwareName(found.software), found.loaderVersion].filter(Boolean).join(' ')}.`;
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      {found.warnings.map((warning) => (
        <Notice key={warning} kind="warn">
          {warning}
        </Notice>
      ))}
      <Section title={`Folder ${found.folder}`} hint={`${softwareText} Check the rest, files in the folder stay where they are.`}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">{(props) => <TextInput {...props} maxLength={40} required value={name} onChange={(event) => setName(event.target.value)} />}</Field>
          <Field label="Minecraft version" hint={found.mcVersion ? undefined : 'It was not found in the folder.'}>
            {(props) => <TextInput {...props} maxLength={40} placeholder="1.21.1" value={mcVersion} onChange={(event) => setMcVersion(event.target.value)} />}
          </Field>
          {(found.jars.length > 1 || (found.jar === null && found.jars.length > 0)) && (
            <Field label="File to start">
              {(props) => (
                <Select {...props} required value={jar ?? ''} onChange={(event) => setJar(event.target.value || null)}>
                  <option value="">Choose a file</option>
                  {found.jars.map((file) => (
                    <option key={file} value={file}>
                      {file}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}
          <Field label="Java version">
            {(props) => (
              <Select {...props} value={java} onChange={(event) => setJava(Number(event.target.value) as typeof java)}>
                {JAVA_VERSIONS.map((version) => (
                  <option key={version} value={version}>
                    Java {version}
                    {version === found.java ? ' (recommended)' : ''}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Port" hint={found.portNote ?? undefined}>
            {(props) => <PortSelect {...props} ports={ports} value={port} onChange={setPort} />}
          </Field>
          <Field label="Address for players (optional)" hint="What friends type into Minecraft.">
            {(props) => <TextInput {...props} maxLength={200} placeholder="play.example.com" autoCapitalize="none" value={playerAddress} onChange={(event) => setPlayerAddress(event.target.value)} />}
          </Field>
          <div className="sm:col-span-2">
            <MemoryField
              value={memoryMb}
              max={system.memoryTotalMb}
              onChange={setMemoryMb}
              hint={found.memorySource === 'default' ? 'The folder does not say how much it had, so check this number.' : undefined}
            />
          </div>
          <div className="sm:col-span-2">
            <Field label="Java arguments" hint="Memory is set above.">
              {(props) => <TextArea {...props} rows={2} className="font-mono text-sm" spellCheck={false} maxLength={4000} value={jvmArgs} onChange={(event) => setJvmArgs(event.target.value)} />}
            </Field>
          </div>
        </div>
        {!found.eulaAccepted && (
          <div className="mt-5">
            <EulaCheckbox checked={acceptEula} onChange={setAcceptEula} />
          </div>
        )}
        <p className="mt-5 text-sm text-muted">The server stays off until you start it. It gets a backup every day at 04:00, you can change that in Schedules.</p>
      </Section>
      {action.error && <Notice kind="bad">{action.error}</Notice>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onBack}>Back</Button>
        <Button type="submit" look="main" icon={FolderInput} busy={action.busy}>
          Import
        </Button>
      </div>
    </form>
  );
}

function ImportOne({ folder, onBack }: { folder: string; onBack: () => void }) {
  const found = useLoad<Detection>(`/import/${encodeURIComponent(folder)}`);
  const ports = useLoad<PortOverview>('/ports');
  const system = useLoad<SystemInfo>('/system');
  if (found.data && ports.data && system.data) return <ImportForm found={found.data} ports={ports.data} system={system.data} onBack={onBack} />;
  return <LoadState error={found.error ?? ports.error ?? system.error} reload={async () => void (await Promise.all([found.reload(), ports.reload(), system.reload()]))} />;
}

function DeletedServers() {
  const { data, reload } = useLoad<DeletedServerBackup[]>('/deleted-servers');
  const [restoring, setRestoring] = useState<DeletedServerBackup | null>(null);
  if (!data || data.length === 0) return null;
  return (
    <Section title="Deleted servers" hint="Their last backups are still there.">
      <ul className="flex flex-col gap-2">
        {data.map((entry) => (
          <li key={`${entry.serverId}-${entry.backup.id}`} className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-page/50 p-3">
            <div className="min-w-0 flex-1 basis-48">
              <p className="font-bold break-words">{entry.serverName}</p>
              <p className="text-sm text-muted">
                Backup from {formatDate(entry.backup.createdAt)}
                {entry.folderExists && `. The folder ${entry.serverId} exists, so rename it first.`}
              </p>
            </div>
            <Button small icon={ArchiveRestore} disabled={entry.folderExists} aria-label={`Restore ${entry.serverName} from ${formatDate(entry.backup.createdAt)}`} onClick={() => setRestoring(entry)}>
              Restore folder
            </Button>
          </li>
        ))}
      </ul>
      {restoring && (
        <ConfirmDialog
          title={`Restore ${restoring.serverName}?`}
          confirm="Restore folder"
          onConfirm={async () => {
            const { jobId } = await api.post<{ jobId: string }>(`/deleted-servers/${encodeURIComponent(restoring.serverId)}/${encodeURIComponent(restoring.backup.id)}/restore`);
            const done = await live.finished(jobId);
            if (done.status === 'failed') throw new Error(done.error ?? 'The folder could not be restored.');
            await reload();
            toast.good(`The folder ${restoring.serverId} is back. Import it now.`);
          }}
          onClose={() => setRestoring(null)}
        >
          <p>The folder {restoring.serverId} comes back from the backup. Then you can import it like any other.</p>
        </ConfirmDialog>
      )}
    </Section>
  );
}

function Folders({ onPick }: { onPick: (folder: string) => void }) {
  const { data, error, reload } = useLoad<ImportFolder[]>('/import', 10_000);
  return (
    <Section title="Import existing folder" hint="Copy the folder of your server to the servers folder on the NAS. It shows up here.">
      {!data ? (
        <LoadState error={error} reload={reload} />
      ) : data.length === 0 ? (
        <p className="text-muted">There is no new folder.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {data.map(({ folder, problem }) => (
            <li key={folder} className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-page/50 p-3">
              <div className="min-w-0 flex-1 basis-48">
                <p className="font-bold break-all">{folder}</p>
                {problem && <p className="text-sm text-warn">{problem}</p>}
              </div>
              <Button small icon={FolderInput} disabled={problem !== null} aria-label={`Import ${folder}`} onClick={() => onPick(folder)}>
                Import
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export default function ImportPage() {
  useTitle('New server');
  const [query, setQuery] = useSearchParams();
  const folder = query.get('folder');
  return (
    <>
      <PageTitle>New server</PageTitle>
      {folder ? (
        <ImportOne key={folder} folder={folder} onBack={() => setQuery({})} />
      ) : (
        <div className="flex flex-col gap-4">
          <Folders onPick={(picked) => setQuery({ folder: picked })} />
          <DeletedServers />
        </div>
      )}
    </>
  );
}
