import type { Server, ServerState } from '../../shared/api.ts';
import { cx } from './ui.tsx';

const STATES: Record<ServerState, { word: string; dot: string; text: string }> = {
  running: { word: 'Running', dot: 'bg-good', text: 'text-good' },
  paused: { word: 'Paused', dot: 'border-2 border-good', text: 'text-good' },
  starting: { word: 'Starting', dot: 'bg-warn animate-pulse', text: 'text-warn' },
  sleeping: { word: 'Sleeping', dot: 'border-2 border-main', text: 'text-main' },
  stopping: { word: 'Stopping', dot: 'bg-warn animate-pulse', text: 'text-warn' },
  stopped: { word: 'Stopped', dot: 'bg-muted', text: 'text-muted' },
  crashed: { word: 'Crashed', dot: 'bg-bad', text: 'text-bad' },
  working: { word: 'Working', dot: 'bg-main animate-pulse', text: 'text-main' },
};

const HINTS: Partial<Record<ServerState, string>> = {
  paused: 'Nobody is playing, so Minecraft paused the world. It continues when somebody joins.',
  sleeping: 'Nobody was playing, so the server is off and its memory is free. Joining it turns it on again.',
};

export const stateWord = (server: Pick<Server, 'state'>) => STATES[server.state].word;

export function StateDot({ state }: { state: ServerState }) {
  return <span aria-hidden className={cx('inline-block size-2.5 shrink-0 rounded-full', STATES[state].dot)} />;
}

export function StateLabel({ state, className }: { state: ServerState; className?: string }) {
  return (
    <span title={HINTS[state]} className={cx('inline-flex items-center gap-2 font-bold', STATES[state].text, className)}>
      <StateDot state={state} />
      {STATES[state].word}
    </span>
  );
}
