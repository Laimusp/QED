import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { PINNED_MAX, PROJECT_NAME_MAX } from '@shared/api';
import { SESSION_STATE_LABEL } from '@shared/labels';
import { updateProjects } from '../actions';
import { IcCheck, IcEdit, IcFolder, IcFolderOpen, IcGrip, IcPin, IcState } from '../icons2';
import { motionEase, motionMs } from '../lib/motion';
import { cleanProjectName, moveItem, togglePin, type MenuProject, type ProjectMenu as Parts } from '../lib/projects';
import { plural } from '../lib/text';
import { addToast } from '../store';

const SESSIONS_FORMS: [string, string, string] = ['сессия', 'сессии', 'сессий'];
/** The pointer goes this far before a pinned row lifts: less is a click (open the project). */
const DRAG_THRESHOLD = 4;
/** Past the ends of the list the row follows the pointer this much of the way, and no further than RUBBER_MAX. */
const RUBBER = 0.25;
const RUBBER_MAX = 12;

/**
 * The projects of the menu (`ui/design/projects.md`, `ui/design/project-pins.md`; T-076): «Закреплённые» on top in the person's order, «Открытые» (live
 * sessions), «Недавние». A row under the pointer shows «переименовать» and «закрепить»; a pinned row is dragged by the
 * mouse anywhere on it (on a touch screen — by its handle) or moved with Alt+↑/↓. Every change of the lists glides
 * (FLIP on `translate`), a lifted row follows the pointer on `transform` and settles into its slot before the order commits.
 */
export function ProjectMenu({ parts, busy, onOpen }: { parts: Parts; busy: boolean; onOpen: (p: MenuProject) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const pinnedBox = useRef<HTMLDivElement>(null);
  const flip = useFlip(box);
  const drag = usePinDrag(pinnedBox, parts.pinned, flip);
  const pin = (p: MenuProject) => {
    const next = togglePin({ pinned: parts.pinned.map((x) => x.root), names: {} }, p.root);
    if (!next) {
      addToast('warn', `Закрепить можно не больше ${PINNED_MAX} проектов → открепи ненужный`);
      return;
    }
    void updateProjects({ pinned: next });
  };
  const move = (from: number, to: number) => {
    const roots = parts.pinned.map((x) => x.root);
    const next = moveItem(roots, from, to);
    if (next !== roots) void updateProjects({ pinned: [...next] });
  };
  const row = (p: MenuProject, i = -1) => (
    <ProjectRow
      key={p.root}
      p={p}
      busy={busy}
      onOpen={() => (drag.clicked() ? undefined : onOpen(p))}
      onPin={() => pin(p)}
      onMove={i < 0 ? undefined : (by) => move(i, i + by)}
      onGrab={i < 0 ? undefined : (e) => drag.down(e, i)}
    />
  );
  const { pinned, opened, recent } = parts;
  return (
    <div className="proj-list" ref={box}>
      {pinned.length > 0 && (
        <div className="menu-label" data-flip="label:pinned">
          Закреплённые
        </div>
      )}
      <div className="proj-pinned" ref={pinnedBox}>
        {pinned.map((p, i) => row(p, i))}
      </div>
      {opened.length > 0 && (
        <div className="menu-label" data-flip="label:opened">
          Открытые
        </div>
      )}
      {opened.map((p) => row(p))}
      {recent.length > 0 && (pinned.length > 0 || opened.length > 0) && (
        <div className="menu-label" data-flip="label:recent">
          Недавние
        </div>
      )}
      {recent.map((p) => row(p))}
    </div>
  );
}

/**
 * A row: the folder (on a pinned row under the pointer — the handle), the name over the path, «ждёт тебя · N» and
 * «N сессий» of a live project, ✓ on the open one; the actions come over the right end under the pointer or focus.
 * Without a pointer (a phone) the actions stand at the end and the sessions of a live project take the path's line (T-125).
 */
function ProjectRow({
  p,
  busy,
  onOpen,
  onPin,
  onMove,
  onGrab,
}: {
  p: MenuProject;
  busy: boolean;
  onOpen: () => void;
  onPin: () => void;
  /** a pinned row: Alt+↑/↓ moves it one place */
  onMove?: (by: -1 | 1) => void;
  /** a pinned row: the pointer went down on it — maybe a drag */
  onGrab?: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  if (renaming) return <RenameRow p={p} onDone={() => setRenaming(false)} />;
  const onKey = (e: ReactKeyboardEvent) => {
    if (!onMove || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    onMove(e.key === 'ArrowUp' ? -1 : 1);
  };
  return (
    <div className={`proj-row${p.pinned ? ' pinned' : ''}`} data-flip={p.root} onPointerDown={onGrab}>
      <button
        className={`item${p.current ? ' current' : ''}${p.live > 0 ? ' live' : ''}`}
        role="menuitem"
        disabled={busy}
        title={onMove ? `${p.root}\nПеретащи, чтобы поменять место (Alt+↑/↓)` : p.root}
        onClick={onOpen}
        onKeyDown={onKey}
      >
        <span className="proj-lead">
          {p.current ? <IcFolderOpen /> : <IcFolder />}
          {onMove && <IcGrip className="proj-grip" />}
        </span>
        <span className="main">
          <span>{p.name}</span>
          <span className="path">{p.root}</span>
        </span>
        {p.live > 0 && (
          <span className="proj-meta">
            {p.waiting > 0 && (
              <span className="proj-wait">
                <IcState state="waiting" />
                {SESSION_STATE_LABEL.waiting} · {p.waiting}
              </span>
            )}
            <span className="proj-live">{plural(p.live, SESSIONS_FORMS)}</span>
          </span>
        )}
        {p.current && <IcCheck size={16} className="check" />}
      </button>
      <span className="proj-acts">
        <button className="btn icon sm ghost" title="Переименовать" aria-label={`Переименовать ${p.name}`} onClick={() => setRenaming(true)}>
          <IcEdit size={16} />
        </button>
        <button
          className="btn icon sm ghost"
          title={p.pinned ? 'Открепить' : 'Закрепить наверху'}
          aria-label={p.pinned ? `Открепить ${p.name}` : `Закрепить ${p.name}`}
          aria-pressed={p.pinned}
          onClick={onPin}
        >
          <IcPin size={16} filled={p.pinned} />
        </button>
      </span>
    </div>
  );
}

/**
 * The name in place: Enter or leaving the field keeps it, Esc puts the old one back (and leaves the menu open); an
 * empty field — the folder's name again. The menu closing by a click outside keeps what was typed.
 */
function RenameRow({ p, onDone }: { p: MenuProject; onDone: () => void }) {
  const [value, setValue] = useState(p.own || p.folder);
  const text = useRef(value);
  const settled = useRef(false);
  const commit = (v: string) => {
    if (settled.current) return;
    settled.current = true;
    const name = cleanProjectName(v, p.root);
    if (name !== p.own) void updateProjects({ name: { root: p.root, name: name || null } });
  };
  // the menu closed under the field (a click outside, a project opened): no blur comes — keep what was typed. A change
  // only: StrictMode's trial unmount sees the field as it opened.
  useEffect(
    () => () => {
      if (cleanProjectName(text.current, p.root) !== p.own) commit(text.current);
    },
    [],
  );
  return (
    <div className="item proj-edit" data-flip={p.root}>
      <span className="proj-lead">{p.current ? <IcFolderOpen /> : <IcFolder />}</span>
      <span className="main">
        <input
          className="proj-name-input"
          value={value}
          maxLength={PROJECT_NAME_MAX}
          placeholder={p.folder}
          aria-label={`Имя проекта ${p.folder}`}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => {
            setValue(e.target.value);
            text.current = e.target.value;
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit(value);
              onDone();
            } else if (e.key === 'Escape') {
              // one Esc — one layer: the field, not the menu
              e.preventDefault();
              e.stopPropagation();
              settled.current = true;
              onDone();
            }
          }}
          onBlur={() => {
            commit(value);
            onDone();
          }}
        />
        <span className="path">{value.trim() && value.trim() !== p.folder ? `папка ${p.folder} · ${p.root}` : `пусто — имя папки · ${p.root}`}</span>
      </span>
    </div>
  );
}

// ---------- FLIP of the menu's rows ------------------------------------------------------------------------------

interface Flip {
  /** the rows' places on screen now: the next commit animates from them (a drop — the row is where it was let go) */
  capture(): void;
}

/**
 * Every change of the lists glides: after each commit a row (`[data-flip]`) that moved animates `translate` from where
 * it was seen to its place (`--t-slow`), a new one fades in (`--t-base`); nothing on the menu's first paint. Places are
 * kept as layout offsets, so a glide cut by the next change starts from where the row is seen, not from its old place.
 */
function useFlip(box: RefObject<HTMLDivElement | null>): Flip {
  const last = useRef<Map<string, number> | null>(null);
  const seen = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const base = root.getBoundingClientRect().top;
    const prev = last.current;
    const captured = seen.current;
    seen.current = null;
    const next = new Map<string, number>();
    const moves: { el: HTMLElement; dy: number }[] = [];
    const enters: HTMLElement[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) {
      const key = el.dataset.flip!;
      const at = el.offsetTop - root.offsetTop;
      next.set(key, at);
      // a pinned row in a drag stands where the drag puts it (`transform`); its drop commits with its place captured
      if (!prev || (el.style.transform && !captured)) continue;
      const from = captured?.get(key) ?? (prev.has(key) ? prev.get(key)! + (el.getBoundingClientRect().top - base - at) : undefined);
      if (from === undefined) enters.push(el);
      else if (Math.abs(from - at) > 0.5) moves.push({ el, dy: from - at });
    }
    last.current = next;
    const slow = motionMs('--t-slow');
    if (!slow) return;
    const ease = motionEase();
    for (const { el, dy } of moves) {
      for (const a of el.getAnimations()) if (a.id === 'proj-flip') a.cancel();
      el.animate({ translate: [`0 ${dy}px`, '0 0'] }, { duration: slow, easing: ease }).id = 'proj-flip';
    }
    for (const el of enters) el.animate({ opacity: [0, 1], scale: [0.98, 1] }, { duration: motionMs('--t-base'), easing: ease });
  });
  return {
    capture() {
      const root = box.current;
      if (!root) return;
      const base = root.getBoundingClientRect().top;
      const m = new Map<string, number>();
      for (const el of root.querySelectorAll<HTMLElement>('[data-flip]')) m.set(el.dataset.flip!, el.getBoundingClientRect().top - base);
      seen.current = m;
    },
  };
}

// ---------- dragging a pinned row ------------------------------------------------------------------------------

interface Drag {
  /** the pinned roots the drag began over (`from` / `to` index them) */
  order: string;
  pointer: number;
  startY: number;
  from: number;
  to: number;
  active: boolean;
  rows: HTMLElement[];
  tops: number[];
  height: number;
  /** the distance between two neighbouring rows' tops */
  stride: number;
  dy: number;
}

/**
 * A pinned row follows the pointer up and down (pointer events, not HTML5 drag and drop: its picture can be neither
 * lifted nor settled); the others make room on `transform` (`--t-base`). Let go — the row settles into its slot, then
 * the order commits (the server keeps it) and the rows stand where they are seen. Esc, a lost pointer or window — the
 * row goes back. A drag ends in no click: the project does not open.
 */
function usePinDrag(list: RefObject<HTMLDivElement | null>, pinned: readonly MenuProject[], flip: Flip) {
  const drag = useRef<Drag | null>(null);
  const swallow = useRef(false);
  const order = pinned.map((p) => p.root).join('\n');
  const cleanup = useRef<(() => void) | null>(null);

  // the order committed (a drop, or the server): the rows stand where they are seen — inline transforms go before paint.
  // Another board changed it under a drag: the drag goes (its places are of the old order — a drop would move another row)
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (drag.current?.order === order) return;
    if (drag.current) {
      cleanup.current?.();
      drag.current = null;
    }
    reset(el);
  }, [order, list]);
  useEffect(() => () => cleanup.current?.(), []);

  const settle = (d: Drag, commit: boolean) => {
    const el = list.current;
    cleanup.current?.();
    if (!el) return;
    const row = d.rows[d.from];
    const moved = commit && d.to !== d.from;
    const target = moved ? (d.to - d.from) * d.stride : 0;
    if (!moved) for (const r of d.rows) if (r !== row) r.style.transform = '';
    row.classList.add('settling');
    row.style.transform = target ? `translateY(${target}px)` : '';
    const done = () => {
      // the order changed while the row settled: that drag is gone already
      if (drag.current !== d) return;
      drag.current = null;
      if (moved) {
        flip.capture();
        const roots = pinned.map((p) => p.root);
        void updateProjects({ pinned: [...moveItem(roots, d.from, d.to)] });
      } else reset(el);
    };
    const ms = motionMs('--t-base');
    if (ms) window.setTimeout(done, ms);
    else done();
  };

  const down = (e: ReactPointerEvent<HTMLElement>, from: number) => {
    if (e.button !== 0 || drag.current) return;
    const t = e.target as HTMLElement;
    if (t.closest('.proj-acts')) return;
    // a touch scrolls the menu: only the handle drags there
    if (e.pointerType !== 'mouse' && !t.closest('.proj-lead')) return;
    const el = list.current;
    if (!el) return;
    const d: Drag = { order, pointer: e.pointerId, startY: e.clientY, from, to: from, active: false, rows: [], tops: [], height: 0, stride: 0, dy: 0 };
    drag.current = d;
    const lift = () => {
      d.active = true;
      d.rows = [...el.querySelectorAll<HTMLElement>(':scope > .proj-row')];
      d.tops = d.rows.map((r) => r.offsetTop);
      d.height = d.rows[from]?.offsetHeight ?? 0;
      d.stride = d.rows.length > 1 ? d.tops[1] - d.tops[0] : d.height;
      el.classList.add('dragging');
      d.rows[from]?.classList.add('lifted');
      document.body.classList.add('proj-drag');
      (document.activeElement as HTMLElement | null)?.blur?.();
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      const raw = ev.clientY - d.startY;
      if (!d.active) {
        if (Math.abs(raw) < DRAG_THRESHOLD) return;
        lift();
      }
      ev.preventDefault();
      const n = d.rows.length;
      const min = -d.from * d.stride;
      const max = (n - 1 - d.from) * d.stride;
      const dy = raw < min ? min - Math.min(RUBBER_MAX, (min - raw) * RUBBER) : raw > max ? max + Math.min(RUBBER_MAX, (raw - max) * RUBBER) : raw;
      d.dy = dy;
      d.rows[d.from].style.transform = `translateY(${dy}px)`;
      const to = Math.max(0, Math.min(n - 1, d.from + Math.round(dy / d.stride)));
      if (to === d.to) return;
      d.to = to;
      d.rows.forEach((r, i) => {
        if (i === d.from) return;
        const shift = d.from < i && i <= to ? -d.stride : to <= i && i < d.from ? d.stride : 0;
        r.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== d.pointer) return;
      if (!d.active) {
        drag.current = null;
        cleanup.current?.();
        return;
      }
      // the click that follows this release must not open the project
      swallow.current = true;
      window.setTimeout(() => (swallow.current = false), 0);
      settle(d, ev.type === 'pointerup');
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      // one Esc — one layer: the drag, not the menu
      ev.preventDefault();
      ev.stopPropagation();
      if (d.active) settle(d, false);
      else {
        drag.current = null;
        cleanup.current?.();
      }
    };
    const onBlur = () => (d.active ? settle(d, false) : ((drag.current = null), cleanup.current?.()));
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
    cleanup.current = () => {
      cleanup.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      document.body.classList.remove('proj-drag');
    };
  };

  return {
    down,
    /** true for the click that ends a drag: it opens nothing */
    clicked: () => swallow.current,
  };
}

/** The pinned rows without drag styles, at once: no transition from where they stand to their places. */
function reset(list: HTMLElement): void {
  list.classList.remove('dragging');
  for (const r of list.querySelectorAll<HTMLElement>(':scope > .proj-row')) {
    if (!r.style.transform && !r.classList.contains('lifted') && !r.classList.contains('settling')) continue;
    r.style.transition = 'none';
    r.style.transform = '';
    r.classList.remove('lifted', 'settling');
    void r.offsetHeight;
    r.style.transition = '';
  }
}
