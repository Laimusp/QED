import { useEffect, useMemo, useRef, useState } from 'react';
import { goToSession, openLastSession, openRepo, pickRepo } from '../actions';
import { IcBoard, IcChevronDown, IcClose, IcFolderOpen, IcGraph, IcRepo, IcSearch, IcSettings, IcSoundOff, IcSoundOn, IcState, IcStats, IcTerminal } from '../icons2';
import { PHONE_QUERY } from '../lib/mobile';
import { folderName, projectMenu, projectName, waitsElsewhere } from '../lib/projects';
import { plural, waitingCount, waitingRows } from '../lib/text';
import { getState, liveCount, projectOpened, setSearch, setSettingsOpen, setSound, setView, tasksById, toggleStatsOpen, useStore } from '../store';
import { Brand } from './Brand';
import { HelperLimits } from './HelperLimits';
import { Limits, LimitsMini } from './Limits';
import { ProjectMenu } from './ProjectMenu';
import { UpdateButton } from './UpdateButton';
import { WinterSpacer } from './Winter';
import { useMedia } from './useMedia';

const SESSIONS_FORMS: [string, string, string] = ['сессия', 'сессии', 'сессий'];
const DAYS_FORMS: [string, string, string] = ['день', 'дня', 'дней'];
/**
 * The limits' whole block fits the header from here: the project, «Доска / Граф / Сессии», the search, «Ждут тебя», two
 * windows with their reset times, the sound and the settings; narrower — the gauge.
 */
const LIMITS_BLOCK_QUERY = '(min-width: 1600px)';

/**
 * «Ждут тебя · N» — sessions of tasks and chats where Claude waits for the user (`waiting` / `needs_input`), of every
 * project (T-030); hidden at N = 0. A row is «T-002 «Кэш ответов API»» (a chat — «Чат 21:40»; another project's —
 * «shop-api · T-004 «…»») over what Claude asks (`last_ask`, else the state); a click selects the task and shows its
 * terminal — another project's after the board went there; with the panel «Только вкладка» — in «Сессии» (T-108).
 */
export function WaitingMenu({ className = '' }: { className?: string }) {
  const sessions = useStore((s) => s.sessions);
  const away = useStore((s) => s.away);
  const tasks = useStore((s) => s.tasks);
  // a session that waits only for automatic merge queue or active release is no row here (T-365)
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const releaseMode = useStore((s) => s.repo?.config?.release?.mode);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => {
    const byId = tasksById(tasks);
    return waitingRows(sessions, (id) => byId.get(id)?.title, undefined, away, { tasks: byId, mergeWaits, releases, merging, releaseMode });
  }, [sessions, tasks, away, mergeWaits, releases, merging, releaseMode]);
  const n = rows.length;
  // the list empties while open (the last session got its answer) → it must not pop up again by itself
  useEffect(() => {
    if (!n) setOpen(false);
  }, [n]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  if (!n) return null;
  return (
    <div className={`menu-wrap${className ? ` ${className}` : ''}`} ref={wrap}>
      <button
        className="btn waiting-btn"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`Ждут тебя: ${n}`}
        title="Сессии, которые ждут тебя"
      >
        <span className="dot8 warn" />
        {/* one inline run (the button is a flex row); «тебя» drops out on a narrow header (app.css .waiting-you) */}
        <span>
          Ждут<span className="waiting-you"> тебя</span> · {n}
        </span>
      </button>
      {open && (
        <div className="menu waiting-menu" role="menu" aria-label="Ждут тебя">
          {rows.map((r) => (
            <button
              key={r.session}
              className="item"
              role="menuitem"
              title={`${r.ref} — ${r.ask}`}
              onClick={() => {
                setOpen(false);
                // a chat without a task has no card; another project's session: its project first, then its task
                void goToSession(r.session, true);
              }}
            >
              <span className="waiting-st">
                <IcState state={r.state} />
              </span>
              <span className="main">
                <span className="waiting-ref">{r.ref}</span>
                <span className="waiting-ask">{r.ask}</span>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export const basename = folderName;

/** The open project's root right now: what `projectOpened` compares the new one with. */
const rootNow = (): string | null => getState().repo?.root ?? null;

/**
 * Fallback for the folder dialog: a pasted path. Shown behind a small link; a folder without `.qed/`
 * gets the «Подключить папку к QED» button (retry with init). `onDone(before)` — the server took the path;
 * `before` — the project open when it was submitted.
 */
export function PastePath({ onDone, autoFocus = true }: { onDone?: (before: string | null) => void; autoFocus?: boolean }) {
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [needsInit, setNeedsInit] = useState<string | null>(null);
  const submit = async (init: boolean) => {
    const p = path.trim();
    if (!p || busy) return;
    setBusy(true);
    const before = rootNow();
    const r = await openRepo(p, init);
    setBusy(false);
    if (r === 'ok') {
      setPath('');
      setNeedsInit(null);
      onDone?.(before);
    } else setNeedsInit(r === 'needs-init' ? p : null);
  };
  return (
    <div className="paste">
      <div className="line">
        <input
          className="input"
          placeholder={'C:\\путь\\к\\папке'}
          value={path}
          autoFocus={autoFocus}
          disabled={busy}
          onChange={(e) => {
            setPath(e.target.value);
            setNeedsInit(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit(false);
          }}
          aria-label="Путь к папке"
        />
        <button className="btn lg" onClick={() => void submit(false)} disabled={!path.trim() || busy}>
          Открыть
        </button>
      </div>
      {needsInit && needsInit === path.trim() && (
        <div className="init">
          <span className="dim">в этой папке ещё нет .qed/</span>
          <button className="btn sm primary" disabled={busy} onClick={() => void submit(true)}>
            Подключить папку к QED
          </button>
        </div>
      )}
    </div>
  );
}

/** Header entry to unified usage statistics (T-401): 3 adaptive tiers via CSS; hidden on phone (lives in LimitsCard footer). */
export function StatsButton() {
  const statsOpen = useStore((s) => s.statsOpen);
  const summary = useStore((s) => s.statsSummary);
  const streak = summary?.streak_current ?? 0;
  const hasStreak = streak > 0;
  const title = hasStreak ? `Статистика · ${streak} дн.` : 'Статистика';
  const aria = hasStreak ? `Статистика, ${plural(streak, DAYS_FORMS)} подряд` : 'Статистика';
  return (
    <button
      type="button"
      className={`btn stats-btn${hasStreak ? '' : ' icon stats-empty'}${statsOpen ? ' stats-active' : ''}`}
      onClick={toggleStatsOpen}
      aria-pressed={statsOpen}
      aria-label={aria}
      title={title}
    >
      <IcStats size={16} />
      {hasStreak && (
        <span className="stats-btn-num">
          {streak}
          <span className="stats-btn-unit"> дн.</span>
        </span>
      )}
    </button>
  );
}

export function Header() {
  const repo = useStore((s) => s.repo);
  const recent = useStore((s) => s.recent);
  const view = useStore((s) => s.view);
  const graphVisible = useStore((s) => s.graphVisible);
  const search = useStore((s) => s.search);
  const sessions = useStore((s) => s.sessions);
  const away = useStore((s) => s.away);
  const tasks = useStore((s) => s.tasks);
  const mergeWaits = useStore((s) => s.mergeWaits);
  const releases = useStore((s) => s.releases);
  const merging = useStore((s) => s.merging);
  const order = useStore((s) => s.projectOrder);
  const prefs = useStore((s) => s.projects);
  const conn = useStore((s) => s.conn);
  const sound = useStore((s) => s.sound);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const statsOpen = useStore((s) => s.statsOpen);
  const phone = useMedia(PHONE_QUERY);
  /** room for the limits' whole block; narrower — their gauge, as on the phone (T-057) */
  const wideHeader = useMedia(LIMITS_BLOCK_QUERY) && !phone;
  /** the phone has no «Сессии»: a choice made on the PC shows the board there */
  const shown = view === 'sessions' && phone ? 'board' : view;
  const [menu, setMenu] = useState(false);
  const [paste, setPaste] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsInit, setNeedsInit] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const live = liveCount(sessions);
  const holds = useMemo(
    () => ({ tasks: tasksById(tasks), mergeWaits, releases, merging, releaseMode: repo?.config?.release?.mode }),
    [tasks, mergeWaits, releases, merging, repo?.config?.release?.mode],
  );
  /** the sessions that wait for the person, every project's: the number on the phone's «Сессии» */
  const waiting = waitingCount(sessions, away, holds);
  /** Claude waits for the person in another project: the dot on the project button (no number — «Ждут тебя» has it) */
  const elsewhere = waitsElsewhere(away);
  // «Закреплённые», «Открытые», «Недавние» (T-076): a project in one of them only
  const parts = useMemo(() => projectMenu(prefs, order, repo, sessions, away, recent, holds), [prefs, order, repo, sessions, away, recent, holds]);
  const name = repo ? projectName(prefs, repo.root) : 'проект';

  useEffect(() => {
    if (!menu) {
      setPaste(false);
      setNeedsInit(null);
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  /** a project of the menu is open now: the menu closes, «Сессии» may give way to the board (T-127) */
  const opened = (before: string | null) => {
    setMenu(false);
    projectOpened(before);
  };
  const open = async (path: string, init = false) => {
    if (busy) return;
    setBusy(true);
    const before = rootNow();
    const r = await openRepo(path, init);
    setBusy(false);
    if (r === 'ok') opened(before);
    else setNeedsInit(r === 'needs-init' ? path : null);
  };
  const pick = async () => {
    if (busy) return;
    setBusy(true);
    const before = rootNow();
    const ok = await pickRepo();
    setBusy(false);
    if (ok) opened(before);
  };

  const hasProjects = parts.pinned.length + parts.opened.length + parts.recent.length > 0;
  return (
    <header className="topbar">
      <Brand />
      <span className="sep" />
      <div className="menu-wrap" ref={wrap}>
        <button
          className="repo-btn"
          onClick={() => setMenu((m) => !m)}
          title={elsewhere ? `${repo?.root ?? ''}\nВ другом проекте тебя ждёт сессия` : (repo?.root ?? '')}
          aria-label={elsewhere ? `Проект ${name}; в другом проекте тебя ждёт сессия` : undefined}
          aria-expanded={menu}
        >
          <IcRepo />
          <span className="name">{name}</span>
          {repo?.branch && <span className="branch">{repo.branch}</span>}
          <IcChevronDown size={16} />
          {elsewhere && <span className="dot8 warn repo-dot" />}
        </button>
        {menu && (
          <div className="menu repo-menu" role="menu">
            {hasProjects && (
              <ProjectMenu
                parts={parts}
                busy={busy}
                onOpen={(p) => {
                  if (p.current) return setMenu(false);
                  void open(p.root);
                }}
              />
            )}
            {needsInit && (
              <div className="init">
                <span className="dim">в {basename(needsInit)} ещё нет .qed/</span>
                <button className="btn sm primary" disabled={busy} onClick={() => void open(needsInit, true)}>
                  Подключить папку к QED
                </button>
              </div>
            )}
            {hasProjects && <div className="sep" />}
            <div className="row">
              <button className="btn lg" disabled={busy} onClick={() => void pick()}>
                <IcFolderOpen /> {busy ? 'открываю…' : 'Открыть папку…'}
              </button>
              {!paste && (
                <button className="linklike dim" onClick={() => setPaste(true)}>
                  Вставить путь
                </button>
              )}
            </div>
            {paste && <PastePath onDone={opened} />}
          </div>
        )}
      </div>
      <div className="seg" role="tablist">
        <button className={!statsOpen && shown === 'board' ? 'on' : ''} onClick={() => setView('board')} role="tab" aria-selected={!statsOpen && shown === 'board'} title={phone ? undefined : 'Доска (Ctrl+Tab — к сессиям и обратно)'}>
          <IcBoard size={16} /> Доска
        </button>
        {graphVisible && (
          <button className={!statsOpen && shown === 'graph' ? 'on' : ''} onClick={() => setView('graph')} role="tab" aria-selected={!statsOpen && shown === 'graph'}>
            <IcGraph size={16} /> Граф
          </button>
        )}
        {/* «Сессии» (T-108): the list of sessions, the chat or terminal, the task — under the header. The phone (T-135,
            ui/design/phone-sessions.md): straight to the session shown last, the yellow number of the sessions that wait
            for the person — every project's — instead of «Ждут · N» */}
        {phone ? (
          <button
            className="seg-sessions"
            onClick={openLastSession}
            aria-label={waiting ? `Сессии; ждут тебя: ${waiting}` : 'Сессии'}
            title="Последняя сессия"
          >
            <IcTerminal size={16} /> Сессии
            {waiting > 0 && <span className="seg-badge">{waiting}</span>}
          </button>
        ) : (
          <button
            className={!statsOpen && shown === 'sessions' ? 'on' : ''}
            onClick={() => setView('sessions')}
            role="tab"
            aria-selected={!statsOpen && shown === 'sessions'}
            aria-label={`Сессии: ${plural(live, SESSIONS_FORMS)}`}
            title={`Сессии — ${live ? `живых: ${live}` : 'живых нет'} (Ctrl+Tab, Ctrl+Shift+F)`}
          >
            <IcTerminal size={16} /> Сессии
            {live > 0 && <span className="seg-count">{live}</span>}
          </button>
        )}
      </div>
      <label className="search">
        <IcSearch size={18} />
        <input
          placeholder="поиск: id, название, тег"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setSearch('');
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
        {search && (
          <button className="btn icon ghost sm" onClick={() => setSearch('')} title="Очистить">
            <IcClose size={16} />
          </button>
        )}
      </label>
      <WinterSpacer phone={phone} />
      {conn !== 'open' && (
        <span className="conn-off">
          <span className="dot8 warn" />
          {conn === 'connecting' ? 'подключение…' : 'нет связи, переподключение…'}
        </span>
      )}
      {/* «Обновить до X» (T-184, ui/design/update.md): the PC only — the phone gets the reload and the toast */}
      {!phone && <UpdateButton />}
      {/* the phone: its «Сессии» carries the number (T-135) — with both, the project's name had no room on 390 px */}
      {!phone && <WaitingMenu />}
      {/* the limits (T-108): the header is on screen everywhere now — the whole block on a wide window (Claude's, then
          the gauge of the connected models, one plate), a gauge on a narrow one and on the phone (ui/design/limits.md §«Телефон») */}
      {wideHeader ? (
        <div className="dock-group top-limits">
          <Limits />
          <HelperLimits />
        </div>
      ) : (
        <LimitsMini />
      )}
      {!phone && <StatsButton />}
      <button className={`btn icon ghost sound-btn${sound ? ' on' : ''}`} onClick={() => setSound(!sound)} title={sound ? 'Звук уведомлений: вкл' : 'Звук уведомлений: выкл'}>
        {sound ? <IcSoundOn /> : <IcSoundOff />}
      </button>
      <button
        className="btn icon ghost"
        onClick={() => setSettingsOpen(true)}
        title="Настройки"
        aria-label="Настройки"
        aria-haspopup="dialog"
        aria-expanded={settingsOpen}
      >
        <IcSettings />
      </button>
    </header>
  );
}
