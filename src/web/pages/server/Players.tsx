import { UserPlus, Users } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { PlayerAction, PlayerEntry, Players, Server } from '../../../shared/api.ts';
import { ConfirmDialog } from '../../components/dialog.tsx';
import { attempt } from '../../components/toasts.tsx';
import { Button, Chip, Field, LoadState, Section, Switch, TextInput } from '../../components/ui.tsx';
import { api, serverPath } from '../../lib/api.ts';
import { useAction, useLoad } from '../../lib/hooks.ts';

type Act = (action: PlayerAction, name: string) => void;

function Row({ name, detail, children }: { name: string; detail?: ReactNode; children: ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line bg-page/50 py-1.5 pr-1.5 pl-3">
      <span className="min-w-0 flex-1 basis-32">
        <span className="font-bold break-all">{name}</span>
        {detail && <span className="block text-sm break-words text-muted">{detail}</span>}
      </span>
      <span className="flex flex-wrap items-center gap-1">{children}</span>
    </li>
  );
}

function ListSection(props: { title: string; hint?: string; top?: ReactNode; entries: PlayerEntry[]; empty: string; add: PlayerAction; addLabel: string; remove: PlayerAction; removeLabel: string; act: (action: PlayerAction, name: string) => Promise<boolean>; ask?: Act }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const player = name.trim();
    if (!player) return;
    if (props.ask) {
      props.ask(props.add, player);
      setName('');
      return;
    }
    setBusy(true);
    if (await props.act(props.add, player)) setName('');
    setBusy(false);
  };
  return (
    <Section title={props.title} hint={props.hint}>
      {props.top}
      <form onSubmit={(event) => void submit(event)} className="mb-3 flex gap-2">
        <TextInput aria-label={`${props.addLabel}: player name`} placeholder="Player name" maxLength={32} value={name} onChange={(event) => setName(event.target.value)} />
        <Button type="submit" icon={UserPlus} busy={busy} disabled={!name.trim()}>
          {props.addLabel}
        </Button>
      </form>
      {props.entries.length === 0 ? (
        <p className="text-muted">{props.empty}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {props.entries.map((entry) => (
            <Row key={entry.uuid ?? entry.name} name={entry.name} detail={entry.detail}>
              <Button small look="quiet" aria-label={`${props.removeLabel} ${entry.name}`} onClick={() => void props.act(props.remove, entry.name)}>
                {props.removeLabel}
              </Button>
            </Row>
          ))}
        </ul>
      )}
    </Section>
  );
}

function ReasonDialog({ question, act, onClose }: { question: { action: PlayerAction; name: string }; act: (action: PlayerAction, name: string, reason: string) => Promise<unknown>; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const isBan = question.action === 'ban';
  return (
    <ConfirmDialog
      title={isBan ? `Ban ${question.name}?` : `Kick ${question.name}?`}
      confirm={isBan ? 'Ban' : 'Kick'}
      danger={isBan}
      onConfirm={() => act(question.action, question.name, reason.trim())}
      onClose={onClose}
    >
      <p>{isBan ? 'They are disconnected and cannot come back until you remove the ban.' : 'They are disconnected, but can join again.'}</p>
      <div className="text-ink">
        <Field label="Reason (optional)" hint="The player sees it.">
          {(props) => <TextInput {...props} maxLength={200} value={reason} onChange={(event) => setReason(event.target.value)} />}
        </Field>
      </div>
    </ConfirmDialog>
  );
}

export function PlayersTab({ server }: { server: Server }) {
  const { data, error, reload } = useLoad<Players>(serverPath(server.id, '/players'), 15_000);
  const [question, setQuestion] = useState<{ action: PlayerAction; name: string } | null>(null);
  const whitelist = useAction();
  const onlineCount = server.players?.online;
  useEffect(() => void reload(), [onlineCount, server.processState, reload]);

  if (!data) return <LoadState error={error} reload={reload} />;

  const send = async (action: PlayerAction, name: string, reason = '') => {
    await api.post(serverPath(server.id, '/players'), { action, name, reason });
    await reload();
  };
  const setWhitelist = async (enabled: boolean) => {
    await api.put(serverPath(server.id, '/whitelist'), { enabled });
    await reload();
  };
  const act = (action: PlayerAction, name: string) => attempt(send(action, name));
  const ask: Act = (action, name) => setQuestion({ action, name });
  const has = (list: PlayerEntry[], name: string) => list.some((entry) => entry.name.toLowerCase() === name.toLowerCase());
  const isUp = server.processState === 'running';
  const hidden = (data.onlineCount ?? 0) - data.online.length;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className="lg:col-span-2">
        <Section title={data.onlineCount === null ? 'Online' : `Online (${data.onlineCount})`}>
          {data.online.length === 0 && hidden <= 0 ? (
            <p className="flex items-center gap-2 text-muted">
              <Users className="size-4" aria-hidden />
              {isUp ? 'Nobody is playing right now.' : 'The server is not running.'}
            </p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {data.online.map((name) => (
                <Row key={name} name={name} detail={has(data.operators, name) ? <Chip className="mt-1 py-0">OP</Chip> : null}>
                  {!has(data.whitelist, name) && (
                    <Button small look="quiet" onClick={() => void act('whitelist-add', name)}>
                      Add to whitelist
                    </Button>
                  )}
                  <Button small look="quiet" onClick={() => void act(has(data.operators, name) ? 'deop' : 'op', name)}>
                    {has(data.operators, name) ? 'Remove OP' : 'Make OP'}
                  </Button>
                  <Button small look="quiet" onClick={() => ask('kick', name)}>
                    Kick
                  </Button>
                  <Button small look="quiet" onClick={() => ask('ban', name)}>
                    Ban
                  </Button>
                </Row>
              ))}
              {hidden > 0 && <li className="text-sm text-muted">{hidden} more, the server does not say who.</li>}
            </ul>
          )}
        </Section>
      </div>
      <ListSection
        title="Whitelist"
        top={
          <div className="mb-4">
            <Switch
              checked={data.whitelistEnabled}
              disabled={whitelist.busy}
              label="Only players on the whitelist can join"
              onChange={(enabled) => void whitelist.run(() => attempt(setWhitelist(enabled)))}
            />
          </div>
        }
        entries={data.whitelist}
        empty="Nobody is on the whitelist."
        add="whitelist-add"
        addLabel="Add"
        remove="whitelist-remove"
        removeLabel="Remove"
        act={act}
      />
      <div className="grid gap-4">
        <ListSection title="Operators" hint="They can use every command in the game." entries={data.operators} empty="There are no operators." add="op" addLabel="Add" remove="deop" removeLabel="Remove" act={act} />
        <ListSection title="Banned" entries={data.banned} empty="Nobody is banned." add="ban" addLabel="Ban" remove="pardon" removeLabel="Unban" act={act} ask={ask} />
      </div>
      {question && <ReasonDialog question={question} act={send} onClose={() => setQuestion(null)} />}
    </div>
  );
}
