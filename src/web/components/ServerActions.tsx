import { Moon, Play, RotateCw, Square, Sunrise, Zap } from 'lucide-react';
import { useState } from 'react';
import type { Server } from '../../shared/api.ts';
import { api, ApiFailure, serverPath } from '../lib/api.ts';
import { useNow } from '../lib/hooks.ts';
import { useMe } from '../lib/session.tsx';
import { ConfirmDialog } from './dialog.tsx';
import { attempt, toast } from './toasts.tsx';
import { Button, Checkbox } from './ui.tsx';

const FORCE_STOP_AFTER_MS = 60_000;
export const EULA_URL = 'https://aka.ms/MinecraftEULA';

type Question = { kind: 'memory' | 'eula'; action: 'start' | 'restart'; message: string } | { kind: 'kill' };

export function EulaCheckbox({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)}>
      I agree to the{' '}
      <a href={EULA_URL} target="_blank" rel="noreferrer" className="font-semibold text-main underline">
        Minecraft EULA
      </a>
    </Checkbox>
  );
}

/** Start, Stop and Restart with everything that can come up on the way. */
export function ServerActions({ server, onCard }: { server: Server; onCard?: boolean }) {
  const me = useMe();
  const [sending, setSending] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [agreed, setAgreed] = useState(false);
  const path = (rest: string) => serverPath(server.id, rest);
  /** Accepting the EULA can lead right to the question about memory, and that one has to stay. */
  const close = (kind: Question['kind']) => setQuestion((current) => (current?.kind === kind ? null : current));

  const begin = async (action: 'start' | 'restart', force = false) => {
    setSending(action);
    try {
      await api.post(path(`/${action}`), { force });
    } catch (error) {
      if (!(error instanceof ApiFailure) || (error.code !== 'memory' && error.code !== 'eula')) throw error;
      if (!me.isAdmin) throw error;
      setAgreed(false);
      setQuestion({ kind: error.code, action, message: error.message });
    } finally {
      setSending(null);
    }
  };
  const send = async (action: 'stop' | 'sleep') => {
    setSending(action);
    await api.post(path(`/${action}`)).finally(() => setSending(null));
  };

  const { processState } = server;
  const working = server.state === 'working';
  const isUp = processState === 'running' || processState === 'starting';
  const isOff = processState === 'stopped' || processState === 'crashed';
  const isAsleep = server.state === 'sleeping';
  const small = onCard ? { className: 'flex-1' } : {};

  return (
    <>
      {isOff && (
        <Button {...small} look={onCard ? 'normal' : 'main'} icon={isAsleep ? Sunrise : Play} busy={sending === 'start'} disabled={working} onClick={() => begin('start').catch(toast.bad)}>
          {isAsleep ? 'Wake up' : 'Start'}
        </Button>
      )}
      {!onCard && isUp && (
        <Button icon={RotateCw} busy={sending === 'restart'} disabled={working || processState !== 'running'} onClick={() => begin('restart').catch(toast.bad)}>
          Restart
        </Button>
      )}
      {!onCard && processState === 'running' && server.sleepAfter > 0 && server.players?.online === 0 && (
        <Button icon={Moon} busy={sending === 'sleep'} disabled={working} onClick={() => void attempt(send('sleep'))}>
          Put to sleep
        </Button>
      )}
      {(!isOff || (isAsleep && !onCard)) && (
        <Button {...small} icon={Square} busy={sending === 'stop' || processState === 'stopping'} disabled={working} onClick={() => void attempt(send('stop'))}>
          {processState === 'stopping' ? 'Stopping…' : 'Stop'}
        </Button>
      )}
      {processState === 'stopping' && <ForceStop server={server} onCard={onCard} onAsk={() => setQuestion({ kind: 'kill' })} />}

      {question?.kind === 'kill' && (
        <ConfirmDialog
          title={`Force ${server.name} to stop?`}
          confirm="Force stop"
          danger
          onConfirm={() => api.post(path('/kill'))}
          onClose={() => close('kill')}
        >
          <p>The server ends right away without saving. Everything since the last save is lost.</p>
        </ConfirmDialog>
      )}
      {question?.kind === 'memory' && (
        <ConfirmDialog title="Not enough memory" confirm="Start anyway" onConfirm={() => begin(question.action, true)} onClose={() => close('memory')}>
          <p>{question.message}</p>
          <p>If you start it anyway, the system can run out of memory and end a running server without saving.</p>
        </ConfirmDialog>
      )}
      {question?.kind === 'eula' && (
        <ConfirmDialog
          title="Accept the Minecraft EULA"
          confirm="Accept and start"
          disabled={!agreed}
          onConfirm={async () => {
            await api.post(path('/eula'), { accept: true });
            await begin(question.action);
          }}
          onClose={() => close('eula')}
        >
          <p>Mojang allows running a server only to people who agree to its terms.</p>
          <div className="text-ink">
            <EulaCheckbox checked={agreed} onChange={setAgreed} />
          </div>
        </ConfirmDialog>
      )}
    </>
  );
}

function ForceStop({ server, onCard, onAsk }: { server: Server; onCard?: boolean; onAsk: () => void }) {
  const now = useNow();
  if (server.stoppingSince === null || now - server.stoppingSince < FORCE_STOP_AFTER_MS) return null;
  return (
    <Button icon={Zap} className={onCard ? 'flex-1' : undefined} onClick={onAsk}>
      Force stop
    </Button>
  );
}
