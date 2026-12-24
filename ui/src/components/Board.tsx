import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Task, TaskStatus } from '@shared/api';
import { settledConflicts } from '@shared/basis';
import { TASK_COLUMN_LABEL, conflictMark, taskRef } from '@shared/labels';
import { finishTask, patchTask, startTask } from '../actions';
import { IcCheck, IcChevronDown, IcChevronUp, IcDrop, IcPause, IcTerminal } from '../icons2';
import { canDrag, depRef, dropRule, openDeps, type DropKind, type DropRule } from '../lib/drop';
import { recordRelations } from '../lib/links';
import { PHONE_QUERY, type BoardTab } from '../lib/mobile';
import { workBeside } from '../lib/plans';
import { motionMs } from '../lib/motion';
import { sortColumn } from '../lib/order';
import { matchesQuery } from '../lib/text';
import { askDrop, beginBusy, endBusy, getState, isLive, recordsByTask, sessionsByTask, setBoardTab, shownSession, tasksById, useStore } from '../store';
import { Card } from './Card';
import { ColumnOrderButton } from './ColumnOrder';
import { FlipGroup } from './FlipGroup';
import { WinterWorld } from './Winter';
import { useBoardSwipe } from './useBoardSwipe';
import { useCardDrag } from './useCardDrag';
import { useMedia } from './useMedia';

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

const COLUMNS: { status: BoardTab; title: string }[] = (['backlog', 'doing', 'done'] as const).map((status) => ({ status, title: TASK_COLUMN_LABEL[status] }));

/** The phone's columns before their cards come (`useDeferredValue` of the columns out of view, T-208). */
const NO_CARDS: Record<TaskStatus, Task[]> = { backlog: [], doing: [], done: [], dropped: [] };
/** Closed cards rendered initially in «Готово» (expands smoothly on scroll / tap; search shows all matches, T-282). */
export const CLOSED_PAGE = 40;
/** Closed cards pre-rendered on the off-screen phone «Готово» tab so swipes stay instant with minimal DOM. */
const PHONE_ASIDE_CLOSED = 12;
/** Load the next slice of closed cards when scrolled within this many px of the column bottom. */
const CLOSED_SCROLL_BUFFER_PX = 400;

/** How long a card that just reached «Готово» keeps its ok-coloured double line (static, like the tab flash). */
export const LANDED_MS = 1600;

const DROP_ICON: Record<DropKind, ReactNode> = {
  start: <IcTerminal size={16} />,
  pause: <IcPause size={16} />,
  finish: <IcCheck size={16} />,
  drop: <IcDrop size={16} />,
};

/** Cards whose status just turned `done` (the server closed them: `qed done` passed). */
function useLanded(tasks: Task[]): ReadonlySet<string> {
  const prev = useRef<Map<string, TaskStatus> | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [landed, setLanded] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const before = prev.current;
    prev.current = new Map(tasks.map((t) => [t.id, t.status]));
    if (!before) return;
    const fresh = tasks.filter((t) => t.status === 'done' && before.has(t.id) && before.get(t.id) !== 'done').map((t) => t.id);
    if (!fresh.length) return;
    setLanded((s) => new Set([...s, ...fresh]));
    // not an effect cleanup: the next tasks delta (a few ms later) must not cancel the fade-out
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      setLanded((s) => {
        const next = new Set(s);
        for (const id of fresh) next.delete(id);
        return next;
      });
    }, LANDED_MS);
    timers.current.add(timer);
  }, [tasks]);
  useEffect(() => {
    const own = timers.current;
    return () => {
      for (const t of own) clearTimeout(t);
    };
  }, []);
  return landed;
}

/** The room a dragged card would take at the top of a column, with what the drop does there. */
function DropSlot({ rule, h }: { rule: DropRule; h: number }) {
  return (
    <div className={`drop-slot${rule.ok ? '' : ' no'}`} style={{ minHeight: h }}>
      {rule.ok && rule.kind && DROP_ICON[rule.kind]}
      <span>{rule.label}</span>
    </div>
  );
}

export function Board() {
  const tasks = useStore((s) => s.tasks);
  const sessions = useStore((s) => s.sessions);
  const records = useStore((s) => s.records);
  const search = useStore((s) => s.search);
  const linking = useStore((s) => s.linking);
  const releases = useStore((s) => s.releases);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const merging = useStore((s) => s.merging);
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const plans = useStore((s) => s.plans);
  const crossings = useStore((s) => s.crossings);
  const fixing = useStore((s) => s.fixing);
  const reviews = useStore((s) => s.reviews);
  const images = useStore((s) => s.images);
  const linkErrors = useStore((s) => s.linkErrors);
  const selected = useStore((s) => s.selected);
  const repoRoot = useStore((s) => s.repo?.root ?? '');
  const attention = useStore((s) => s.attention);
  const order = useStore((s) => s.order);
  /** the phone: one column at a time, chosen by its tab or a swipe (ui/design/phone.md §«Вёрстка телефона») — no dragging of cards */
  const phone = useMedia(PHONE_QUERY);
  /** the session whose chat or terminal is in front of the person: a card says «Claude ждёт в терминале» for the others */
  const onScreen = useStore((s) => shownSession(s, phone));
  const tab = useStore((s) => s.boardTab);
  const swipe = useBoardSwipe(tab);
  const [showDropped, setShowDropped] = useState(false);
  const [doneLimit, setDoneLimit] = useState(CLOSED_PAGE);
  useEffect(() => {
    setDoneLimit(CLOSED_PAGE);
  }, [repoRoot, order.done]);
  /**
   * Optimistic column of a dropped card (start / pause): the card lands at once. It holds only while the server still
   * reports the old status — the first authoritative change (the transition itself, or anything newer) wins.
   */
  const [pending, setPending] = useState<ReadonlyMap<string, { from: TaskStatus; to: TaskStatus }>>(() => new Map());
  const busyIds = useStore((s) => s.busy);
  /** the card whose menu of the right mouse button is open (CardActions.tsx) */
  const menuFor = useStore((s) => s.cardMenu?.task ?? null);
  const dropTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (dropTimer.current) clearTimeout(dropTimer.current);
    },
    [],
  );
  const flip = useRef<FlipGroup>(null);
  const landed = useLanded(tasks);
  // a `starting` session needs a 1 s clock for the «Claude ждёт в терминале» hint (8 s threshold)
  const anyStarting = sessions.some((s) => s.state === 'starting');
  const now = useNow(anyStarting ? 1000 : 30_000);
  const byId = tasksById(tasks);

  const settle = (id: string, move: { from: TaskStatus; to: TaskStatus } | null) =>
    setPending((m) => {
      const next = new Map(m);
      if (move) next.set(id, move);
      else next.delete(id);
      return next;
    });
  /** the optimistic column is live only while the server still says `from` */
  const ahead = (t: Task) => {
    const p = pending.get(t.id);
    return !!p && t.status === p.from;
  };
  const shown = (t: Task): TaskStatus => (ahead(t) ? pending.get(t.id)!.to : t.status);
  // the server moved a pending card off `from` (the transition itself or anything newer): the forecast is spent —
  // otherwise a later return to `from` while the request still runs would revive it
  useEffect(() => {
    const all = tasksById(tasks);
    const spent = [...pending].filter(([id, p]) => all.get(id)?.status !== p.from).map(([id]) => id);
    if (!spent.length) return;
    setPending((m) => {
      const next = new Map(m);
      for (const id of spent) next.delete(id);
      return next;
    });
  }, [tasks, pending]);

  const { drag, onPointerDown } = useCardDrag({
    flip,
    draggable: (id) => {
      const t = byId.get(id);
      return t && !getState().busy.has(id) && canDrag(t.status) ? t.status : null;
    },
    onEnter: (col, id, from, to) => {
      // the card would land at the top: show that spot in a scrolled column
      const all = tasksById(getState().tasks);
      const task = all.get(id);
      if (!task || !dropRule(task, from, to, all)?.ok) return;
      const body = col.querySelector<HTMLElement>('.col-body');
      if (body && body.scrollTop > 0) body.scrollTo({ top: 0, behavior: motionMs('--t-base') ? 'smooth' : 'auto' });
    },
    onDrop: (id, from, to) => {
      if (!to) return;
      const all = tasksById(getState().tasks);
      const task = all.get(id);
      if (!task || task.status !== from) return; // the server moved it meanwhile: the card just settles where it is
      const rule = dropRule(task, from, to, all);
      if (!rule?.ok) return;
      switch (rule.kind) {
        case 'start':
          if (!beginBusy(id)) return;
          settle(id, { from, to: 'doing' });
          return () =>
            void startTask(id).finally(() => {
              endBusy(id);
              settle(id, null);
            });
        case 'pause':
          if (!beginBusy(id)) return;
          settle(id, { from, to: 'backlog' });
          return () =>
            void patchTask(id, 'pause').finally(() => {
              endBusy(id);
              settle(id, null);
            });
        case 'finish':
          // the card flies home: it moves to «Готово» only when `qed done` accepts the record
          if (!beginBusy(id)) return;
          return () => void finishTask(id).finally(() => endBusy(id));
        case 'drop': {
          // after the card is home — opening the panel reflows the board under the flight; skipped if the user
          // navigated meanwhile, the board unmounted or the task left backlog/doing
          const selected0 = getState().selected;
          return () => {
            if (dropTimer.current) clearTimeout(dropTimer.current);
            dropTimer.current = setTimeout(() => {
              dropTimer.current = null;
              const s = getState();
              const t = tasksById(s.tasks).get(id);
              if (s.selected === selected0 && t && (t.status === 'backlog' || t.status === 'doing')) askDrop(id);
            }, motionMs('--t-slow'));
          };
        }
      }
    },
  });

  const cols = useMemo(() => {
    const by: Record<TaskStatus, Task[]> = { backlog: [], doing: [], done: [], dropped: [] };
    for (const t of tasks) if (matchesQuery(search, t)) by[shown(t)].push(t);
    // each column in its own order (lib/order.ts); a card in flight already stands where its move will put it
    for (const k of Object.keys(by) as TaskStatus[]) by[k] = sortColumn(by[k], order[k], ahead);
    return by;
  }, [tasks, search, pending, order]);

  /**
   * The phone shows one column, the other two wait beside it for a swipe: their cards come a moment later, drawn in the
   * background in pieces (T-208) — a new project, a reload or a state shows the column in view at once instead of
   * drawing ~200 cards, most of them in «Готово», in one go (~65 ms of a phone's frame at CPU ×4).
   */
  const aside = useDeferredValue(cols, NO_CARDS);
  const asideLate = aside !== cols;

  const dragTask = drag ? byId.get(drag.id) : undefined;
  const ruleFor = (to: TaskStatus): DropRule | null => (drag && dragTask ? dropRule(dragTask, drag.from, to, byId) : null);
  const overRule = drag?.over ? ruleFor(drag.over) : null;
  const blocked = !!overRule && !overRule.ok;
  useEffect(() => {
    document.body.classList.toggle('card-drag-no', blocked);
  }, [blocked]);
  useEffect(() => () => document.body.classList.remove('card-drag-no'), []);

  const sByTask = sessionsByTask(sessions);
  const rByTask = recordsByTask(records);
  const recById = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const relations = useMemo(() => recordRelations(records), [records]);
  const renderCards = (list: Task[]) =>
    list.map((t) => {
      const s = sByTask.get(t.id) ?? null;
      const review = reviews.get(t.id) ?? null;
      const closed = t.status === 'done' || t.status === 'dropped';
      // closed cards without an active session/review stay out of the 1 s / 30 s clock so React.memo skips them
      const cardNow = closed && (!s || !isLive(s)) && review?.status !== 'running' ? undefined : now;
      const dragged = drag?.id === t.id ? (overRule?.ok ? 'away' : 'origin') : null;
      const open = t.status === 'backlog' || t.status === 'doing' ? openDeps(t, byId) : [];
      const conflicts = t.link_conflicts ?? [];
      // a conflict a later record has settled gives no mark (T-177); the tooltip says so, by line
      const settled = conflicts.length ? settledConflicts(t, relations) : {};
      const by = (id: string) => (Object.hasOwn(settled, id) ? settled[id] : undefined);
      const title = (id: string) => recById.get(id)?.title;
      return (
        <Card
          key={t.id}
          task={t}
          session={s}
          decisions={rByTask.get(t.id)?.length ?? 0}
          linking={linking.has(t.id)}
          release={t.status === 'done' ? (releases.get(t.id) ?? null) : null}
          mergeWait={mergeWaits.get(t.id) ?? null}
          mergeStarted={merging.get(t.id)}
          releaseMode={releaseMode}
          {...workBeside(t, plans.get(t.id), crossings.get(t.id), fixing.get(t.id), (id) => byId.get(id)?.title)}
          review={review}
          images={images.get(t.id)?.length ?? 0}
          linkError={linkErrors.get(t.id) ?? null}
          attention={!!s && attention.has(s.session_id)}
          selected={selected === t.id}
          termHidden={!s || onScreen !== s.session_id}
          now={cardNow}
          drag={dragged}
          landed={landed.has(t.id)}
          busy={busyIds.has(t.id)}
          deps={open.length ? open.join(', ') : undefined}
          depsTitle={open.length ? open.map((id) => depRef(id, byId)).join(', ') : undefined}
          conflictsTitle={
            conflicts.length
              ? conflicts
                  .map((c) => {
                    const mark = conflictMark(c, by(c.decision), title);
                    return `${taskRef(c.decision, title(c.decision))}${mark ? ` · ${mark}` : ''}${c.reason ? ` — ${c.reason}` : ''}`;
                  })
                  .join('\n')
              : undefined
          }
          settled={Object.keys(settled).join(' ') || undefined}
          menuOpen={menuFor === t.id}
        />
      );
    });
  const slot = (status: TaskStatus) => {
    const rule = drag?.over === status ? ruleFor(status) : null;
    return rule && drag ? <DropSlot rule={rule} h={drag.h} /> : null;
  };
  const colClass = (status: TaskStatus, base: string) => {
    const rule = ruleFor(status);
    return [base, rule ? (rule.ok ? 'drop-ok' : 'drop-no') : '', rule && drag?.over === status ? 'drop-over' : ''].filter(Boolean).join(' ');
  };

  const dropped = cols.dropped;
  const searching = search.trim().length > 0;
  const onlyDropped = searching && COLUMNS.every((c) => !cols[c.status].length);
  const searchResult = onlyDropped && (
    !dropped.length ? <span role="status">Ничего не найдено</span> :
    !showDropped || (phone && tab !== 'done') ? (
      <button className="btn" onClick={() => {
        if (phone) setBoardTab('done');
        setShowDropped(true);
      }}>
        Показать отменённые · {dropped.length}
      </button>
    ) : null
  );
  // Selecting a closed task past the current slice reveals up to it automatically.
  const selectedDoneIdx = selected ? cols.done.findIndex((t) => t.id === selected) : -1;
  const effectiveDoneLimit = searching ? cols.done.length : Math.max(doneLimit, selectedDoneIdx >= 0 ? selectedDoneIdx + 1 : 0);
  const onDoneScroll = (e: React.UIEvent<HTMLDivElement>) => {
    if (searching || effectiveDoneLimit >= cols.done.length) return;
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < CLOSED_SCROLL_BUFFER_PX) {
      setDoneLimit((n) => Math.min(cols.done.length, Math.max(n, effectiveDoneLimit) + CLOSED_PAGE));
    }
  };
  const renderDoneMore = (shownCount: number, totalCount: number) => {
    const left = totalCount - shownCount;
    if (left <= 0) return null;
    const step = Math.min(left, CLOSED_PAGE);
    return (
      <button
        type="button"
        className="done-more"
        onClick={() => setDoneLimit((n) => Math.min(totalCount, Math.max(n, shownCount) + CLOSED_PAGE))}
      >
        Показать ещё {step} из {left}
      </button>
    );
  };

  if (phone) {
    return (
      <FlipGroup ref={flip} className="board phone">
        {/* the tabs over a strip of the three columns (useBoardSwipe): a tap on a tab or a swipe brings the next one into
            view; only the column in view takes taps (the order button inside the tabs scrolls its body to the top) */}
        <section className="col" data-status={tab} ref={swipe.ref} onPointerDown={swipe.onPointerDown} onClickCapture={swipe.onClickCapture}>
          <div className="board-tabs">
            <div className="status-tabs" role="tablist" aria-label="Колонки доски">
              {COLUMNS.map((c) => (
                <button
                  key={c.status}
                  id={`board-tab-${c.status}`}
                  className={c.status === tab ? 'on' : ''}
                  role="tab"
                  aria-selected={c.status === tab}
                  aria-controls={`board-list-${c.status}`}
                  onClick={() => setBoardTab(c.status)}
                >
                  <span>{c.title}</span>
                  <span className="count">{cols[c.status].length}</span>
                </button>
              ))}
              <span className="tab-ink" aria-hidden="true" />
            </div>
            <ColumnOrderButton status={tab} />
          </div>
          <div className="board-pages">
            <WinterWorld phone />
            <div className="board-track">
              {COLUMNS.map((c) => {
                const shownNow = c.status === tab;
                const full = shownNow ? cols[c.status] : aside[c.status];
                const limit = c.status === 'done' ? (shownNow ? effectiveDoneLimit : Math.min(effectiveDoneLimit, PHONE_ASIDE_CLOSED)) : full.length;
                const list = limit < full.length ? full.slice(0, limit) : full;
                return (
                  <div
                    className="col-body"
                    key={c.status}
                    id={`board-list-${c.status}`}
                    role="tabpanel"
                    aria-labelledby={`board-tab-${c.status}`}
                    data-flip-clip={c.status}
                    inert={!shownNow}
                    onScroll={c.status === 'done' ? onDoneScroll : undefined}
                  >
                    {renderCards(list)}
                    {c.status === 'done' && shownNow && renderDoneMore(list.length, full.length)}
                    {shownNow && searchResult && <div className="empty-line">{searchResult}</div>}
                    {c.status === 'done' && dropped.length > 0 && (shownNow || !asideLate) && (
                      <>
                        <button className="dropped-toggle" aria-expanded={showDropped} onClick={() => setShowDropped((v) => !v)}>
                          <span>{TASK_COLUMN_LABEL.dropped}</span>
                          <span className="count">{dropped.length}</span>
                          {showDropped ? <IcChevronUp size={16} /> : <IcChevronDown size={16} />}
                        </button>
                        {showDropped && renderCards(shownNow ? dropped : aside.dropped)}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </FlipGroup>
    );
  }

  if (!tasks.length && !searching) return <FlipGroup ref={flip} className="board"><WinterWorld /></FlipGroup>;

  return (
    <FlipGroup ref={flip} className={`board${drag ? ' dnd' : ''}${showDropped ? ' dropped-open' : ''}`} onPointerDown={onPointerDown} onDragStart={(e) => e.preventDefault()}>
      <WinterWorld />
      {searchResult && <div className="search-result">{searchResult}</div>}
      {COLUMNS.map((c) => {
        const full = cols[c.status];
        const list = c.status === 'done' && effectiveDoneLimit < full.length ? full.slice(0, effectiveDoneLimit) : full;
        return (
          <section className={colClass(c.status, 'col')} key={c.status} data-status={c.status}>
            <div className="col-head">
              {c.title}
              <span className="count">{full.length}</span>
              <ColumnOrderButton status={c.status} />
            </div>
            <div className="col-body" data-flip-clip={c.status} onScroll={c.status === 'done' ? onDoneScroll : undefined}>
              {slot(c.status)}
              {renderCards(list)}
              {c.status === 'done' && renderDoneMore(list.length, full.length)}
            </div>
          </section>
        );
      })}
      <section className={colClass('dropped', `col dropped${showDropped ? ' open' : ''}`)} data-status="dropped">
        {showDropped ? (
          <>
            <div className="col-head" onClick={() => setShowDropped(false)} style={{ cursor: 'pointer' }}>
              {TASK_COLUMN_LABEL.dropped}
              <span className="count">{dropped.length}</span>
              <ColumnOrderButton status="dropped" />
            </div>
            <div className="col-body" data-flip-clip="dropped">
              {slot('dropped')}
              {renderCards(dropped)}
            </div>
          </>
        ) : (
          <div className="vlabel" onClick={() => setShowDropped(true)} title="показать отменённые">
            {drag?.over === 'dropped' && overRule?.ok ? 'отменить задачу' : `отменённые ${dropped.length}`}
          </div>
        )}
      </section>
    </FlipGroup>
  );
}
