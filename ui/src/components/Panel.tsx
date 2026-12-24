import { Activity, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { RecordSummary, Task, TaskStatus } from '@shared/api';
import {
  ANSWER_SECTION,
  ANSWER_TITLE,
  BASIS_LABEL,
  BASIS_NO_SOURCE_LABEL,
  CONFLICT_BASIS_LABEL,
  CONFLICT_SETTLED_GROUP,
  MERGE_LABEL,
  RECORD_STATUS_LABEL,
  RELATION_GROUP_LABEL,
  RELATION_LABEL,
  REUSABLE_LABEL,
  REVIEW_LABEL,
  STALE_LABEL,
  TASK_KIND_LABEL,
  TASK_STATUS_LABEL,
  conflictMark,
  shorten,
  standingLine,
  taskRef,
} from '@shared/labels';
import { analyzeReview, deleteTask, finishTask, openSession, patchTask, retryLink, setKind, showSession, startReview, stopReview, undefer, unuseRecord } from '../actions';
import { IcArrowLeft, IcCheck, IcChevronRight, IcClock, IcClose, IcDrop, IcEdit, IcKebab, IcMergePending, IcPause, IcRecord, IcRetry, IcReview, IcStale, IcState, IcStop, IcSwap, IcTerminal, IcTrash } from '../icons2';
import { DELETE_LABEL, DELETE_WHAT } from '../lib/cardactions';
import { canMergeAgain, mergeChip, mergeTitle, mergeWaitLine } from '../lib/release';
import { EDIT_LABEL, EDIT_SUB_LINKING, editSub } from '../lib/edit';
import { reviewAbout, usableHelpers } from '../lib/helpers';
import { shownLabel, shownState } from '../lib/sessionstate';
import { agentWho, glyphTitle, linkAgentOf, taskAgent, taskLaunchAgent } from '../lib/agent';
import { PHONE_QUERY } from '../lib/mobile';
import { type LinkGroup, type LinkRow, linkGroups, recordRelations, standingOn } from '../lib/links';
import { splitSection, taskDescription } from '../lib/markdown';
import { clampSessPanelWidth } from '../lib/sessionlist';
import { plural } from '../lib/text';
import { relTime, shortDate } from '../lib/time';
import { beginBusy, clearDeleteAsk, clearDropAsk, endBusy, getState, isLive, openRecord, recordsByTask, selectTask, sessionsByTask, setEditing, setSessPanelWidth, shownSession, tasksById, useStore } from '../store';
import { useNow } from './Board';
import { sessionTitle, startingHint, startingTooLong } from './Card';
import { KindChip, kindOf, kindSwitch } from './Kind';
import { LATER_OFF_LABEL, LATER_OFF_SUB, laterAt } from '../lib/later';
import { LaterChip } from './Later';
import { Markdown, useRefs } from './Markdown';
import { ChatMarkdown } from './chat/ChatMarkdown';
import { TaskPictures } from './TaskPictures';
import { TaskSummary, usePreview } from './TaskSummary';
import { RecordView } from './RecordView';
import { CANCEL_ORDER_TITLE, ReviewStatus } from './Review';
import { useMedia, useWindowWidth } from './useMedia';
import { useTaskBody } from './useTaskBody';

const STATUS_CLS: Record<TaskStatus, string> = { backlog: '', doing: 'accent', done: 'ok', dropped: '' };

export function StatusChip({ status }: { status: TaskStatus }) {
  return <span className={`chip lg pill ${STATUS_CLS[status]}`}>{TASK_STATUS_LABEL[status]}</span>;
}

/** What a click is «on»: the control it hit (a button, a link, a menu item…), else the element itself. */
function clickTarget(t: EventTarget | null): Element | null {
  const el = t instanceof Element ? t : null;
  return el?.closest('button, a, input, select, textarea, summary, [role="menuitem"]') ?? el;
}

/**
 * A double click counts only on what its first click hit. The system counts clicks by time and place, not by element:
 * a double click on a ⋮ item closes the menu with the first click, and the second one arrives with `detail` 2 on what
 * lay under the menu — «убрать» (the link is gone) or a link row (the panel jumps to another task). The guard swallows
 * such a click in the capture phase, before any control of the panel sees it. The first click is noted wherever it
 * lands — a header menu over the panel too; a click from the keyboard (`detail` 0) always passes.
 */
function useStrayClickGuard(): (e: React.MouseEvent) => void {
  const first = useRef<Element | null>(null);
  useEffect(() => {
    const note = (e: MouseEvent) => {
      if (e.detail <= 1) first.current = clickTarget(e.target);
    };
    document.addEventListener('click', note, true);
    return () => document.removeEventListener('click', note, true);
  }, []);
  return (e) => {
    if (e.detail < 2 || clickTarget(e.target) === first.current) return;
    e.stopPropagation();
    e.preventDefault();
  };
}

/** Below this width in «Сессии» the panel tightens padding so actions and tags still fit comfortably. */
const SESS_PANEL_NARROW = 320;

/** The panel's left edge in «Сессии» (T-361): dragged, the panel is 200…520 wide (`clampSessPanelWidth`). */
function PanelWidthHandle({ width }: { width: number }) {
  const [active, setActive] = useState(false);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault(); // no text selection while dragging
    stopDrag.current?.();
    const at = e.clientX;
    const shown = e.currentTarget.parentElement?.getBoundingClientRect().width;
    const from = shown ? Math.min(width, shown) : width;
    setActive(true);
    const move = (ev: PointerEvent) => setSessPanelWidth(clampSessPanelWidth(from + (at - ev.clientX), window.innerWidth, getState().sessListWidth));
    const cleanup = () => {
      stopDrag.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    const up = () => {
      cleanup();
      setActive(false);
    };
    stopDrag.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };
  return <div className={`panel-resizer${active ? ' active' : ''}`} onPointerDown={onDown} title="Потяни, чтобы изменить ширину" aria-hidden="true" />;
}

/**
 * `fixed` — the panel of «Сессии» (T-220): the task of the session shown beside it, with no «закрыть» — the section has no
 * layer to close; another session brings its own task. Its left edge drags its width (T-361).
 */
export function Panel({ fixed = false }: { fixed?: boolean }) {
  const selected = useStore((s) => s.selected);
  const panelRecord = useStore((s) => s.panelRecord);
  const tasks = useStore((s) => s.tasks);
  const graph = useStore((s) => s.view === 'graph' && !s.panelInstant);
  const context = useStore((s) => fixed ? s.dock.active : s.repo?.root);
  const savedWidth = useStore((s) => s.sessPanelWidth);
  const listWidth = useStore((s) => s.sessListWidth);
  const windowWidth = useWindowWidth();
  /** opened from the number over a phone's session (T-135): no entrance — fading in, it would show the board through */
  const instant = useStore((s) => s.panelInstant);
  const guard = useStrayClickGuard();
  const task = selected ? tasksById(tasks).get(selected) : undefined;
  if (!task) return null;
  const width = fixed ? (windowWidth ? clampSessPanelWidth(savedWidth, windowWidth, listWidth) : savedWidth) : null;
  const narrow = width !== null && width < SESS_PANEL_NARROW;
  const style = width !== null ? ({ '--sess-panel-w': `${width}px` } as CSSProperties) : undefined;
  return (
    <aside className={`panel${instant ? ' instant' : ''}${narrow ? ' narrow' : ''}`} style={style} aria-label="Задача" onClickCapture={guard}>
      {width !== null && <PanelWidthHandle width={width} />}
      {panelRecord && (
        <>
          <PanelHead task={task} back fixed={fixed} />
          <RecordView id={panelRecord} />
        </>
      )}
      {graph ? (
        !panelRecord && <TaskDetail key={task.id} task={task} fixed={fixed} full onTask={selectTask} />
      ) : (
        // Returning from a source keeps the expanded row and scroll position.
        <Activity mode={panelRecord ? 'hidden' : 'visible'}>
          <TaskPages key={context} task={task} fixed={fixed} />
        </Activity>
      )}
    </aside>
  );
}

type Page = { id: string; full: boolean; from?: Page };

/** Only a link followed inside the panel has a way back. A different card or session starts afresh. */
function TaskPages({ task, fixed }: { task: Task; fixed: boolean }) {
  const [page, setPage] = useState<Page>({ id: task.id, full: false });
  if (page.id !== task.id) setPage({ id: task.id, full: false });
  const from = page.from;
  const previous = useStore((s) => from && tasksById(s.tasks).get(from.id));
  const visit = (next: Page) => {
    setPage(next);
    selectTask(next.id);
  };
  return (
    <TaskDetail
      key={task.id}
      task={task}
      fixed={fixed}
      full={page.full}
      onToggle={() => setPage({ ...page, full: !page.full })}
      onTask={(id) => visit({ id, full: false, from: page })}
      back={from && previous && (
        <button className="task-return" onClick={() => visit(from)} title="Назад к задаче">
          <IcArrowLeft size={16} /> {taskRef(previous.id, previous.title)}
        </button>
      )}
    />
  );
}

/**
 * The head of the panel: «назад» (to the task when a record is open, to the board on the phone), number and pills,
 * then the task's ⋮ (`menu`) and «закрыть» (not in «Сессии» — `fixed`). ⋮ lives here, not in the action row (T-087): there
 * it took 48 px from «Второе мнение» and «Готово», and a ghost button among framed ones read as a stray glyph.
 */
function PanelHead({ task, back = false, menu, fixed = false }: { task: Task; back?: boolean; menu?: React.ReactNode; fixed?: boolean }) {
  const mergeWait = useStore((s) => s.mergeWaits.get(task.id) ?? null);
  const now = useNow(30_000);
  return (
    <div className={`panel-head${back ? ' back' : ''}`}>
      {back && (
        <button className="btn icon ghost" onClick={() => openRecord(null)} title="Назад к задаче">
          <IcArrowLeft />
        </button>
      )}
      {/* the phone: the panel covers the board — back to it, where a phone looks for it (mobile.css shows it there only) */}
      {!back && (
        <button className="btn ghost panel-back" onClick={() => selectTask(null)} title="Назад к доске">
          <IcArrowLeft /> Назад
        </button>
      )}
      {/* number and pills wrap onto a second line rather than push ⋮ and «закрыть» off the panel */}
      <span className="head-tags">
        <span className="id">{task.id}</span>
        <StatusChip status={task.status} />
        <KindChip kind={task.kind} lg />
        <LaterChip task={task} now={now} lg />
        {task.merge !== 'none' && (
          <span className={`${mergeChip(task.merge)} lg pill`} title={mergeTitle(task.merge, mergeWait)}>
            <IcMergePending size={16} /> {MERGE_LABEL[task.merge]}
          </span>
        )}
      </span>
      {menu}
      {!fixed && (
        <button className="btn icon ghost panel-close" onClick={() => selectTask(null)} title="Закрыть (Esc)">
          <IcClose />
        </button>
      )}
    </div>
  );
}

/** Keep the way into the session when confirmation controls replace the action bar. */
function Description({ task, onOpen }: { task: Task; onOpen?: () => void }) {
  const refs = useRefs();
  const description = taskDescription(task.body, task.title);
  // Links come from the card fields, the answer has its own section.
  const { rest } = splitSection(splitSection(splitSection(task.body, 'Задача').rest, 'Связи').rest, ANSWER_SECTION);
  const closed = task.status === 'done' || task.status === 'dropped';
  return (
    <>
      {description ? (
        <Markdown text={`## Задача\n${description}`} refs={refs} />
      ) : !closed && (
        <div className="md">
          <p className="dim">
            {onOpen ? <button className="linklike" onClick={onOpen}>Добавь описание в сессии</button> : 'Добавь описание в сессии'}
          </p>
        </div>
      )}
      {rest && <Markdown text={rest} refs={refs} hideEmpty />}
    </>
  );
}

/** «Задача» of a closed card while its body is on its way (T-227), or why it did not come. */
function BodyWait({ error }: { error: string | null }) {
  return (
    <div className="md">
      <h2>Задача</h2>
      <p className="dim">{error ? `описание не загрузилось: ${error}` : 'загрузка…'}</p>
    </div>
  );
}

/** Height of a long answer before «Показать целиком», px: about 12 lines of 14 px text. */
const ANSWER_CLIP_PX = 280;

/**
 * Claude's last answer to the person, kept on the card when the task closed (T-066): first in the panel — what was made,
 * how and where to use it, when the session is long gone. Claude's text as in the chat, a step smaller; a long one is
 * cut to `ANSWER_CLIP_PX` with «Показать целиком» under it (no fade: DESIGN §«Правила»).
 */
function Answer({ text }: { text: string }) {
  const refs = useRefs();
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const check = () => setLong(el.scrollHeight > ANSWER_CLIP_PX + 1);
    check();
    // the text's own box: fonts and the panel's width change its height, the clipped outer box stays put
    const inner = el.firstElementChild;
    if (!inner || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [text]);
  return (
    <div className="answer">
      <div className="section-label">{ANSWER_TITLE}</div>
      <div ref={box} className={`answer-text${long && !open ? ' clipped' : ''}`}>
        <ChatMarkdown text={text} refs={refs} small />
      </div>
      {long && (
        <button className="linklike answer-more" onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Показать целиком'}
        </button>
      )}
    </div>
  );
}

/** An item of ⋮: `title` is its tooltip and the line under it; `disabled` — it waits for something (the line says what). */
interface MoreItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  title?: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
}

/**
 * ⋮ in the head of the panel: the rare actions (pause, re-link, merge, edit, kind, cancel; on the phone «Второе
 * мнение» first). The menu opens down, under the head. `closeOn` — a change of it (the task's status or kind, from the
 * server) closes an open menu before the paint: no item turns into another under the pointer, and ⋮ stays the same
 * element — the focus on it survives (the edit window gives it back there).
 */
function MoreMenu({ items, disabled, closeOn }: { items: MoreItem[]; disabled?: boolean; closeOn: string }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => setOpen(false), [closeOn]);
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
  if (!items.length) return null;
  return (
    <div className="menu-wrap" ref={wrap}>
      <button ref={btn} className={`btn icon ghost${open ? ' on' : ''}`} title="Ещё" aria-label="Ещё" aria-expanded={open} disabled={disabled} onClick={() => setOpen((v) => !v)}>
        <IcKebab />
      </button>
      {open && (
        <div className="menu sm" role="menu">
          {items.map((it) => (
            <button
              key={it.key}
              className="item"
              role="menuitem"
              title={it.title}
              disabled={it.disabled}
              onClick={() => {
                // the item goes with the menu: ⋮ keeps the focus (the edit window hands it back there when it closes)
                btn.current?.focus();
                setOpen(false);
                it.onClick();
              }}
            >
              {it.icon}
              <span className="main">
                <span style={it.danger ? { color: 'var(--err)' } : undefined}>{it.label}</span>
                {it.title && <span className="sub">{it.title}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface TaskDetailProps {
  task: Task;
  fixed: boolean;
  full: boolean;
  onToggle?: () => void;
  onTask: (id: string) => void;
  back?: React.ReactNode;
}

function TaskDetail({ task: stored, fixed, full, onToggle, onTask, back }: TaskDetailProps) {
  const body = useRef<HTMLDivElement>(null);
  // a closed card comes in the state without its body (T-227): the panel loads it
  const { task, loading, error: bodyError } = useTaskBody(stored);
  const sessions = useStore((s) => s.sessions);
  const records = useStore((s) => s.records);
  const tasks = useStore((s) => s.tasks);
  const linking = useStore((s) => s.linking.has(task.id));
  const linkError = useStore((s) => s.linkErrors.get(task.id) ?? null);
  const doneErrors = useStore((s) => s.doneErrors.get(task.id) ?? null);
  const helpers = useStore((s) => s.helpers);
  const review = useStore((s) => s.reviews.get(task.id) ?? null);
  const mergeWait = useStore((s) => s.mergeWaits.get(task.id) ?? null);
  const release = useStore((s) => s.releases.get(task.id) ?? null);
  const mergeStarted = useStore((s) => s.merging.get(task.id));
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const phone = useMedia(PHONE_QUERY);
  const onScreen = useStore((s) => shownSession(s, phone));
  const [dropping, setDropping] = useState(false);
  const [reason, setReason] = useState('');
  // «Удалить задачу» (T-111): the row that asks to confirm takes the place of the actions, as the reason of a cancel does
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  // the card was dropped on «Отменённые»: ask for the reason right away
  const dropAsk = useStore((s) => s.dropAsk === task.id);
  useEffect(() => {
    if (!dropAsk) return;
    if (task.status === 'backlog' || task.status === 'doing') setDropping(true);
    clearDropAsk();
  }, [dropAsk, task.status]);
  // «Удалить задачу» of the card's menu: the panel opens with its confirm row
  const deleteAsk = useStore((s) => s.deleteAsk === task.id);
  useEffect(() => {
    if (!deleteAsk) return;
    if (task.status === 'backlog' || task.status === 'doing') {
      setDropping(false);
      setDeleting(true);
    }
    clearDeleteAsk();
  }, [deleteAsk, task.status]);
  // a task closed or cancelled meanwhile (on another board, by Claude) cannot be deleted: the row goes
  useEffect(() => {
    if (task.status !== 'backlog' && task.status !== 'doing') setDeleting(false);
  }, [task.status]);
  const asking = dropping || deleting;

  const session = sessionsByTask(sessions).get(task.id) ?? null;
  const live = isLive(session);
  const who = useStore((s) => agentWho(taskAgent(session, taskLaunchAgent(s.settings, task.kind))));
  // who names tasks and finds their links (T-243): «Редактировать» says it
  const linker = useStore((s) => agentWho(linkAgentOf(s.settings)));
  const now = useNow(session?.state === 'starting' ? 1000 : 30_000);
  const waitsInTerminal = !!session && startingTooLong(session, now) && onScreen !== session.session_id;
  const recs: RecordSummary[] = recordsByTask(records).get(task.id) ?? [];
  const decisions = usePreview(recs);
  const byId = tasksById(tasks);
  const relations = useMemo(() => recordRelations(records), [records]);
  const groups = useMemo(() => linkGroups(task, tasks, relations), [task, tasks, relations]);
  const recordsById = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const answer = useMemo(() => splitSection(task.body, ANSWER_SECTION).content, [task.body]);

  // one action per task across the board and the panel (store.busy): a drop in flight disables these buttons too
  const inflight = useStore((s) => s.busy.has(task.id));
  const run = async (label: string, fn: () => Promise<unknown>) => {
    if (!beginBusy(task.id)) return;
    setBusy(label);
    try {
      await fn();
    } finally {
      setBusy(null);
      endBusy(task.id);
    }
  };
  // the queue and work can still change: kind, links built on, cancel
  const canAct = task.status === 'backlog' || task.status === 'doing';

  /**
   * A linked task: number · title in one line, then why — up to two lines. A record («Противоречит решениям»,
   * «Опирается на»): what was chosen, up to two lines — its number nobody remembers lives in the tooltip; under it why,
   * whether it is an analysis and whether it no longer holds. While the task can change, a record it builds on has
   * «убрать» next to the row (two buttons side by side, never one inside the other).
   * A contradicted record (ui/design/conflict-basis.md): the mark by what the disputed point stands on, the choice and its
   * date, the point itself, where it comes from and how many tasks stand on the record; a settled one — grey, with
   * «уже пересмотрено в …» in place of the mark.
   */
  const linkRow = (g: LinkGroup, row: LinkRow) => {
    const isRecord = g.kind === 'conflict' || g.kind === 'builds_on';
    const record = isRecord ? recordsById.get(row.id) : undefined;
    const title = isRecord ? record?.title : byId.get(row.id)?.title;
    const missing = isRecord ? 'запись не найдена' : 'задача не найдена';
    const also = row.kinds.slice(1).map((k) => RELATION_LABEL[k]);
    const about = record ? [record.analysis ? TASK_KIND_LABEL.analysis : '', record.status !== 'accepted' ? RECORD_STATUS_LABEL[record.status] : ''] : [];
    const c = g.kind === 'conflict' ? row.conflict : undefined;
    const basis = c && !g.settled && c.point ? c.basis : undefined;
    const settledLine = g.settled ? conflictMark({}, row.settledBy ?? '', (id) => recordsById.get(id)?.title) : '';
    const standing = basis ? standingOn(row.id, tasks, records, task.id) : 0;
    const origin = basis ? [c?.source || BASIS_NO_SOURCE_LABEL[basis], standing ? standingLine(standing) : ''] : [];
    // a settled row says only why it no longer counts and what the task disputed
    const sub = (g.settled ? [settledLine, row.reason] : [...origin, row.closed ? 'уже закрыта' : '', also.length ? `также: ${also.join(', ')}` : '', row.reason, ...about]).filter(Boolean).join(' · ');
    const tip = title ? `${row.id} «${title}»${row.reason ? ` — ${row.reason}` : ''}` : isRecord ? `${row.id} — ${missing}` : missing;
    const key = `${g.kind}${g.settled ? 's' : ''}${row.id}`;
    const conflictCls = g.kind === 'conflict' ? (g.settled ? ' settled' : ' conflict') : '';
    const rowButton = (k?: string) => (
      <button
        key={k}
        className={`rowbtn link${isRecord ? ' rec' : ''}${conflictCls}${title ? '' : ' static'}${row.closed ? ' closed' : ''}`}
        onClick={() => title && (isRecord ? openRecord(row.id) : onTask(row.id))}
        title={tip}
        disabled={!title}
      >
        <span className="main">
          {basis && (
            <span className={`chip basis ${basis}`}>
              <span className="dot" />
              {CONFLICT_BASIS_LABEL[basis]}
            </span>
          )}
          {isRecord && title ? (
            <span className="t">
              {title}
              {basis && record && <span className="date">{shortDate(record.date)}</span>}
            </span>
          ) : (
            <span className="t">
              <span className="id">{row.id}</span>
              {title ? ` · ${title}` : isRecord ? ` — ${missing}` : ` · ${missing}`}
            </span>
          )}
          {basis && c?.point && (
            <span className="point">
              <span className={`lab ${basis}`}>{BASIS_LABEL[basis]}:</span>
              {c.point}
            </span>
          )}
          {sub && <span className="sub">{sub}</span>}
        </span>
        {title ? <IcChevronRight size={16} /> : <span />}
      </button>
    );
    if (!canAct || !row.kinds.includes('builds_on')) return rowButton(key);
    return (
      <div className="linkrow" key={key}>
        {rowButton()}
        <button
          className="btn icon ghost sm unlink"
          title={`Убрать: задача больше не ${RELATION_LABEL.builds_on} эту запись`}
          aria-label={`Убрать ${taskRef(row.id, title)}`}
          disabled={!!busy || inflight}
          onClick={() => void run('unuse', () => unuseRecord(task.id, row.id))}
        >
          <IcClose size={16} />
        </button>
      </div>
    );
  };

  // waiting only for its second opinion, merge, active release or pre-close done — its own glyph and words (T-180, T-365, T-378)
  const hold = {
    task,
    mergeWait,
    release,
    ...(mergeStarted ? { merging: true, mergeStarted } : {}),
    ...(releaseMode ? { releaseMode } : {}),
  };
  const stateIcon = live ? shownState(session!, review, hold) : session?.state === 'crashed' ? 'crashed' : session?.state === 'ended' ? 'ended' : null;
  const open = () => void run('open', () => openSession(task.id));
  const showSessionState = task.status !== 'backlog' || !!session;
  const description = loading || bodyError ? <BodyWait error={bodyError} /> : <Description task={task} onOpen={asking && !busy && !inflight ? open : undefined} />;
  // a repeated `qed done` of the closed task merges the branch that did not merge (SPEC §«Параллельная работа»)
  const mergeAgain = () => void run('merge', () => patchTask(task.id, 'done'));
  const kind = kindSwitch(kindOf(task));
  // «Второе мнение» (T-072): a task in work and at least one model connected and logged in; one at a time per task
  const usable = usableHelpers(helpers);
  const canReview = task.status === 'doing' && usable.length > 0;
  // ordered for after the work (T-203): «Отменить» in its place, as «Остановить» while the models look
  const reviewQueued = review?.status === 'queued' && task.status === 'doing';
  const reviewGoing = review?.status === 'running' || reviewQueued;
  const many = usable.length > 1;
  const reviewWhat = reviewAbout(usable.map((h) => h.id), kindOf(task) === 'analysis');
  const reviewTitle = reviewQueued
    ? `Уже заказано — запустится, когда ${who} закончит работу`
    : reviewGoing
      ? 'Уже идёт — ход под кнопками'
      : `${reviewWhat} и ${many ? 'напишут' : 'напишет'} замечания; разберёт их ${who}${live ? ` — пока ${who} работает, запустится, когда он закончит` : ''}`;
  const askReview = () => void run('review', () => startReview(task.id));
  const stopIt = () => void run('stop-review', () => stopReview(task.id));
  // the line of the review: while the task can still change (or its models still look)
  const reviewShown = !!review && (canAct || reviewGoing);
  // the menu of the right mouse button on the card (CardActions.tsx, lib/cardactions.ts) offers the same actions under the
  // same conditions: an action added here goes there too
  const more: MoreItem[] = [];
  // the phone (360 px) has no room for «Второе мнение» beside «Готово» without cutting its words: it leads ⋮ there
  if (canReview && phone) more.push({ key: 'review', label: REVIEW_LABEL, title: reviewGoing ? reviewTitle : reviewWhat, icon: <IcReview />, onClick: askReview, disabled: reviewGoing });
  if (task.status === 'doing') more.push({ key: 'pause', label: 'Пауза', title: 'Вернуть в очередь', icon: <IcPause />, onClick: () => void run('pause', () => patchTask(task.id, 'pause')) });
  if (!task.linked && !linking) more.push({ key: 'link', label: 'Привязать', title: 'Определить связи с другими задачами заново', icon: <IcRetry />, onClick: () => void retryLink(task.id) });
  if (canMergeAgain(task.merge)) more.push({ key: 'merge', label: 'Влить ветку', title: 'Ещё раз влить ветку задачи в основную', icon: <IcMergePending />, onClick: mergeAgain });
  // the text of a task in the queue (ui/design/task-edit.md); while its links are being searched it waits for the result
  if (task.status === 'backlog') more.push({ key: 'edit', label: EDIT_LABEL, title: linking ? EDIT_SUB_LINKING : editSub(linker), icon: <IcEdit />, onClick: () => setEditing(task.id), disabled: linking });
  if (canAct) more.push({ key: 'kind', label: kind.label, title: kind.sub, icon: <IcSwap />, onClick: () => void run('kind', () => setKind(task.id, kind.to)) });
  if (laterAt(task) !== null) more.push({ key: 'undefer', label: LATER_OFF_LABEL, title: LATER_OFF_SUB, icon: <IcClock />, onClick: () => void run('undefer', () => undefer(task.id)) });
  if (canAct) more.push({ key: 'drop', label: 'Отменить задачу', icon: <IcDrop />, onClick: () => setDropping(true), danger: true });
  if (canAct) more.push({ key: 'delete', label: DELETE_LABEL, title: 'Насовсем — спрошу подтверждение', icon: <IcTrash />, onClick: () => setDeleting(true), danger: true });

  return (
    <>
      {/* a change of status or kind from the server closes the open menu — no item turns into another under the pointer;
          while the reason of a cancel is asked (or a deletion waits for its confirmation), that row is the only way on */}
      <PanelHead task={task} fixed={fixed} menu={<MoreMenu closeOn={`${task.status}:${kindOf(task)}`} items={more} disabled={!!busy || inflight || asking} />} />
      <div className="panel-body" ref={body}>
        {back}
        <h2>{full ? task.title : shorten(task.title, 80)}</h2>
        {(showSessionState || (full && task.tags.length > 0)) && (
          <div className="state-line">
            {showSessionState && <IcState state={stateIcon} size={14} title={glyphTitle(session, stateIcon, hold)} />}
            {showSessionState && <span className="label">{live && session ? shownLabel(session, review, hold) : sessionTitle(session)}</span>}
            {session && <span className="dim">· {relTime(session.updated)}</span>}
            {full && session?.worktree && <span className="chip">рабочая копия</span>}
            {full && task.tags.map((t) => (
              <span className="chip" key={t}>
                {t}
              </span>
            ))}
          </div>
        )}
        {full && task.status === 'backlog' && description}
        {/* why the branch waits in the merge queue, in the merge command's words (T-193): whole, it wraps */}
        {mergeWait && <div className="mergewait-line">{mergeWaitLine(mergeWait)}</div>}
        {waitsInTerminal && session && (
          <div className="hintline">
            <button onClick={() => showSession(session.session_id)}>
              <IcTerminal size={16} />
              <span>{startingHint(session)}</span>
            </button>
          </div>
        )}
        {/* a question asked while Claude's background work runs shows too, but calls nobody yet (T-209);
            a closed task waiting in merge queue or releasing has no real ask (T-365) */}
        {session?.last_ask &&
          stateIcon !== 'merge' &&
          stateIcon !== 'merging' &&
          stateIcon !== 'release' &&
          stateIcon !== 'released' &&
          stateIcon !== 'closed' &&
          (session.state === 'waiting' || session.state === 'needs_input' || session.state === 'background') && (
          <div className={session.state === 'background' ? 'hintline ask quiet' : 'hintline ask'}>
            <button onClick={() => showSession(session.session_id)} title="Показать терминал">
              <IcTerminal size={16} />
              <span>{session.last_ask}</span>
            </button>
          </div>
        )}

        {answer && <Answer text={answer} />}

        {doneErrors && (
          <div className="errors">
            <div className="section-label">Нельзя завершить</div>
            <ul>
              {doneErrors.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </div>
        )}

        {/* the pictures pasted with the task (T-094): before «Связи», seen without scrolling to the description */}
        <TaskPictures task={task.id} />

        {(linking || !!linkError || (full && groups.length > 0)) && (
          <div>
            <div className="section-label">Связи</div>
            {linking && <div className="note">ищу связи…</div>}
            {!linking && linkError && (
              <div className="note" style={{ marginBottom: 8 }}>
                связи не определены ({linkError}) ·{' '}
                <button className="linklike" onClick={() => void retryLink(task.id)}>
                  повторить
                </button>
              </div>
            )}
            {full && groups.map((g) => (
              <div className="link-group" key={`${g.kind}${g.settled ? '-settled' : ''}`}>
                <div className="glabel">{g.settled ? CONFLICT_SETTLED_GROUP : RELATION_GROUP_LABEL[g.kind]}</div>
                <div className="rows">{g.rows.map((row) => linkRow(g, row))}</div>
              </div>
            ))}
          </div>
        )}

        {!full && (
          <>
            <TaskSummary task={task} groups={groups} records={recordsById} tasks={byId} onTask={onTask} />
            {(loading || bodyError) && <BodyWait error={bodyError} />}
          </>
        )}

        {recs.length > 0 && (full || (!canAct && !answer)) && (
          <div>
            <div className="section-label">{plural(recs.length, ['запись решения', 'записи решений', 'записей решений'])}</div>
            <div className="rows">
              {(full ? recs : decisions.rows).map((r) => (
                <button className="rowbtn" key={r.id} onClick={() => openRecord(r.id)} title={r.summary || r.id}>
                  <IcRecord />
                  <span className="main">
                    <span className="t">{r.title}</span>
                    <span className="sub">
                      <span className="mono">
                        {shortDate(r.date)} · класс {r.class}
                      </span>
                      {r.reusable && ` · ${REUSABLE_LABEL}`}
                    </span>
                  </span>
                  <span className="st">
                    <span className={r.status}>{RECORD_STATUS_LABEL[r.status]}</span>
                    {r.stale && <IcStale size={16} className="stale" title={`${STALE_LABEL}: файлы решения менялись после его коммита`} />}
                  </span>
                </button>
              ))}
              {!full && decisions.more}
            </div>
          </div>
        )}

        {full && task.status !== 'backlog' && description}
      </div>

      {onToggle && (
        <button
          className="task-version"
          onClick={() => {
            if (body.current) body.current.scrollTop = 0;
            onToggle();
          }}
        >
          {full ? 'Краткая версия' : 'Полная версия'}
          {full ? <IcArrowLeft size={16} /> : <IcChevronRight size={16} />}
        </button>
      )}

      <div className={`panel-actions${(canReview || reviewGoing) && task.status === 'doing' && !phone && !asking ? ' with-review' : ''}`}>
        {deleting ? (
          <div className="reason confirm" role="group" aria-label={`${DELETE_LABEL} ${task.id}`} onKeyDown={(e) => {
              // the confirmation's own Esc: in «Сессии» it must not stop Claude too (App.tsx)
              if (e.key !== 'Escape') return;
              e.preventDefault();
              setDeleting(false);
            }}
          >
            <span className="what">{DELETE_WHAT}</span>
            <button className="btn lg danger solid" autoFocus disabled={!!busy || inflight} onClick={() => void run('delete', () => deleteTask(task.id))}>
              <IcTrash size={16} /> Удалить
            </button>
            <button className="btn icon ghost lg" onClick={() => setDeleting(false)} title="Не удалять">
              <IcClose />
            </button>
          </div>
        ) : dropping ? (
          <div className="reason">
            <input className="input" autoFocus placeholder="причина отмены" value={reason} onChange={(e) => setReason(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setDropping(false)} />
            <button
              className="btn lg danger solid"
              disabled={!!busy || inflight || !reason.trim()}
              onClick={() =>
                void run('drop', async () => {
                  if (await patchTask(task.id, 'drop', reason.trim())) {
                    setDropping(false);
                    setReason('');
                  }
                })
              }
            >
              Отменить задачу
            </button>
            <button className="btn icon ghost lg" onClick={() => setDropping(false)} title="Не отменять">
              <IcClose />
            </button>
          </div>
        ) : (
          <>
            {task.status === 'backlog' && (
              <button className="btn lg primary" disabled={!!busy || inflight} onClick={open}>
                <IcTerminal /> Открыть сессию
              </button>
            )}
            {task.status === 'doing' && (
              <>
                <button className="btn lg primary" disabled={!!busy || inflight} onClick={open}>
                  <IcTerminal /> {live ? 'Показать сессию' : 'Открыть сессию'}
                </button>
                {/* next to «Готово»: the models look first, then Claude closes the task (the phone has it in ⋮). While they
                    look it is «Остановить» — another element (`key`): the second click of a double click is swallowed by the
                    stray-click guard instead of stopping what the first one started */}
                {canReview && !phone && !reviewGoing && (
                  <button key="review" className="btn lg review-btn" disabled={!!busy || inflight} onClick={askReview} title={reviewTitle}>
                    <IcReview size={16} /> {REVIEW_LABEL}
                  </button>
                )}
                {!phone && reviewGoing && !reviewQueued && (
                  <button key="stop-review" className="btn lg review-btn" disabled={!!busy || inflight} onClick={stopIt} title="Остановить второе мнение: процессы моделей закроются">
                    <IcStop size={16} /> Остановить
                  </button>
                )}
                {!phone && reviewQueued && (
                  <button key="cancel-review" className="btn lg review-btn" disabled={!!busy || inflight} onClick={stopIt} title={CANCEL_ORDER_TITLE}>
                    <IcClose size={16} /> Отменить
                  </button>
                )}
                <button
                  className="btn lg"
                  disabled={!!busy || inflight}
                  onClick={() => void run('done', () => finishTask(task.id))}
                  title={live ? `Попросить ${who} закрыть задачу записью решения (в открытой сессии)` : `Открыть сессию, в которой ${who} закроет задачу записью решения`}
                >
                  <IcCheck size={16} /> Готово
                </button>
              </>
            )}
            {canMergeAgain(task.merge) && task.status !== 'doing' && (
              <button className="btn lg wide" title="Ещё раз влить ветку задачи в основную" disabled={!!busy || inflight} onClick={mergeAgain}>
                <IcMergePending size={16} /> Влить ветку
              </button>
            )}
            {reviewShown && review && (
              <ReviewStatus
                run={review}
                live={live}
                who={who}
                busy={!!busy || inflight}
                // the PC has «Остановить» in the row of a task in work, in place of «Второе мнение»
                onStop={phone || task.status !== 'doing' ? stopIt : undefined}
                onAnalyze={() => void run('analyze', () => analyzeReview(task.id))}
              />
            )}
          </>
        )}
      </div>
    </>
  );
}
