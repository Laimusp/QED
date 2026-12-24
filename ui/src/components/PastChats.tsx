import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { PastChat } from '@shared/api';
import { LOOSE_REF } from '@shared/labels';
import { ApiError, rest } from '../api';
import { exclusive, resumeBusy, resumeChat } from '../actions';
import { IcHistory, IcSearch, IcState } from '../icons2';
import { PAST_CHATS_MAX_H, pastChatsPlace } from '../lib/menu';
import { filterPastChats, pastChatName, pastChatsError } from '../lib/text';
import { clock, relTime } from '../lib/time';
import { isLive, sessionsById, useStore } from '../store';
import { glyphTitle } from '../lib/agent';

/** From this many chats the list gets a search field: a shorter one is read at a glance. */
export const PAST_CHATS_SEARCH_FROM = 8;

/**
 * «Прошлые чаты» (T-060, ui/design/past-chats.md): a button on the terminals' bar next to «+» and, under it, the chats without a task
 * of the open project, the last used first. A row opens the chat: a live one shows its tab, an ended one goes on where
 * it stopped (`claude --resume` — the same conversation). The list is asked of the server each time it opens; the
 * board's own sessions give the live ones their state and fresh name. On a phone the list is a sheet over the bar.
 */
export function PastChats({ phone, words = false }: { phone: boolean; words?: boolean }) {
  const [open, setOpen] = useState(false);
  const [chats, setChats] = useState<PastChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  /** the list opens towards the larger free side: up from the bar at the bottom, down from it at the top (whole screen);
   *  `room` — the height that side has, the list not taller (a low window, a high dock) */
  const [place, setPlace] = useState<ReturnType<typeof pastChatsPlace>>({ left: 0, down: false, bottom: 0, room: PAST_CHATS_MAX_H });
  const wrap = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const sessions = useStore((s) => s.sessions);
  const root = useStore((s) => s.repo?.root ?? null);
  const busy = useStore((s) => s.busy);

  // another project, another list: the open one closes
  useEffect(() => setOpen(false), [root]);

  useEffect(() => {
    // opened anew — the whole list again
    if (!open) {
      setQuery('');
      return;
    }
    let alive = true;
    setError(null);
    rest
      .chats()
      .then((r) => alive && setChats(r.chats))
      .catch((e) => alive && setError(pastChatsError(e instanceof ApiError ? e.status : null, String((e as Error)?.message ?? e))));
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (t && (wrap.current?.contains(t) || menu.current?.contains(t))) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      alive = false;
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || phone) return;
    const measure = () => {
      const el = wrap.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) {
        setOpen(false);
        return;
      }
      setPlace(pastChatsPlace({ width: window.innerWidth, height: window.innerHeight }, r));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, phone]);

  const byId = useMemo(() => sessionsById(sessions), [sessions]);
  const rows = useMemo(() => {
    // the board's sessions are fresher: the state a moment ago, the name Claude Code gave during this turn
    const merged = (chats ?? []).map((c) => {
      const s = byId.get(c.session_id);
      return s ? { ...c, state: s.state, title: s.chat_title || c.title } : c;
    });
    return filterPastChats(merged, query);
  }, [chats, byId, query]);
  const searchable = (chats?.length ?? 0) >= PAST_CHATS_SEARCH_FROM;

  useEffect(() => {
    // a mouse goes straight to typing; a phone's keyboard would cover half the list
    if (open && searchable && !phone) field.current?.focus();
  }, [open, searchable, phone]);

  const pick = (c: PastChat) => {
    setOpen(false);
    void exclusive(resumeBusy(c.session_id), () => resumeChat(c.session_id, c.loose === true));
  };

  const popup = open && (
    <div
      ref={menu}
      className={`menu past-chats${phone ? '' : ' fixed'}${place.down ? ' down' : ''}`}
      style={
        phone
          ? undefined
          : {
              left: place.left,
              ...(place.down ? { top: place.top } : { bottom: place.bottom }),
              maxHeight: place.room,
            }
      }
      role="dialog"
      aria-label="Прошлые чаты"
    >
      {(error || chats?.length !== 0) && <div className="pc-head">Прошлые чаты</div>}
      {searchable && (
        <label className="search pc-search">
          <IcSearch size={18} />
          <input
            ref={field}
            value={query}
            placeholder="Найти чат"
            aria-label="Найти чат"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && rows[0]) pick(rows[0]);
            }}
          />
        </label>
      )}
      <div className="pc-list" role="list">
        {error && <div className="errors pc-error">{error}</div>}
        {!error && chats === null && <div className="pc-empty">Загружаю…</div>}
        {!error && chats !== null && chats.length === 0 && <div className="pc-empty">Прошлых чатов нет</div>}
        {!error && chats !== null && chats.length > 0 && rows.length === 0 && <div className="pc-empty">Чатов со словами «{query.trim()}» нет</div>}
        {rows.map((c) => {
          // a live chat is always among the board's sessions (the server lists every live one)
          const live = isLive(byId.get(c.session_id));
          const name = pastChatName(c);
          return (
            <button
              key={c.session_id}
              className="item pc-row"
              role="listitem"
              disabled={busy.has(resumeBusy(c.session_id))}
              title={`${name}${c.loose ? ` · ${LOOSE_REF}` : ''} · начат ${clock(c.started)}${live ? ' · идёт сейчас' : ''}`}
              onClick={() => pick(c)}
            >
              <span className="pc-name">{name}</span>
              <span className="pc-when">
                {live && <IcState state={c.state} title={glyphTitle(byId.get(c.session_id), c.state)} />}
                {/* a chat without a project (T-200): it goes on there, not in the open project */}
                {c.loose ? `${LOOSE_REF} · ${relTime(c.used)}` : relTime(c.used)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className={`menu-wrap past-chats-wrap${phone ? ' phone' : ''}`} ref={wrap}>
      {/* `words`: the button of the phone's list of sessions (T-135) — with its words, as «+ Чат» beside it */}
      {words ? (
        <button className="btn ps-foot-btn" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-haspopup="dialog">
          <IcHistory size={16} /> Прошлые чаты
        </button>
      ) : (
        <button
          className={`btn icon${phone ? ' dock-history' : ' ghost'}`}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label="Прошлые чаты"
          title="Прошлые чаты"
        >
          <IcHistory />
        </button>
      )}
      {!phone && typeof document !== 'undefined' ? (popup ? createPortal(popup, document.body) : null) : popup}
    </div>
  );
}
