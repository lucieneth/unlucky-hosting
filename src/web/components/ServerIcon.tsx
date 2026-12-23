import { Server as ServerSymbol } from 'lucide-react';
import type { Server } from '../../shared/api.ts';
import { api, serverPath } from '../lib/api.ts';
import { cx } from './ui.tsx';

export function ServerIcon({ server, className }: { server: Pick<Server, 'id' | 'iconVersion'>; className?: string }) {
  const box = cx('shrink-0 rounded-lg', className ?? 'size-14');
  if (!server.iconVersion) {
    return (
      <span className={cx(box, 'flex items-center justify-center bg-raised text-muted')}>
        <ServerSymbol className="size-1/2" aria-hidden />
      </span>
    );
  }
  return <img src={api.url(serverPath(server.id, `/icon?v=${encodeURIComponent(server.iconVersion)}`))} alt="" className={cx(box, 'bg-raised [image-rendering:pixelated]')} />;
}
