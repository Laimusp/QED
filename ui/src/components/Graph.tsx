import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { agentOf, type RecordSummary } from '@shared/api';
import { plural, taskRef } from '@shared/labels';
import { rest } from '../api';
import { IcChevronRight, IcClose, IcExpand, IcMinus, IcPlus, IcRecord, IcSearch, IcState } from '../icons2';
import { nodeTitle, pairTitle } from '../lib/graph';
import type { Scene } from '../lib/graphCanvas';
import { graphView } from '../lib/graphView';
import { isOpen, taskNetwork, type Pt, type TaskNetwork } from '../lib/layout';
import { PHONE_QUERY } from '../lib/mobile';
import { arrange } from '../lib/network';
import { shownState } from '../lib/sessionstate';
import { matchesQuery } from '../lib/text';
import { addToast, isLive, openRecord, selectTask, sessionsByTask, tasksById, useStore } from '../store';
import { useMedia } from './useMedia';

const filters = new Map<string, { open: boolean; decisions: boolean }>();

/** One small cache for returning from the board. A new topology cancels the previous worker, including on unmount. */
let recent: { key: string; points: Pt[] } | null = null;
function usePositions({ key, ids }: TaskNetwork) {
  const local = ids.length < 60;
  const quick = useMemo(() => local ? arrange(key) : null, [key, local]);
  const [result, setResult] = useState(recent);
  useEffect(() => {
    if (local || result?.key === key) return;
    let worker: Worker | undefined;
    let active = true;
    const finish = (points: Pt[]) => {
      if (!active) return;
      recent = { key, points };
      setResult(recent);
      worker?.terminate();
    };
    try {
      worker = new Worker(new URL('../lib/network.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent<Pt[]>) => finish(e.data);
      worker.onerror = (e) => {
        e.preventDefault();
        if (active) finish(arrange(key));
      };
      worker.postMessage(key);
    } catch {
      finish(arrange(key));
    }
    return () => {
      active = false;
      worker?.terminate();
    };
  }, [key, local, result]);
  return quick ?? (result?.key === key ? result.points : null);
}

const ties = (n: number) => `${n} ${plural(n, ['связь', 'связи', 'связей'])}`;

export function Graph() {
  const tasks = useStore((s) => s.tasks);
  const sessions = useStore((s) => s.sessions);
  const reviews = useStore((s) => s.reviews);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const records = useStore((s) => s.records);
  const search = useStore((s) => s.search);
  const selected = useStore((s) => s.selected);
  const panelRecord = useStore((s) => s.panelRecord);
  const repo = useStore((s) => s.repo?.root ?? '');
  const phone = useMedia(PHONE_QUERY);
  const [open, setOpen] = useState(filters.get(repo)?.open ?? false);
  const [decisions, setDecisions] = useState(filters.get(repo)?.decisions ?? false);
  const [preview, setPreview] = useState<string | null>(null);
  const [mobileQuery, setMobileQuery] = useState<string | null>(null);
  const query = (phone ? mobileQuery ?? '' : search).trim();
  const byTask = tasksById(tasks);
  const byRecord = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const openCount = tasks.filter((t) => isOpen(t.status)).length;
  const onlyOpen = open && openCount > 0;
  const keep = onlyOpen && selected && !isOpen(byTask.get(selected)?.status ?? 'done') ? selected : null;
  const visibleRecords = decisions ? records : undefined;

  useEffect(() => { filters.set(repo, { open, decisions }); }, [repo, open, decisions]);

  // Slim WS includes record relations but omits their tags. Fetch the full index only for a search in this layer.
  const [full, setFull] = useState<{ source: RecordSummary[]; items: RecordSummary[] } | null>(null);
  const needTags = decisions && !!query && full?.source !== records;
  useEffect(() => {
    if (!needTags) return;
    let active = true;
    void rest.state(true).then((st) => {
      if (active && st.repo?.root === repo) setFull({ source: records, items: st.records });
    }).catch(() => {
      if (active) addToast('error', 'Не удалось загрузить метки решений. Поиск по названию и номеру работает.');
    });
    return () => { active = false; };
  }, [records, repo, needTags]);

  const network = useMemo(() => taskNetwork({ tasks, records: visibleRecords, showClosed: !onlyOpen, keep }),
    [tasks, visibleRecords, onlyOpen, keep]);
  const points = usePositions(network);
  const found = useMemo(() => {
    if (!query) return null;
    const hits = new Set<string>();
    for (const t of tasks) if (matchesQuery(query, t)) hits.add(t.id);
    if (decisions) for (const r of full?.source === records ? full.items : records) if (matchesQuery(query, r)) hits.add(r.id);
    return hits;
  }, [tasks, query, decisions, full, records]);
  const matches = useMemo(() => found && new Set([...found].filter((id) => network.index.has(id))), [network, found]);
  const hidden = (found?.size ?? 0) - (matches?.size ?? 0);
  const live = useMemo(() => sessionsByTask(sessions), [sessions]);
  const focus = [preview, panelRecord, selected].find((id) => id && network.index.has(id)) ?? null;
  const scene = useMemo<Scene | null>(() => {
    if (!points) return null;
    const ref = (id: string) => taskRef(id, byTask.get(id)?.title ?? byRecord.get(id)?.title);
    const dots = network.ids.map((id, i) => {
      const t = byTask.get(id);
      const item = t ?? byRecord.get(id)!;
      const session = t && live.get(id);
      const mergeStarted = merging.get(id);
      const state =
        session && isLive(session)
          ? shownState(session, reviews.get(id), {
              task: t,
              mergeWait: mergeWaits.get(id),
              release: releases.get(id),
              ...(mergeStarted ? { merging: true, mergeStarted } : {}),
              ...(releaseMode ? { releaseMode } : {}),
            })
          : null;
      const text = nodeTitle({ id, label: item.title, status: item.status, kind: t ? 'task' : 'record', live: state, agent: agentOf(session) });
      return {
        id, title: item.title, detail: text + ' · ' + ties(network.degree[i]), record: !t, status: item.status,
        waiting: state === 'waiting' || state === 'needs_input',
      };
    });
    return {
      dots, network, points, focus, matches,
      links: network.edges.map(({ pair: p }) => ({ from: p.up, to: p.down, kind: p.kinds[0] })),
      describe: (p) => pairTitle(p, ref, (owner) => {
        const task = byTask.get(owner);
        if (!task || !decisions) return task?.link_reasons;
        return { ...task.link_reasons, ...Object.fromEntries([...(task.builds_on ?? []), ...(task.link_conflicts ?? [])].map((x) => [x.decision, x.reason])) };
      }),
    };
  }, [points, byTask, byRecord, network, focus, matches, live, reviews, mergeWaits, releases, merging, releaseMode, decisions]);

  function choose(id: string | null, touch: boolean) {
    if (phone && touch && id && preview !== id) {
      setPreview(id);
      return;
    }
    setPreview(null);
    const record = id && byRecord.get(id);
    selectTask(record ? record.task : id);
    if (record) openRecord(record.id);
  }
  const action = useRef(choose);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const view = useRef<ReturnType<typeof graphView>>(null);
  const [fallback, setFallback] = useState(false);
  const empty = !tasks.length;
  useLayoutEffect(() => { action.current = choose; });
  useLayoutEffect(() => {
    if (!canvas.current || !tip.current) return;
    const v = graphView(canvas.current, tip.current, repo, (id, touch) => action.current(id, touch));
    view.current = v;
    if (!v) setFallback(true);
    return () => { v?.destroy(); view.current = null; };
  }, [repo, empty]);
  useLayoutEffect(() => {
    if (scene) view.current?.update(scene);
  }, [scene]);
  useEffect(() => {
    if (!phone || (preview && !network.index.has(preview))) setPreview(null);
  }, [network, preview, phone]);

  if (empty) return <div className="graph graph-empty">Здесь появятся задачи и связи между ними</div>;
  const pick = preview && network.index.has(preview) ? scene?.dots[network.index.get(preview)!] : null;
  const session = pick && live.get(pick.id);
  const { taskCount } = network;
  const total = taskCount + ' ' + plural(taskCount, ['задача', 'задачи', 'задач']);
  const extra = network.ids.length - taskCount;
  const count = total + (extra ? ' · ' + extra + ' ' + plural(extra, ['решение', 'решения', 'решений']) : '') + ' · ' + ties(network.edges.length);
  const hits = matches ? [...matches] : [];
  const next = hits.length ? hits[(hits.indexOf(focus ?? '') + 1) % hits.length] : null;
  const waiting = scene?.dots.some((d) => d.waiting);
  const blocked = network.edges.some(({ pair }) => pair.wait);
  const replaced = network.edges.some(({ pair }) => pair.kinds.includes('supersedes'));
  const conflict = network.edges.some(({ pair }) => pair.kinds.includes('conflict'));

  return (
    <section className="graph" aria-label="Граф задач">
      <div className="graph-tools">
        {phone && mobileQuery !== null ? (
          <>
            <input autoFocus className="field" placeholder="Поиск по графу" aria-label="Поиск по графу" value={mobileQuery}
              onChange={(e) => setMobileQuery(e.target.value)} />
            <button className="btn icon" aria-label="Закрыть поиск" onClick={() => setMobileQuery(null)}><IcClose /></button>
          </>
        ) : (
          <>
            <div className="seg" role="group" aria-label="Какие задачи показать">
              <button className={!onlyOpen ? 'on' : ''} aria-pressed={!onlyOpen} onClick={() => setOpen(false)}>Все задачи</button>
              <button className={onlyOpen ? 'on' : ''} aria-pressed={onlyOpen} disabled={!openCount} onClick={() => setOpen(true)}
                title="Открытые задачи, их родительские задачи и зависимости">Открытые</button>
            </div>
            {!!records.length && (
              <button className={'btn graph-decisions' + (decisions ? ' on' : '')} aria-pressed={decisions}
                onClick={() => setDecisions(!decisions)}><IcRecord size={16} />Решения</button>
            )}
            {phone && <button className="btn icon" aria-label="Поиск по графу" onClick={() => { setPreview(null); setMobileQuery(''); }}><IcSearch /></button>}
          </>
        )}
        {query ? <>
          {next && <button className="btn graph-results" onClick={() => choose(next, phone)} title="К следующему совпадению">
            {hits.length} {plural(hits.length, ['совпадение', 'совпадения', 'совпадений'])} <IcChevronRight size={16} />
          </button>}
          {hidden > 0 && <button className="linklike" onClick={() => setOpen(false)}>Среди скрытых · {hidden}</button>}
          {!found?.size && <span className="dim">Нет совпадений</span>}
        </> : !phone && <span className="graph-count">{count}</span>}
      </div>
      <div className="graph-stage">
        <canvas ref={canvas} tabIndex={0} aria-label={count + '. Стрелки выбирают узел, Enter открывает карточку. Плюс и минус меняют масштаб, ноль показывает весь граф.'} />
        <div className="graph-tip" ref={tip} role="status" hidden />
        {!scene && <div className="graph-busy" role="status">Располагаю задачи…</div>}
        {fallback && <div className="graph-fallback">{scene?.dots.map((d) =>
          <button key={d.id} className="linklike" onClick={() => choose(d.id, false)}>{d.detail}</button>)}</div>}
      </div>
      {pick && phone ? (
        <div className="graph-pick">
          <button className="btn" onClick={() => choose(pick.id, false)}>
            {session && isLive(session) && (
              <IcState
                state={shownState(session, reviews.get(pick.id), {
                  task: byTask.get(pick.id),
                  mergeWait: mergeWaits.get(pick.id),
                  release: releases.get(pick.id),
                  ...(merging.has(pick.id) ? { merging: true, mergeStarted: merging.get(pick.id) } : {}),
                  ...(releaseMode ? { releaseMode } : {}),
                })}
                size={14}
              />
            )}
            <span>{pick.detail}</span><IcChevronRight size={16} />
          </button>
          <button className="btn icon" aria-label="Снять выделение" onClick={() => setPreview(null)}><IcClose /></button>
        </div>
      ) : (
        <div className="graph-foot">
          <div className="graph-legend">
            {phone ? <span>{count}</span> : <>
              <span title="Чем больше связей, тем крупнее круг"><i className="graph-dot" />Задача</span>
              {scene?.dots.some((d) => d.status === 'doing') && <span><i className="graph-dot doing" />В работе</span>}
              {scene?.dots.some((d) => d.status === 'backlog') && <span><i className="graph-dot backlog" />В очереди</span>}
              {waiting && <span><i className="graph-dot waiting" />Ждёт тебя</span>}
              {blocked && <span><i className="graph-arrow" />Ждёт задачу</span>}
              {extra > 0 && <span><i className="graph-dot record" />Решение</span>}
              {replaced && <span><i className="graph-arrow replaced" />К заменённому решению</span>}
              {conflict && <span><i className="graph-line conflict" />Противоречие</span>}
            </>}
          </div>
          <div className="seg graph-scale">
            <button aria-label="Отдалить" title="Отдалить" onClick={() => view.current?.zoom(0.8)}><IcMinus size={16} /></button>
            <button aria-label="Показать весь граф" title="Показать весь граф" onClick={() => view.current?.fit()}><IcExpand size={16} /></button>
            <button aria-label="Приблизить" title="Приблизить" onClick={() => view.current?.zoom(1.25)}><IcPlus size={16} /></button>
          </div>
        </div>
      )}
    </section>
  );
}
