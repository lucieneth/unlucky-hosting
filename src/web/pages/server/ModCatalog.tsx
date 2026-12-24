import { ArrowLeft, Check, ChevronLeft, ChevronRight, Download, ExternalLink, Package } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CatalogSource, ModHit, ModList, ModPlan, ModSearch, Server } from '../../../shared/api.ts';
import { Dialog, DialogButtons } from '../../components/dialog.tsx';
import { Button, Checkbox, cx, IconButton, Loading, LoadState, Notice, SearchInput } from '../../components/ui.tsx';
import { api, messageOf, serverPath } from '../../lib/api.ts';
import { formatCount, softwareLine } from '../../lib/format.ts';
import { useLoad } from '../../lib/hooks.ts';
import { useJobEnd } from '../../lib/live.ts';

export const SOURCES: Record<CatalogSource, string> = { modrinth: 'Modrinth', hangar: 'Hangar' };
const PAGE = 20;
const TYPING_MS = 300;

export function ModIcon({ url }: { url: string | null }) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-page">
      {url && url !== broken ? <img src={url} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(url)} /> : <Package className="size-5 text-muted" aria-hidden />}
    </span>
  );
}

/** Says what else comes with it before anything is downloaded. */
function PlanStep({ plan, onInstall, onBack }: { plan: ModPlan; onInstall: (items: ModPlan['items']) => void; onBack: () => void }) {
  const [wanted, ...needed] = plan.items;
  const [skipped, setSkipped] = useState<string[]>([]);
  return (
    <>
      <div className="flex flex-col gap-4">
        <p>
          <span className="font-bold">{wanted!.title}</span> <span className="break-all text-muted">{wanted!.version}</span>
        </p>
        {wanted!.channel !== 'release' && <Notice kind="warn">This is not a finished version. The author marked it as {wanted!.channel}.</Notice>}
        {needed.length > 0 && (
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-2 font-bold">It does not work without</legend>
            {needed.map((item) => (
              <Checkbox
                key={item.projectId}
                checked={!skipped.includes(item.projectId)}
                onChange={(event) => setSkipped(event.target.checked ? skipped.filter((id) => id !== item.projectId) : [...skipped, item.projectId])}
              >
                {item.title} <span className="break-all text-muted">{item.version}</span>
              </Checkbox>
            ))}
          </fieldset>
        )}
        {plan.missing.length > 0 && <Notice kind="warn">It also needs {plan.missing.join(', ')}, which has no version for this server. It may not work.</Notice>}
      </div>
      <DialogButtons>
        <Button icon={ArrowLeft} onClick={onBack}>
          Back
        </Button>
        <Button look="main" onClick={() => onInstall(plan.items.filter((item) => !skipped.includes(item.projectId)))}>
          Install
        </Button>
      </DialogButtons>
    </>
  );
}

export function ModCatalog({ server, kind, sources, onClose }: { server: Server; kind: ModList['kind']; sources: CatalogSource[]; onClose: () => void }) {
  const [source, setSource] = useState(sources[0]!);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const { data, error, reload } = useLoad<ModSearch>(serverPath(server.id, `/mods/search?${new URLSearchParams({ source, query, offset: String(offset) })}`));
  // The last results stay on the screen while the next ones load.
  const [shown, setShown] = useState<ModSearch | null>(null);
  const [plan, setPlan] = useState<ModPlan | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery(text.trim());
      setOffset(0);
    }, TYPING_MS);
    return () => clearTimeout(timer);
  }, [text]);
  useEffect(() => {
    if (data) setShown(data);
  }, [data]);
  useJobEnd(server.id, (job) => {
    setBusy(null);
    if (job.status === 'failed') setFailure(job.error);
    void reload();
  });

  const install = async (items: ModPlan['items']) => {
    setPlan(null);
    setBusy(items[0]!.projectId);
    try {
      await api.post(serverPath(server.id, '/mods/install'), { source, items: items.map(({ projectId, versionId }) => ({ projectId, versionId })) });
    } catch (problem) {
      setBusy(null);
      setFailure(messageOf(problem));
    }
  };
  const choose = async ({ projectId }: ModHit) => {
    setFailure(null);
    setBusy(projectId);
    try {
      const next = await api.get<ModPlan>(serverPath(server.id, `/mods/plan?${new URLSearchParams({ source, projectId })}`));
      if (next.items.length === 1 && next.missing.length === 0 && next.items[0]!.channel === 'release') return await install(next.items);
      setPlan(next);
    } catch (problem) {
      setFailure(messageOf(problem));
    }
    setBusy(null);
  };

  // Not on a phone, where the keyboard would cover the list.
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (matchMedia('(pointer: fine)').matches) search.current?.focus();
  }, []);

  if (plan) {
    return (
      <Dialog title={`Install ${plan.items[0]!.title}`} onClose={onClose}>
        <PlanStep plan={plan} onInstall={(items) => void install(items)} onBack={() => setPlan(null)} />
      </Dialog>
    );
  }
  const last = shown ? Math.min(offset + PAGE, shown.total) : 0;
  return (
    <Dialog title={`Add ${kind}`} onClose={onClose} wide>
      <p className="-mt-2 mb-4 text-sm text-muted">Only what works with {softwareLine(server)}.</p>
      <div className="mb-4 flex flex-wrap gap-2">
        <SearchInput ref={search} label={`Search ${SOURCES[source]}`} value={text} onChange={(event) => setText(event.target.value)} className="min-w-0 flex-1 basis-56" />
        {sources.length > 1 && (
          <div role="group" aria-label="Where to look" className="flex gap-1 rounded-lg border border-line p-1">
            {sources.map((entry) => (
              <button
                key={entry}
                type="button"
                aria-pressed={entry === source}
                onClick={() => {
                  setSource(entry);
                  setOffset(0);
                  setShown(null);
                }}
                className={cx('min-h-9 rounded-md px-3 font-semibold sm:min-h-8', entry === source ? 'bg-raised text-ink' : 'text-muted hover:text-ink')}
              >
                {SOURCES[entry]}
              </button>
            ))}
          </div>
        )}
      </div>
      {failure && (
        <Notice kind="bad" className="mb-4">
          {failure}
        </Notice>
      )}
      {/* As tall with one result as with twenty, so that it does not jump while typing. */}
      <div className="min-h-[65dvh]">
        {error ? (
          <LoadState error={error} reload={reload} />
        ) : !shown ? (
          <Loading />
        ) : shown.hits.length === 0 ? (
          <p className="py-6 text-muted">Nothing found for this server.</p>
        ) : (
          <ul aria-busy={!data} className={cx('divide-y divide-line/60 transition-opacity', !data && 'opacity-60')}>
            {shown.hits.map((hit) => (
              <li key={hit.projectId} className="flex flex-wrap items-center gap-3 py-3">
                <ModIcon url={hit.iconUrl} />
                <div className="min-w-0 flex-1 basis-48">
                  <a href={hit.pageUrl} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1.5 font-bold hover:text-main">
                    <span className="min-w-0 break-words">{hit.title}</span>
                    <ExternalLink className="size-3.5 shrink-0 text-muted" aria-label="Opens a new tab" />
                  </a>
                  <p className="line-clamp-2 text-sm break-words text-muted">{hit.description}</p>
                  <p className="flex flex-wrap items-center gap-x-3 text-sm text-muted">
                    <span>{hit.author}</span>
                    <span className="inline-flex items-center gap-1">
                      <Download className="size-3.5" aria-hidden />
                      {formatCount(hit.downloads)} downloads
                    </span>
                  </p>
                </div>
                {hit.installed ? (
                  <span className="inline-flex items-center gap-1.5 px-3 text-sm font-semibold text-good">
                    <Check className="size-4" aria-hidden /> Installed
                  </span>
                ) : (
                  <Button small aria-label={`Install ${hit.title}`} busy={busy === hit.projectId} disabled={busy !== null || server.job !== null} onClick={() => void choose(hit)}>
                    Install
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {shown && shown.total > PAGE && !error && (
          <div className="mt-3 flex items-center justify-end gap-2 text-sm text-muted">
            {offset + 1} to {last} of {formatCount(shown.total)}
            <IconButton icon={ChevronLeft} label="Previous page" disabled={offset === 0} onClick={() => setOffset(offset - PAGE)} />
            <IconButton icon={ChevronRight} label="Next page" disabled={last >= shown.total} onClick={() => setOffset(offset + PAGE)} />
          </div>
        )}
      </div>
    </Dialog>
  );
}
