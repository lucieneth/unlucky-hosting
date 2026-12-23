import { useState, type CSSProperties, type FormEvent } from 'react';
import type { ServerSettings } from '../../../shared/api.ts';
import { toast } from '../../components/toasts.tsx';
import { Button, Field, Notice, Section, Select, TextArea } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { formatMemory } from '../../lib/format.ts';
import { useAction } from '../../lib/hooks.ts';
import type { SettingsProps } from './Settings.tsx';

const STEP_MB = 512;
export const JAVA_VERSIONS = [8, 17, 21, 25] as const;

export function MemoryField({ value, max, onChange, hint }: { value: number; max: number; onChange: (mb: number) => void; hint?: string }) {
  const last = Math.max(STEP_MB, Math.floor(max / STEP_MB) * STEP_MB);
  // The middle of the thumb (1.25rem wide) never reaches the ends of the track.
  const share = Math.min(1, (value - STEP_MB) / Math.max(1, last - STEP_MB));
  const filled = { '--filled': `calc(${share} * (100% - 1.25rem) + 0.625rem)` } as CSSProperties;
  return (
    <Field label={`Memory for Java: ${formatMemory(value)}`} hint={hint ?? 'The server takes about 15 % more than this. Most servers with friends are fine with 4 to 8 GB.'}>
      {(props) => (
        <input
          {...props}
          type="range"
          min={STEP_MB}
          max={last}
          step={STEP_MB}
          value={value}
          aria-valuetext={formatMemory(value)}
          onChange={(event) => onChange(Number(event.target.value))}
          style={filled}
          className="h-10 w-full"
        />
      )}
    </Field>
  );
}

export function PerformanceSettings({ server, settings, loaded }: SettingsProps) {
  const { performance } = settings;
  const [memoryMb, setMemoryMb] = useState(performance.memoryMb);
  const [java, setJava] = useState(performance.java);
  const [jvmArgs, setJvmArgs] = useState(performance.jvmArgs);
  const action = useAction();
  const isChanged = memoryMb !== performance.memoryMb || java !== performance.java || jvmArgs !== performance.jvmArgs;
  const wanted = performance.recommendedJava;

  const save = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      loaded.set(await api.patch<ServerSettings>(serverPath(server.id, '/performance'), { memoryMb, java, jvmArgs }));
      toast.good(server.processState === 'stopped' || server.processState === 'crashed' ? 'Saved.' : 'Saved. It applies after a restart.');
    });
  };
  return (
    <form onSubmit={save}>
      <Section title="Performance">
        <div className="flex flex-col gap-5">
          <MemoryField value={memoryMb} max={performance.maxMemoryMb} onChange={setMemoryMb} />
          <Field label="Java version" hint={wanted ? `Minecraft ${server.mcVersion} needs Java ${wanted}.` : undefined} error={wanted && java < wanted ? `Java ${java} is too old for this server.` : null}>
            {(props) => (
              <Select {...props} value={java} onChange={(event) => setJava(Number(event.target.value) as typeof java)}>
                {JAVA_VERSIONS.map((version) => (
                  <option key={version} value={version}>
                    Java {version}
                    {version === wanted ? ' (recommended)' : ''}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Java arguments" hint="Only if you know what they do. Memory is set above.">
            {(props) => <TextArea {...props} rows={3} className="font-mono text-sm" spellCheck={false} maxLength={4000} value={jvmArgs} onChange={(event) => setJvmArgs(event.target.value)} />}
          </Field>
          {action.error && <Notice kind="bad">{action.error}</Notice>}
          <div className="flex justify-end">
            <Button type="submit" busy={action.busy} disabled={!isChanged}>
              Save changes
            </Button>
          </div>
        </div>
      </Section>
    </form>
  );
}
