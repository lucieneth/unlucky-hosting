import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Schedule, ScheduleBody, Server } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { attempt } from '../../components/toasts.tsx';
import { Button, cx, Field, IconButton, LoadState, Section, Select, Switch, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { addOns, formatDate } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';

const ACTIONS: Record<Schedule['action'], string> = { restart: 'Restart', start: 'Start', stop: 'Stop', backup: 'Back up', command: 'Run a command', 'check-updates': 'Check for updates' };
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function repeatText(repeat: Schedule['repeat']): string {
  if (repeat.kind === 'daily') return `every day at ${repeat.time}`;
  if (repeat.kind === 'weekly') return `${repeat.days.map((day) => DAYS[day - 1]).join(', ')} at ${repeat.time}`;
  return repeat.every === 1 ? 'every hour' : `every ${repeat.every} hours`;
}

function warningText(minutes: number[]): string {
  if (minutes.length === 0) return 'without a warning';
  const sorted = [...minutes].sort((a, b) => b - a);
  return `players are warned ${sorted.join(' and ')} min before`;
}

const toBody = ({ action, command, repeat, warnMinutes, enabled }: Schedule): ScheduleBody => ({ action, command, repeat, warnMinutes, enabled });

function ScheduleDialog({ server, schedule, only, onDone, onClose }: { server: Server; schedule: Schedule | null; only?: Schedule['action']; onDone: () => Promise<void>; onClose: () => void }) {
  const old = schedule?.repeat;
  const [action, setAction] = useState<Schedule['action']>(schedule?.action ?? only ?? 'restart');
  const [command, setCommand] = useState(schedule?.command ?? '');
  const [kind, setKind] = useState<Schedule['repeat']['kind']>(old?.kind ?? 'daily');
  const [time, setTime] = useState(old && old.kind !== 'hours' ? old.time : only === 'backup' ? '04:00' : '05:00');
  const [days, setDays] = useState<number[]>(old?.kind === 'weekly' ? old.days : [1]);
  const [every, setEvery] = useState(old?.kind === 'hours' ? String(old.every) : '6');
  const [warn, setWarn] = useState((schedule?.warnMinutes ?? [5, 1]).join(', '));

  const save = async () => {
    const warnMinutes = warn.split(/[\s,]+/).filter(Boolean).map(Number);
    if (warnMinutes.some((minutes) => !Number.isInteger(minutes) || minutes < 1 || minutes > 60)) throw new Error('Write the warnings as whole minutes from 1 to 60, for example 5, 1.');
    if (kind === 'weekly' && days.length === 0) throw new Error('Pick at least one day.');
    const body: ScheduleBody = {
      action,
      command: action === 'command' ? command.trim().replace(/^\//, '') : '',
      repeat: kind === 'daily' ? { kind, time } : kind === 'weekly' ? { kind, time, days: [...days].sort((a, b) => a - b) } : { kind, every: Number(every) },
      warnMinutes: action === 'restart' || action === 'stop' ? warnMinutes : [],
      enabled: schedule?.enabled ?? true,
    };
    if (schedule) await api.put(serverPath(server.id, `/schedules/${encodeURIComponent(schedule.id)}`), body);
    else await api.post(serverPath(server.id, '/schedules'), body);
    await onDone();
  };

  return (
    <ConfirmDialog title={schedule ? 'Edit schedule' : 'New schedule'} confirm="Save" onConfirm={save} onClose={onClose}>
      <div className="flex flex-col gap-4 text-ink">
        {!only && (
          <Field label="What to do">
            {(props) => (
              <Select {...props} value={action} onChange={(event) => setAction(event.target.value as Schedule['action'])}>
                {Object.entries(ACTIONS)
                  .filter(([id]) => id !== 'check-updates' || addOns(server.software) !== null)
                  .map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
              </Select>
            )}
          </Field>
        )}
        {action === 'command' && (
          <Field label="Command">{(props) => <TextInput {...props} className="font-mono" placeholder="say Hello" maxLength={1000} required value={command} onChange={(event) => setCommand(event.target.value)} />}</Field>
        )}
        <Field label="How often">
          {(props) => (
            <Select {...props} value={kind} onChange={(event) => setKind(event.target.value as Schedule['repeat']['kind'])}>
              <option value="daily">Every day</option>
              <option value="weekly">On chosen days</option>
              <option value="hours">Every few hours</option>
            </Select>
          )}
        </Field>
        {kind === 'weekly' && (
          <fieldset>
            <legend className="mb-1.5 font-semibold">Days</legend>
            <div className="flex flex-wrap gap-1.5">
              {DAYS.map((label, index) => {
                const day = index + 1;
                const on = days.includes(day);
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setDays(on ? days.filter((other) => other !== day) : [...days, day])}
                    className={cx('min-h-10 min-w-12 rounded-lg border px-2 font-semibold', on ? 'border-main bg-raised text-main' : 'border-line text-muted hover:bg-raised')}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </fieldset>
        )}
        {kind === 'hours' ? (
          <Field label="Hours between runs">{(props) => <TextInput {...props} type="number" min={1} max={168} required value={every} onChange={(event) => setEvery(event.target.value)} />}</Field>
        ) : (
          <Field label="Time">{(props) => <TextInput {...props} type="time" required value={time} onChange={(event) => setTime(event.target.value)} />}</Field>
        )}
        {(action === 'restart' || action === 'stop') && (
          <Field label="Warn players (minutes before)" hint="Everybody sees the warning in chat. Leave it empty for no warning.">
            {(props) => <TextInput {...props} inputMode="numeric" placeholder="5, 1" value={warn} onChange={(event) => setWarn(event.target.value)} />}
          </Field>
        )}
      </div>
    </ConfirmDialog>
  );
}

export default function SchedulesTab({ server }: { server: Server }) {
  return <ScheduleList server={server} title="Schedules" add="New schedule" empty="Nothing is scheduled." />;
}

/** All schedules of a server, or `only` those that do one thing. */
export function ScheduleList({ server, only, title, add, empty, footer }: { server: Server; only?: Schedule['action']; title: string; add: string; empty: string; footer?: ReactNode }) {
  const path = serverPath(server.id, '/schedules');
  const { data, error, reload } = useLoad<Schedule[]>(path, 30_000);
  const [dialog, setDialog] = useState<'new' | Schedule | null>(null);
  const [removing, setRemoving] = useState<Schedule | null>(null);

  if (!data) return <LoadState error={error} reload={reload} />;
  const shown = only ? data.filter((schedule) => schedule.action === only) : data;
  return (
    <Section
      title={title}
      action={
        <Button icon={Plus} onClick={() => setDialog('new')}>
          {add}
        </Button>
      }
    >
      {shown.length === 0 ? (
        <p className="text-muted">{empty}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {shown.map((schedule) => (
            <li key={schedule.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-line bg-page/50 p-3">
              <div className="min-w-0 flex-1 basis-64">
                <p className="font-bold">
                  {ACTIONS[schedule.action]} <span className="font-normal">{repeatText(schedule.repeat)}</span>
                </p>
                {schedule.action === 'command' && <p className="font-mono text-sm break-all">{schedule.command}</p>}
                {(schedule.action === 'restart' || schedule.action === 'stop') && <p className="text-sm text-muted">{warningText(schedule.warnMinutes)}</p>}
                <p className="text-sm text-muted">Next: {schedule.enabled && schedule.nextRunAt ? formatDate(schedule.nextRunAt) : 'off'}</p>
                {schedule.lastRunAt && (
                  <p className={cx('text-sm break-words', schedule.lastOk === false ? 'text-bad' : 'text-muted')}>
                    Last: {formatDate(schedule.lastRunAt)}
                    {schedule.lastResult && `, ${schedule.lastResult}`}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1">
                <Switch
                  checked={schedule.enabled}
                  label="On"
                  onChange={(enabled) => void attempt(api.put(`${path}/${encodeURIComponent(schedule.id)}`, { ...toBody(schedule), enabled }).then(reload))}
                />
                <IconButton icon={Pencil} label={`Edit: ${ACTIONS[schedule.action]} ${repeatText(schedule.repeat)}`} onClick={() => setDialog(schedule)} />
                <IconButton icon={Trash2} label={`Delete: ${ACTIONS[schedule.action]} ${repeatText(schedule.repeat)}`} onClick={() => setRemoving(schedule)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {footer}
      {dialog && <ScheduleDialog server={server} only={only} schedule={dialog === 'new' ? null : dialog} onDone={reload} onClose={() => setDialog(null)} />}
      {removing && (
        <ConfirmDialog
          title="Delete this schedule?"
          confirm="Delete"
          danger
          onConfirm={async () => {
            await api.delete(`${path}/${encodeURIComponent(removing.id)}`);
            await reload();
          }}
          onClose={() => setRemoving(null)}
        >
          <p>
            {ACTIONS[removing.action]} {repeatText(removing.repeat)}.
          </p>
        </ConfirmDialog>
      )}
    </Section>
  );
}
