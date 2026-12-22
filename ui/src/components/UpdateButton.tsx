import { useEffect, useRef, useState } from 'react';
import { ApiError, rest } from '../api';
import { requestBoardReload } from '../boardreload';
import { IcSpinner, IcUpdate } from '../icons2';
import { going, updateOutcome, updateView } from '../lib/update';
import { useCanSettings } from '../remote/RemoteSection';
import { addToast, setUpdate, useStore } from '../store';

/** The person has this long to say «yes» to closing the sessions: then the button is «Обновить до X» again. */
const CONFIRM_MS = 6_000;
/** the last update this browser told (its id) */
const SEEN_KEY = 'qed.update.seen';
/** the update this tab reloaded for (its id): a reload happens once */
const RELOADED_KEY = 'qed.update.reloaded';

function read(store: () => Storage, key: string): string | null {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
}

function write(store: () => Storage, key: string, value: string): void {
  try {
    store().setItem(key, value);
  } catch {
    /* a private window: told again next time, no harm */
  }
}

/**
 * «Обновить до X» (T-184, ui/design/update.md): blue words on a blue plate next to «Ждут тебя». The hint under it
 * (pointer or focus) says what is new and what the click does; the click updates at once, the button fills while the
 * update goes. Hidden without a newer release.
 */
export function UpdateButton() {
  const update = useStore((s) => s.update);
  const canSettings = useCanSettings();
  const [sending, setSending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [tip, setTip] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const view = sending ? going(1) : updateView(update);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  // a new state (another version, the end of an update): no consent hangs over it
  useEffect(() => setConfirm(false), [update?.available?.version, update?.run?.id]);

  if (view.kind === 'none') return null;
  if (view.kind === 'offer' && !canSettings) return null;

  if (view.kind === 'going') {
    return (
      <span className="update-wrap">
        <button className="btn update-btn going" aria-disabled="true" aria-live="polite" title="QED обновляется: сессии продолжают работать">
          <span className="fill" style={{ width: `${Math.round(view.share * 100)}%` }} />
          <span className="in">
            <IcSpinner size={16} className="spin" />
            {view.label}
          </span>
        </button>
      </span>
    );
  }

  const start = async (close: boolean) => {
    if (sending) return;
    setSending(true);
    setTip(false);
    try {
      setUpdate(await rest.update({ version: view.version, ...(close ? { close: true } : {}) }));
    } catch (e) {
      const err = e as ApiError;
      const lines = err instanceof ApiError ? err.lines : [];
      addToast('error', lines.length ? `${err.message}: ${lines.join('\n')}` : err.message);
    } finally {
      setSending(false);
      setConfirm(false);
    }
  };
  const click = () => {
    if (view.closes > 0 && !confirm) {
      setConfirm(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setConfirm(false), CONFIRM_MS);
      return;
    }
    void start(view.closes > 0);
  };

  const label = confirm ? `Закрыть сессии (${view.closes}) и обновить` : `Обновить до ${view.version}`;
  return (
    <span className="update-wrap" onMouseEnter={() => setTip(true)} onMouseLeave={() => setTip(false)}>
      <button
        className={`btn update-btn${confirm ? ' confirm' : ''}`}
        onClick={click}
        onFocus={() => setTip(true)}
        onBlur={() => setTip(false)}
        aria-describedby={tip ? 'update-tip' : undefined}
      >
        <IcUpdate size={16} />
        {label}
      </button>
      {tip && (
        <div className="update-tip" id="update-tip" role="tooltip">
          <div>
            <div className="update-tip-title">Вышла версия {view.version}</div>
            <div className="update-tip-sub">
              У тебя {view.from}
              {view.date ? ` · выпуск ${view.date}` : ''}
            </div>
          </div>
          {view.notes.length > 0 && (
            <ul className="update-notes">
              {view.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
          {view.blocked.length > 0 ? (
            view.blocked.map((b, i) => (
              <div key={i} className="update-tip-warn">
                {b}
              </div>
            ))
          ) : view.closes > 0 ? (
            <div className="update-tip-warn">Новая версия меняет терминалы: сессии ({view.closes}) закроются. Нажми дважды — обновлю за минуту.</div>
          ) : (
            <div className="update-tip-sub">Нажми — обновлю за минуту. Сессии продолжат работать.</div>
          )}
        </div>
      )}
    </span>
  );
}

/**
 * The end of an update on this board (T-184): its interface older than the server — a reload, once; then (or on a board
 * that is already new) the toast «QED обновлён до X» or why it did not, once per update in this browser.
 */
export function UpdateOutcome() {
  const update = useStore((s) => s.update);
  useEffect(() => {
    const o = updateOutcome(update, __QED_VERSION__, read(() => localStorage, SEEN_KEY), read(() => sessionStorage, RELOADED_KEY));
    if (!o) return;
    if (o.kind === 'reload') {
      requestBoardReload(() => write(() => sessionStorage, RELOADED_KEY, o.id));
      return;
    }
    write(() => localStorage, SEEN_KEY, o.id);
    addToast(o.level, o.message);
  }, [update]);
  return null;
}
