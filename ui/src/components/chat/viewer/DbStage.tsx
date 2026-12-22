/**
 * A SQLite base in the file viewer (T-309, ui/design/chat-files.md §«База данных»): the PC reads it (the phone gets
 * pages of rows, never the whole file) — its tables and views to choose, the rows of one by pages of CHAT_DB_ROWS_MAX,
 * and «Запрос»: the person's own SELECT (read only — the base is opened for reading, a change is refused).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAT_DB_ROWS_MAX, type ChatDbCell, type ChatFileDbResponse } from '@shared/api';
import { IcChevronLeft, IcChevronRight, IcPlay, IcSpinner } from '../../../icons2';
import { useChatEnv } from '../env';
import { groupNumber, pageWords } from './dbview';
import { StageTools, type StageProps } from './stage';
import { useDocZoom, useViewer } from './useZoom';

/** A cell as the grid writes it: NULL quiet, a number as it is, a long text cut (the whole one in the hint). */
function Cell({ v }: { v: ChatDbCell }) {
  if (v === null) return <td className="fv-db-null">NULL</td>;
  if (typeof v === 'number') return <td className="fv-db-num">{String(v)}</td>;
  const cut = v.length > 120;
  return <td title={cut ? v.slice(0, 2000) : undefined}>{cut ? `${v.slice(0, 120)}…` : v}</td>;
}

type Shown = { kind: 'loading' } | { kind: 'ok'; d: ChatFileDbResponse; initial: boolean };

export default function DbStage({ file, itemId, onFail }: StageProps) {
  const { actions } = useChatEnv();
  const { touch } = useViewer();
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  const [tables, setTables] = useState<ChatFileDbResponse['tables'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [sql, setSql] = useState('');
  /** why the last read failed (the rows before it stay shown) */
  const [err, setErr] = useState<string | null>(null);
  const seq = useRef(0);
  const fail = useRef(onFail);
  fail.current = onFail;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  /** one read at a time: the answer of an older one is dropped */
  const read = useCallback(
    async (ask: Parameters<typeof actions.fileDb>[1], first = false) => {
      const n = ++seq.current;
      setBusy(true);
      try {
        const d = await actions.fileDb(file.path, ask, itemId);
        if (n !== seq.current) return;
        // a query counts no tables (their rows null): the counts of the last page stay
        setTables((old) => d.tables.map((t) => (t.rows !== null || !old ? t : { ...t, rows: old.find((o) => o.name === t.name)?.rows ?? null })));
        setShown({ kind: 'ok', d, initial: first });
        scroller.current?.scrollTo(0, 0);
      } catch (e) {
        if (n !== seq.current) return;
        if (first) fail.current((e as Error).message);
        else setErr((e as Error).message);
      } finally {
        if (n === seq.current) setBusy(false);
      }
    },
    [actions, file.path, itemId],
  );

  useEffect(() => {
    void read({ offset: 0 }, true);
  }, [read]);

  const { zoom } = useDocZoom(scroller, content, { disabled: shown.kind !== 'ok', min: 0.5, max: 3 });

  const d = shown.kind === 'ok' ? shown.d : null;
  const table = d?.table ?? null;
  const goTable = (name: string) => {
    setErr(null);
    setAsking(false);
    void read({ table: name, offset: 0 });
  };
  const page = (dir: 1 | -1) => {
    if (!d || d.table === null) return;
    setErr(null);
    void read({ table: d.table, offset: Math.max(0, d.offset + dir * CHAT_DB_ROWS_MAX) });
  };
  const run = () => {
    if (!sql.trim() || busy) return;
    setErr(null);
    void read({ sql });
  };

  if (shown.kind === 'loading' || !tables)
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Открываю базу…
      </div>
    );

  // A database without tables and a SELECT returning no columns have the same wire format.
  const emptyDatabase = shown.initial && !tables.length;
  const hasPrev = !!d && d.table !== null && d.offset > 0;
  const hasNext = !!d && d.table !== null && (d.total === null ? d.rows.length === CHAT_DB_ROWS_MAX : d.offset + d.rows.length < d.total);
  return (
    <div className="fv-fill fv-db">
      <StageTools>
        <button
          type="button"
          className={`btn ghost fv-save${asking ? ' on' : ''}`}
          aria-pressed={asking}
          onClick={() => {
            setAsking(!asking);
            if (!sql) setSql(table ? `SELECT * FROM "${table.replace(/"/g, '""')}" LIMIT 100` : 'SELECT name FROM sqlite_schema');
          }}
          title="Свой запрос SELECT к базе (только чтение)"
        >
          <span className="fv-tool-word">Запрос</span>
        </button>
      </StageTools>
      {(!emptyDatabase || busy) && (
        <div className="fv-db-head">
          {tables.length > 0 && (
            <select className="fv-db-tables" value={asking || !table ? '' : table} onChange={(e) => e.target.value && goTable(e.target.value)} aria-label="Таблица базы">
              {(asking || !table) && <option value="">Таблица…</option>}
              {tables.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.kind === 'view' ? `${t.name} (представление)` : t.rows === null ? t.name : `${t.name} · ${groupNumber(t.rows)}`}
                </option>
              ))}
            </select>
          )}
          {busy && <IcSpinner size={16} className="spin" />}
          <span className="spacer" />
          {d && !emptyDatabase && <span className="fv-note">{pageWords(d, 2000)}</span>}
          {d && d.table !== null && (hasPrev || hasNext) && (
            <span className="fv-db-pages">
              <button type="button" className="btn icon ghost" onClick={() => page(-1)} disabled={!hasPrev || busy} aria-label="Предыдущие строки" title="Предыдущие строки">
                <IcChevronLeft size={16} />
              </button>
              <button type="button" className="btn icon ghost" onClick={() => page(1)} disabled={!hasNext || busy} aria-label="Следующие строки" title="Следующие строки">
                <IcChevronRight size={16} />
              </button>
            </span>
          )}
        </div>
      )}
      {asking && (
        <div className="fv-db-ask">
          <textarea
            className="fv-db-sql"
            value={sql}
            rows={touch ? 3 : 4}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setSql(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                run();
              }
            }}
            aria-label="Запрос SQL"
          />
          <div className="fv-db-ask-row">
            <span className="fv-note">Только чтение: SELECT, WITH, PRAGMA. {touch ? '' : 'Ctrl+Enter — выполнить.'}</span>
            <span className="spacer" />
            <button type="button" className="btn primary sm" onClick={run} disabled={!sql.trim() || busy}>
              <IcPlay size={16} />
              Выполнить
            </button>
          </div>
        </div>
      )}
      {err && (
        <div className="fv-bar err" role="alert">
          {err}
        </div>
      )}
      <div ref={scroller} className="fv-scroll fv-db-scroll">
        <div ref={content} className="fv-db-zoom" style={{ zoom }}>
          {d && d.columns.length > 0 ? (
            <table className="fv-db-grid">
              <thead>
                <tr>
                  <th className="fv-db-n">#</th>
                  {d.columns.map((c, i) => (
                    <th key={i}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.rows.map((r, i) => (
                  <tr key={i}>
                    <td className="fv-db-n">{d.offset + i + 1}</td>
                    {r.map((v, k) => (
                      <Cell key={k} v={v} />
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="fv-db-empty fv-note">{emptyDatabase ? 'В базе нет таблиц' : table === null ? 'Запрос не вернул столбцов' : 'В таблице нет столбцов'}</div>
          )}
        </div>
      </div>
    </div>
  );
}
