import { useState, type CSSProperties, type FormEvent } from 'react';
import type { ServerSettings, SleepAfter, WhoCanWake } from '../../../shared/api.ts';
import { COMPACT_HEADERS_JAVA, compareArgs, hasCompactHeaders, recommendedArgs, withCompactHeaders } from '../../../shared/java-flags.ts';
import { attempt, toast } from '../../components/toasts.tsx';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { Button, cx, Field, Notice, Section, Select, Switch, TextArea } from '../../components/ui.tsx';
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

const MINUTES = [0, 5, 10, 30, 60] as const satisfies readonly SleepAfter[];
const WHO: Record<WhoCanWake, string> = {
  known: 'Players it knows',
  anyone: 'Anyone',
  nobody: 'Nobody, only this page',
};
const WHO_HINT: Record<WhoCanWake, string> = {
  known: 'Players on the whitelist, or without a whitelist everybody who has played here before.',
  anyone: 'Everybody who is not banned. Strangers who scan the internet for servers can wake it up too.',
  nobody: 'Players see that the server is sleeping, but joining does nothing.',
};

/** Saved right away, because it needs no restart. */
function SleepSettings({ server, settings, loaded }: SettingsProps) {
  const { sleepAfter, sleepWake, sleepProblem } = settings.performance;
  const save = (change: { sleepAfter?: SleepAfter; sleepWake?: WhoCanWake }) =>
    void attempt(api.patch<ServerSettings>(serverPath(server.id, '/sleep'), change).then((next) => loaded.set(next)));
  return (
    <Section title="Sleep when empty" hint="An empty server turns off and frees its memory. It still shows up in Minecraft and joining it turns it on again.">
      <div className="flex flex-col gap-5">
        <Field
          label="Fall asleep"
          hint={sleepAfter > 0 ? 'Since Minecraft 1.20.5 players only click Join once and wait. For that, accepts-transfers is turned on in server.properties at the next start.' : undefined}
        >
          {(props) => (
            <Select {...props} value={sleepAfter} onChange={(event) => save({ sleepAfter: Number(event.target.value) as SleepAfter })}>
              {MINUTES.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes === 0 ? 'Off' : `After ${minutes} minutes without players`}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {sleepAfter > 0 && (
          <Field label="Who can wake it up" hint={WHO_HINT[sleepWake]}>
            {(props) => (
              <Select {...props} value={sleepWake} onChange={(event) => save({ sleepWake: event.target.value as WhoCanWake })}>
                {Object.entries(WHO).map(([who, label]) => (
                  <option key={who} value={who}>
                    {label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {sleepProblem && <Notice kind="warn">{sleepProblem}</Notice>}
      </div>
    </Section>
  );
}

const CHANGE = {
  removed: { sign: '-', look: 'bg-bad/10 text-bad' },
  added: { sign: '+', look: 'bg-good/10 text-good' },
  same: { sign: ' ', look: 'text-muted' },
};

function RecommendedArgs({ before, after, onUse, onClose }: { before: string; after: string; onUse: () => void; onClose: () => void }) {
  return (
    <ConfirmDialog title="Use recommended flags?" confirm="Use them" onConfirm={async () => onUse()} onClose={onClose}>
      <p>With these, Java gives memory that an idle server does not need back to the system. Nothing changes until you save.</p>
      <ul aria-label="What changes" className="overflow-x-auto rounded-lg border border-line bg-page py-2 font-mono text-sm">
        {compareArgs(before, after).map(({ arg, change }) => (
          <li key={`${change} ${arg}`} className={cx('px-3 py-0.5 break-all whitespace-pre-wrap', CHANGE[change].look)}>
            {change !== 'same' && <span className="sr-only">{change}: </span>}
            <span aria-hidden>{CHANGE[change].sign} </span>
            {arg}
          </li>
        ))}
      </ul>
    </ConfirmDialog>
  );
}

function JavaSettings({ server, settings, loaded }: SettingsProps) {
  const { performance } = settings;
  const [memoryMb, setMemoryMb] = useState(performance.memoryMb);
  const [java, setJava] = useState(performance.java);
  const [jvmArgs, setJvmArgs] = useState(performance.jvmArgs);
  const action = useAction();
  const isChanged = memoryMb !== performance.memoryMb || java !== performance.java || jvmArgs !== performance.jvmArgs;
  const wanted = performance.recommendedJava;
  const recommended = recommendedArgs(jvmArgs, java);
  const [isComparing, setComparing] = useState(false);

  const save = (event: FormEvent) => {
    event.preventDefault();
    void action.run(async () => {
      loaded.set(await api.patch<ServerSettings>(serverPath(server.id, '/performance'), { memoryMb, java, jvmArgs }));
      toast.good(server.processState === 'stopped' || server.processState === 'crashed' ? 'Saved.' : 'Saved. It applies after a restart.');
    });
  };
  return (
    <>
      <form onSubmit={save}>
        <Section title="Performance">
          <div className="flex flex-col gap-5">
            <MemoryField value={memoryMb} max={performance.maxMemoryMb} onChange={setMemoryMb} />
            <Field label="Java version" hint={wanted ? `Minecraft ${server.mcVersion} needs Java ${wanted}.` : undefined} error={wanted && java < wanted ? `Java ${java} is too old for this server.` : null}>
              {(props) => (
                <Select {...props} value={java} onChange={(event) => {
                    const next = Number(event.target.value) as typeof java;
                    setJava(next);
                    // An older Java would not start with it.
                    if (next < COMPACT_HEADERS_JAVA && hasCompactHeaders(jvmArgs)) setJvmArgs(withCompactHeaders(jvmArgs, false));
                  }}
                >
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
            {java >= COMPACT_HEADERS_JAVA && (
              <Switch
                label="Compact memory layout"
                hint="The world takes a little less memory. If a mod has trouble with it, turn it off again."
                checked={hasCompactHeaders(jvmArgs)}
                onChange={(on) => setJvmArgs(withCompactHeaders(jvmArgs, on))}
              />
            )}
            {action.error && <Notice kind="bad">{action.error}</Notice>}
            <div className="flex flex-wrap justify-end gap-2">
              {compareArgs(jvmArgs, recommended).some(({ change }) => change !== 'same') && <Button onClick={() => setComparing(true)}>Use recommended flags</Button>}
              <Button type="submit" busy={action.busy} disabled={!isChanged}>
                Save changes
              </Button>
            </div>
          </div>
        </Section>
      </form>
      {isComparing && <RecommendedArgs before={jvmArgs} after={recommended} onUse={() => setJvmArgs(recommended)} onClose={() => setComparing(false)} />}
    </>
  );
}

export function PerformanceSettings(props: SettingsProps) {
  return (
    <div className="flex flex-col gap-4">
      <JavaSettings {...props} />
      <SleepSettings {...props} />
    </div>
  );
}
