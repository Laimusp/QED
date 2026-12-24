import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MergeWait, ReleaseMode, ReleaseRun, ReviewRun, SessionInfo, Task } from '@shared/api';
import { taskAgent, taskLaunchAgent, agentWho, linkAgentOf, sessionCaps, type HasAgent } from '../lib/agent';
import { agentOf } from '@shared/api';
import { basisRank } from '@shared/basis';
import { CONFLICT_BASIS_LABEL, MERGE_LABEL, RELATION_LABEL, REVIEW_WAIT_LABEL, SESSION_STATE_LABEL, sessionStateLabel } from '@shared/labels';
import { closeWithoutSession, exclusive, openSession, retryLink, setKind, showSession, undefer } from '../actions';
import { IcCheck, IcClock, IcEdit, IcImage, IcKebab, IcMergePending, IcState, IcSwap, IcTerminal } from '../icons2';
import { EDIT_LABEL, EDIT_SUB_LINKING, editSub } from '../lib/edit';
import { reviewLine, reviewMark, reviewPhase } from '../lib/helpers';
import { taskDescription } from '../lib/markdown';
import { reviewWaitTitle, shownLabel, shownState } from '../lib/sessionstate';
import { menuPlace, menuWidth } from '../lib/menu';
import { RELEASE_CHIP, mergeChip, mergeTitle, mergeWaitLine, releaseFailedLine, releaseLabel, releaseShown, releaseTitle } from '../lib/release';
import { PHONE_QUERY, TOUCH_QUERY, matches } from '../lib/mobile';
import { oneLine, plural } from '../lib/text';
import { parseIso, relTime } from '../lib/time';
import { closeCardMenu, isLive, openCardMenu, selectTask, setEditing, useStore } from '../store';
import { KindChip, kindOf, kindSwitch } from './Kind';
import { LATER_OFF_LABEL, LATER_OFF_SUB, laterAt } from '../lib/later';
import { LaterChip } from './Later';

export interface CardProps {
  task: Task;
  session: SessionInfo | null;
  decisions: number;
  linking: boolean;
  /** the release after the task's closing (T-067; only a closed task has one): a chip, and the broken step under the title */
  release?: ReleaseRun | null;
  /** why the branch of the closed task waits in the merge queue (T-193; only with `merge: waiting`): a line under the title */
  mergeWait?: MergeWait | null;
  /** ISO start time while actively merging or running merge checks (T-378) */
  mergeStarted?: string;
  /** configured release mode of the open project (T-378) */
  releaseMode?: ReleaseMode;
  /** «План: …» of its session and the tooltip with the files (T-239, `ui/design/plans.md`; only a task in work) */
  plan?: string;
  planTitle?: string;
  /** «Одно место с T-003 «…»: файл» — it and another task in work change one place (T-239) */
  crossing?: string;
  crossingTitle?: string;
  /** «Чинит для всех: файл теста» — its «чиню» mark (T-239) */
  fixingLine?: string;
  /** the task's last second opinion (T-072): a chip while the models look, or while their answers wait for «Разобрать» */
  review?: ReviewRun | null;
  /** how many pictures the task has (T-094): «▣ 2» in the meta line; the panel shows them */
  images?: number;
  linkError: string | null;
  attention: boolean;
  selected: boolean;
  /** the session's terminal is not on screen (dock collapsed or another tab active) */
  termHidden: boolean;
  /** omitted for closed cards so Board's 1 s / 30 s clock does not break React.memo */
  now?: number;
  /** this card is being dragged: its own place shows an empty slot ('origin'), or none while it hovers another column ('away') */
  drag?: 'origin' | 'away' | null;
  /** just arrived in «Готово» from the server: a short ok-coloured double line */
  landed?: boolean;
  /** an action for this task is in flight (drop, panel button): the card cannot be dragged meanwhile */
  busy?: boolean;
  /** open dependencies, «T-002, T-005» (a string keeps memo cheap); the chip shows the first one */
  deps?: string;
  /** the same with titles, for the chip's tooltip */
  depsTitle?: string;
  /** contradicted records with titles, marks and reasons, one per line, for the tooltip of the conflict's mark */
  conflictsTitle?: string;
  /** the conflicts a later record has settled (`settledBy`), their record ids joined with spaces: no mark for them (T-177) */
  settled?: string;
  /** the menu of the right mouse button (CardActions.tsx) is open for this card: it stays lit as under the pointer */
  menuOpen?: boolean;
}

/** Tags shown on a card; the rest go into a «+N» chip (its tooltip lists them). */
const CARD_TAGS = 2;

/** A session still `starting` after this long is probably waiting for an answer in the terminal (folder trust prompt). */
export const STARTING_HINT_MS = 8000;
export const STARTING_HINT = 'Claude ждёт в терминале (возможно, вопрос о доверии папке)';

/**
 * The same for the session's own agent (T-241, T-249): only Claude Code asks about the folder (`AGENT_CAPS.trust_prompt`)
 * — another one «Codex ждёт в терминале», «Antigravity ждёт в терминале».
 */
export function startingHint(s: HasAgent): string {
  return sessionCaps(s).trust_prompt ? STARTING_HINT : `${agentWho(agentOf(s))} ждёт в терминале`;
}

export function startingTooLong(session: SessionInfo | null | undefined, now: number): boolean {
  if (!session || session.state !== 'starting') return false;
  const t = parseIso(session.started);
  return t != null && now - t >= STARTING_HINT_MS;
}

export function sessionTitle(s: SessionInfo | null): string {
  if (!s) return 'нет сессии';
  return s.state === 'crashed' ? crashedText(s) : sessionStateLabel(s);
}

const crashedText = (s: SessionInfo | null) => `${SESSION_STATE_LABEL.crashed} (код ${s?.exit_code ?? '?'})`;

/**
 * The line Claude waits on (`last_ask`) while the session waits for the user — or for its background work with a
 * question asked meanwhile (T-209: it calls once the work is over) — else the start of its last message.
 */
function claudeLine(s: SessionInfo): string {
  const asks = s.state === 'waiting' || s.state === 'needs_input' || s.state === 'background';
  if (asks && s.last_ask) return s.last_ask;
  const first = (s.last_message ?? '').split(/\r?\n/).find((l) => oneLine(l, 220)) ?? '';
  return oneLine(first, 220);
}

/**
 * Single click selects (opens the panel) after a short delay; a double click cancels it and opens the terminal.
 * The delay matters: opening the panel reflows the board, and without it the second click of a double click
 * would land on a different card.
 */
let clickTimer: ReturnType<typeof setTimeout> | null = null;
export const CLICK_DELAY_MS = 220;
/**
 * The card the first click of a pair landed on. The system counts a double click by time and place, not by element:
 * a double click on a «…» menu item closes the menu with the first click, and the second one arrives on the card that
 * was under the menu with `detail` 2 — it must not start that task. Any other click — off the cards, or on a button or
 * menu inside one («…», «повторить») — clears it.
 */
let firstClick: string | null = null;
let clickWatch = false;
function watchClicks(): void {
  if (clickWatch || typeof document === 'undefined') return;
  clickWatch = true;
  document.addEventListener(
    'click',
    (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (!t?.closest('.card[data-id]') || t.closest('button, a, input, .menu')) firstClick = null;
    },
    true,
  );
}
function onCardClick(id: string, detail: number): void {
  watchClicks();
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
  }
  // a phone has no double tap on a card: the panel opens at once instead of after a wait for a second tap, and a
  // stray second tap starts nothing (the terminal is one tap away — the Claude line of the card, its panel). A mouse in
  // a narrow window keeps its double click
  if (matches(PHONE_QUERY) && matches(TOUCH_QUERY)) {
    firstClick = null;
    selectTask(id);
    return;
  }
  if (detail >= 2) {
    // the pair began elsewhere: this click is a leftover of another target, not a double click on this card
    if (firstClick !== id) return;
    selectTask(id);
    // one action per task (store.busy): a drop or panel action in flight wins, and this one blocks the next
    void exclusive(id, () => openSession(id));
    return;
  }
  firstClick = id;
  clickTimer = setTimeout(() => {
    clickTimer = null;
    selectTask(id);
  }, CLICK_DELAY_MS);
}
/** A drag started: the pending single click must not open the panel under it, nor pair up with the next click. */
export function cancelCardClick(): void {
  if (clickTimer) clearTimeout(clickTimer);
  clickTimer = null;
  firstClick = null;
}

/**
 * The right mouse button on a card of the queue or work: the menu of all its actions at the pointer (CardActions.tsx,
 * T-110). A closed card and a long press of a finger keep the browser's own menu; during a drag nothing opens. Shift+F10
 * or the menu key has no pointer — the menu stands under the card's top row, its first item focused.
 */
function onCardContextMenu(e: React.MouseEvent<HTMLElement>, task: Task): void {
  if (task.status !== 'backlog' && task.status !== 'doing') return;
  // Chrome sends it as a PointerEvent: 'mouse', 'pen', 'touch'; '' — from the keys
  const pointer = (e.nativeEvent as Partial<PointerEvent>).pointerType;
  if (pointer === 'touch') return;
  e.preventDefault();
  // the card's «…» menu is open under the pointer: one menu at a time
  if (document.body.classList.contains('card-drag') || (e.target instanceof Element && e.target.closest('.menu'))) return;
  const keys = pointer === '' || (e.clientX === 0 && e.clientY === 0);
  const box = e.currentTarget.getBoundingClientRect();
  openCardMenu(keys ? { task: task.id, x: Math.round(box.left + 12), y: Math.round(Math.min(box.bottom, box.top + 44)), keys } : { task: task.id, x: e.clientX, y: e.clientY, keys });
}

/** Where an open card menu stands (`lib/menu.ts`): above or under «…», how far it slides right, its size limits. */
interface MenuPlace {
  up: boolean;
  dx: number;
  min: number;
  max: number;
  /** set only when the menu fits neither under nor above «…»: it scrolls inside instead of sticking out */
  maxH?: number;
}

/**
 * «…» menu of a task in the queue or in work: the kind (both), the edit window (in the queue only, ui/design/task-edit.md),
 * closing without a session (in work only); on a phone «…» opens the menu of all the task's actions instead. `busy` — an action for the task is in flight: the items wait (a click would
 * be dropped by `exclusive` without a word); `linking` — its links are being searched: the text waits for the result.
 */
function CardMenu({ task, busy, linking }: { task: Task; busy: boolean; linking: boolean }) {
  // who names tasks and finds their links (T-243): «Редактировать» says it
  const linker = useStore((s) => agentWho(linkAgentOf(s.settings)));
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<MenuPlace | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // inside the visible part of the column, never growing a scroll bar (lib/menu.ts): measured with the width it will
  // get — a narrower menu wraps into more lines; `offset*` — the opening animation moves the box, not its size
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const m = menu.current;
    const el = wrap.current?.closest<HTMLElement>('.col-body');
    const btn = wrap.current?.getBoundingClientRect();
    if (!m || !el || !btn) return;
    const box = el.getBoundingClientRect();
    const col = { left: box.left + el.clientLeft, top: box.top + el.clientTop, width: el.clientWidth, height: el.clientHeight, bar: el.offsetWidth - el.clientWidth - 2 * el.clientLeft };
    const { min, max } = menuWidth(col);
    m.style.maxWidth = `${max}px`;
    m.style.minWidth = `${min}px`;
    setPlace({ ...menuPlace(col, btn, { width: m.offsetWidth, height: m.offsetHeight }), min, max });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  // a kind set by the link search while the menu is open closes it — no item turns into the opposite one under the
  // pointer. Before the paint, and «…» stays the same element: the focus on it (the edit window gives it back there,
  // and editing drops a kind the search gave) survives
  const kindNow = kindOf(task);
  useLayoutEffect(() => setOpen(false), [kindNow]);
  const kind = kindSwitch(kindNow);
  // a phone has no right button: there «…» opens the menu of all the task's actions (CardActions.tsx, T-121) under
  // itself, and a second tap closes it; the board of a PC keeps this short menu of the rare actions
  const actions = useStore((s) => s.cardMenu?.task === task.id && !!s.cardMenu.anchor);
  const onMore = () => {
    if (!matches(PHONE_QUERY)) {
      setOpen((v) => !v);
      return;
    }
    if (actions) {
      closeCardMenu();
      return;
    }
    const b = more.current?.getBoundingClientRect();
    if (b) openCardMenu({ task: task.id, x: Math.round(b.right), y: Math.round(b.bottom), keys: false, anchor: { top: b.top, bottom: b.bottom, right: b.right } });
  };
  return (
    <div className="menu-wrap card-menu" ref={wrap} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <button ref={more} className={`more${open || actions ? ' on' : ''}`} title="Ещё" aria-label="Ещё" aria-expanded={open || actions} onClick={onMore}>
        <IcKebab size={16} />
      </button>
      {open && (
        <div
          className={`menu sm${place?.up ? ' up' : ''}`}
          role="menu"
          ref={menu}
          style={place ? { minWidth: place.min, maxWidth: place.max, right: -place.dx, ...(place.maxH !== undefined ? { maxHeight: place.maxH, overflowY: 'auto' } : {}) } : undefined}
        >
          {/* first in both columns: the same place whatever the status */}
          <button
            className="item"
            role="menuitem"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              void exclusive(task.id, () => setKind(task.id, kind.to));
            }}
          >
            <IcSwap />
            <span className="main">
              <span>{kind.label}</span>
              <span className="sub">{kind.sub}</span>
            </span>
          </button>
          {task.status === 'backlog' && (
            <button
              className="item"
              role="menuitem"
              disabled={busy || linking}
              onClick={() => {
                // the item goes with the menu: «…» keeps the focus, and the window hands it back there when it closes
                more.current?.focus();
                setOpen(false);
                setEditing(task.id);
              }}
            >
              <IcEdit />
              <span className="main">
                <span>{EDIT_LABEL}</span>
                <span className="sub">{linking ? EDIT_SUB_LINKING : editSub(linker)}</span>
              </span>
            </button>
          )}
          {laterAt(task) !== null && (
            <button
              className="item"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                void exclusive(task.id, () => undefer(task.id));
              }}
            >
              <IcClock />
              <span className="main">
                <span>{LATER_OFF_LABEL}</span>
                <span className="sub">{LATER_OFF_SUB}</span>
              </span>
            </button>
          )}
          {task.status === 'doing' && (
            <button
              className="item"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                setOpen(false);
                void exclusive(task.id, () => closeWithoutSession(task.id));
              }}
            >
              <IcCheck />
              <span className="main">
                <span>Закрыть без сессии</span>
                <span className="sub">если запись решения уже есть</span>
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The card's mark of the second opinion (T-072): accent while the models look, amber while the answers wait for you. */
const REVIEW_CHIP = {
  // ordered for after the work (T-203): quiet, the session itself still works
  queued: { cls: 'chip', text: 'второе мнение в конце' },
  running: { cls: 'chip accent', text: 'второе мнение…' },
  pending: { cls: 'chip warn', text: 'замечания ждут' },
} as const;

export const Card = memo(function Card({ task, session, decisions, linking, release, mergeWait, mergeStarted, releaseMode, plan, planTitle, crossing, crossingTitle, fixingLine, review, images: pictures = 0, linkError, attention, selected, termHidden, now, drag, landed, busy, deps, depsTitle, conflictsTitle, settled, menuOpen }: CardProps) {
  // asleep at the limit (T-101) — the limit's mark and gauge; waiting only for review/merge/release/done — its own (T-180, T-365, T-378)
  const hold = {
    task,
    mergeWait,
    release,
    ...(mergeStarted ? { merging: true, mergeStarted } : {}),
    ...(releaseMode ? { releaseMode } : {}),
  };
  const st = session ? shownState(session, review, hold) : null;
  const live = isLive(session);
  const who = useStore((s) => agentWho(taskAgent(session, taskLaunchAgent(s.settings, task.kind))));
  const cls = [
    'card',
    selected ? 'selected' : '',
    attention ? 'attention' : '',
    st === 'crashed' ? 'crashed' : '',
    drag ? `drag-origin${drag === 'away' ? ' away' : ''}` : '',
    landed ? 'landed' : '',
    busy ? 'busy' : '',
    menuOpen ? 'ctx' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const at = now ?? Date.now();
  const when = relTime(live && session ? session.updated : task.updated, at);
  // pictures describe a task too (T-094): a card with them is not «без описания»
  const noDescription = task.status !== 'done' && task.status !== 'dropped' && !pictures && !taskDescription(task.body, task.title);
  const waitsInTerminal = termHidden && startingTooLong(session, at);
  const depIds = deps ? deps.split(', ') : [];
  // the mark of a conflict — the most serious live one by what its point stands on; settled ones give none (T-177)
  const settledIds = settled ? settled.split(' ') : [];
  const conflicts = (task.link_conflicts ?? []).filter((c) => !settledIds.includes(c.decision)).sort((a, b) => basisRank(a.basis) - basisRank(b.basis));
  const top = conflicts[0];
  const extraTags = task.tags.slice(CARD_TAGS);
  // answers waiting for a task already closed say nothing; models still looking do, whatever the column
  const anyMark = reviewMark(review, live);
  // the session waits for the models (T-180): its glyph and words say it — the chip «второе мнение…» would say it twice
  // an order — only on a task in work (a closed one dropped it); the session waits for it to start — its words say it
  const mark =
    st === 'review' && (anyMark === 'running' || anyMark === 'queued')
      ? null
      : anyMark === 'queued'
        ? task.status === 'doing'
          ? anyMark
          : null
        : anyMark === 'running' || task.status === 'doing' || task.status === 'backlog'
          ? anyMark
          : null;
  return (
    <article
      className={cls}
      onClick={(e) => onCardClick(task.id, e.detail)}
      onContextMenu={(e) => onCardContextMenu(e, task)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) {
          e.preventDefault();
          selectTask(task.id);
        }
      }}
      tabIndex={0}
      title={task.status === 'backlog' || task.status === 'doing' ? `${task.title}\nДвойной щелчок — открыть сессию` : task.title}
      data-id={task.id}
      aria-busy={busy || undefined}
    >
      <div className="row">
        <span className="left">
          <span className="id">{task.id}</span>
          <KindChip kind={task.kind} />
          <LaterChip task={task} now={at} />
          {task.merge !== 'none' && (
            <span className={mergeChip(task.merge)} title={mergeTitle(task.merge, mergeWait)}>
              <IcMergePending size={16} /> {MERGE_LABEL[task.merge]}
            </span>
          )}
          {releaseShown(release) && (
            <span className={RELEASE_CHIP[release.status]} title={releaseTitle(release)}>
              {releaseLabel(release)}
            </span>
          )}
          {mark && review && (
            <span className={REVIEW_CHIP[mark].cls} title={mark === 'pending' ? `${reviewLine(review, reviewPhase(review, live), at, who)} → «Разобрать» в разделе задачи` : reviewLine(review, mark, at, who)}>
              {REVIEW_CHIP[mark].text}
            </span>
          )}
          {linking && <span className="chip accent">ищу связи…</span>}
          {!task.linked && !linking && !linkError && <span className="chip">не привязана</span>}
          {st === 'waiting' && <span className="waits">{SESSION_STATE_LABEL.waiting}</span>}
          {st === 'review' && <span className="waits review">{REVIEW_WAIT_LABEL}</span>}
          {st === 'background' && session && <span className="waits agents">{sessionStateLabel(session)}</span>}
          {st === 'limit' && session && <span className="waits limit">{sessionStateLabel(session)}</span>}
          {st === 'needs_input' && <span className="waits">{SESSION_STATE_LABEL.needs_input}</span>}
        </span>
        <span className="right">
          <span className="time">{when}</span>
          <IcState
            state={live ? st : st === 'crashed' ? 'crashed' : st === 'ended' ? 'ended' : null}
            title={
              st === 'review' && review
                ? reviewWaitTitle(review, at)
                : live && session && (st === 'merge' || st === 'merging' || st === 'release' || st === 'released' || st === 'closed' || st === 'running')
                  ? shownLabel(session, review, hold)
                  : sessionTitle(session)
            }
          />
          {(task.status === 'backlog' || task.status === 'doing') && <CardMenu task={task} busy={!!busy} linking={linking} />}
        </span>
      </div>
      <div className="title">{task.title}</div>
      {(task.tags.length > 0 || decisions > 0 || pictures > 0 || st === 'crashed' || noDescription || depIds.length > 0 || conflicts.length > 0) && (
        <div className="meta">
          {top && (
            <span
              className={top.basis ? `chip basis ${top.basis}` : 'chip warn'}
              title={conflictsTitle ?? conflicts.map((x) => `${x.decision}${x.reason ? ` — ${x.reason}` : ''}`).join('\n')}
            >
              {top.basis && <span className="dot" />}
              {top.basis ? CONFLICT_BASIS_LABEL[top.basis] : RELATION_LABEL.conflict}
              {conflicts.length > 1 && <span className="and-more">и ещё {conflicts.length - 1}</span>}
            </span>
          )}
          {depIds.length > 0 && (
            <span className="chip" title={`зависит от незакрытых: ${depsTitle ?? deps}`}>
              зависит от {depIds[0]}
              {depIds.length > 1 && ` и ещё ${depIds.length - 1}`}
            </span>
          )}
          {noDescription && <span className="chip quiet">без описания</span>}
          {task.tags.slice(0, CARD_TAGS).map((t) => (
            <span className="chip" key={t}>
              {t}
            </span>
          ))}
          {extraTags.length > 0 && (
            <span className="chip quiet" title={extraTags.join(', ')}>
              +{extraTags.length}
            </span>
          )}
          {pictures > 0 && (
            <span className="pics" title={`${plural(pictures, ['картинка', 'картинки', 'картинок'])} — в разделе задачи`} aria-label={plural(pictures, ['картинка', 'картинки', 'картинок'])}>
              <IcImage size={16} />
              {pictures}
            </span>
          )}
          {decisions > 0 && <span>{plural(decisions, ['решение', 'решения', 'решений'])}</span>}
          {st === 'crashed' && <span className="fail">{crashedText(session)}</span>}
        </div>
      )}
      {waitsInTerminal && session && (
        <div className="hintline">
          <button
            onClick={(e) => {
              e.stopPropagation();
              showSession(session.session_id);
            }}
          >
            <IcTerminal size={16} />
            <span>{startingHint(session)}</span>
          </button>
        </div>
      )}
      {session?.last_message && (
        <div
          className="claude"
          title={claudeLine(session) === session.last_ask ? session.last_ask : session.last_message}
          // on a phone the line of a live session is the way to its terminal: one tap from the board to the answer
          onClick={
            live
              ? (e) => {
                  if (!matches(PHONE_QUERY)) return;
                  e.stopPropagation();
                  showSession(session.session_id);
                }
              : undefined
          }
        >
          <IcTerminal size={16} />
          <span>{claudeLine(session)}</span>
        </div>
      )}
      {release?.status === 'failed' && (
        <div className="releaseerr" title={releaseTitle(release)}>
          {releaseFailedLine(release)}
        </div>
      )}
      {plan && (
        <div className="plan" title={planTitle}>
          {plan}
        </div>
      )}
      {crossing && (
        <div className="crossing" title={crossingTitle}>
          {crossing}
        </div>
      )}
      {fixingLine && (
        <div className="plan" title={fixingLine}>
          {fixingLine}
        </div>
      )}
      {mergeWait && (task.merge === 'waiting' || mergeWait.reason === 'close') && (
        <div className="mergewait" title={mergeWaitLine(mergeWait)}>
          {mergeWaitLine(mergeWait)}
        </div>
      )}
      {linkError && !linking && (
        <div className="linkerr">
          связи не определены ·{' '}
          <button
            onClick={(e) => {
              e.stopPropagation();
              void retryLink(task.id);
            }}
          >
            повторить
          </button>
        </div>
      )}
    </article>
  );
});
