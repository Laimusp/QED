import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAT_DB_ROWS_MAX, CHAT_DB_QUERY_ROWS_MAX, type ChatDbOptions, type ChatDbCell, type ChatFileDbResponse } from '@shared/api';
import { IcChevronLeft, IcChevronRight, IcPlay, IcSpinner } from '../../../icons2';
import { copyText } from '../../../remote/browser';
import { useChatEnv } from '../env';
import { dbLine, dbMatches, dbPreview, dbRecord, groupNumber, pageWords } from './dbview';
import { jsonRows } from './textview';
import { StageTools, type StageProps } from './stage';
import { useDocZoom, useViewer } from './useZoom';
import '../../../styles/viewer-db.css';

type Page = { data: ChatFileDbResponse; ask: ChatDbOptions };
type Detail = { title: string; text: string; json: string };
const quote = (s: string) => '"' + s.replace(/"/g, '""') + '"';

function label(v: ChatDbCell) {
  if (v === null) return <i className="fv-db-null">NULL</i>;
  if (v === '') return <i>""</i>;
  const badge = typeof v === 'string' && dbPreview(v);
  return badge ? <span className="db-badge">{badge}</span> : v;
}

function formatted(text: string) {
  let display = text;
  if (/^\s*[[{]/.test(text)) {
    display =
      jsonRows(text, false, new Set())
        ?.map((row) => row.value)
        .join('\n') ?? text;
  }
  return display.split(/(https?:\/\/[^\s"<>]+)/i).map((part, i) =>
    i % 2 ? (
      <a href={part} target="_blank" rel="noopener noreferrer" key={i}>
        {part}
      </a>
    ) : (
      part
    ),
  );
}

export default function DbStage({ file, itemId, onFail }: StageProps) {
  const { actions } = useChatEnv();
  const { touch } = useViewer();
  const [page, setPage] = useState<Page>();
  const [last, setLast] = useState<Page>();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [sql, setSql] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [picker, setPicker] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [schema, setSchema] = useState(false);
  const [detail, setDetail] = useState<Detail>();
  const [menu, setMenu] = useState(false);
  const [message, setMessage] = useState('');
  const session = useRef<AbortController | null>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const { zoom } = useDocZoom(scroller, content, { disabled: !page, min: 0.5, max: 3 });

  const task = useCallback(async (work: (signal: AbortSignal) => Promise<void>, initial = false) => {
    session.current?.abort();
    const run = (session.current = new AbortController());
    setBusy(true);
    setMessage('');
    try {
      await work(run.signal);
    } catch (e) {
      if (!run.signal.aborted) {
        if (initial) fail.current((e as Error).message);
        else setMessage((e as Error).message);
      }
    } finally {
      if (session.current === run) setBusy(false);
    }
  }, []);
  const fetchPage = useCallback(
    async (ask: ChatDbOptions, signal: AbortSignal) => {
      const data = await actions.fileDb(file.path, { ...ask, signal }, itemId);
      signal.throwIfAborted();
      return data;
    },
    [actions, file.path, itemId],
  );
  const closePickers = useCallback(() => {
    setPicker(null);
    setDetail(undefined);
    setSchema(false);
    setMenu(false);
  }, []);
  const read = useCallback(
    (ask: ChatDbOptions, first = false) =>
      task(async (signal) => {
        closePickers();
        const data = await fetchPage({ ...ask, meta: true }, signal);
        const next = { data, ask: { ...ask, table: data.table ?? undefined } };
        if (!ask.sql) setLast(next);
        setPage(next);
        setFilter('');
        scroller.current?.scrollTo(0, 0);
      }, first),
    [task, fetchPage, closePickers],
  );
  useEffect(() => {
    void read({}, true);
    return () => session.current?.abort();
  }, [read]);

  if (!page)
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Открываю базу…
      </div>
    );
  const { data: d, ask } = page;
  const { table, columns } = d;
  const tables = last?.data.tables ?? d.tables;
  const visible = d.rows.map((row, i) => ({ row, i })).filter(({ row }) => !filter || dbMatches(row, filter));
  const shown = d.offset + d.rows.length;
  const hasNext = d.total === null ? d.rows.length === CHAT_DB_ROWS_MAX : shown < d.total;
  const close = () => {
    closePickers();
    setMessage('');
  };
  const run = () => {
    if (!sql.trim() || busy) return;
    setHistory((h) => [sql, ...h.filter((s) => s !== sql)].slice(0, 10));
    void read({ sql });
  };
  const copy = async (value: string) => setMessage((await copyText(value)) ? 'Скопировано' : 'Не удалось скопировать');
  const inspect = (row: number, column?: number) =>
    task(async (signal) => {
      close();
      const clipped = d.clipped?.some(([r, c]) => row === r && (column === undefined || c === column));
      const values = clipped
        ? (await fetchPage({ ...ask, mode: 'cell', row, column }, signal)).rows[0]
        : column === undefined
          ? d.rows[row]
          : [d.rows[row][column]];
      if (
        !values ||
        (clipped &&
          !values.every((v, k) => {
            const col = column ?? k,
              original = d.rows[row][col];
            return d.clipped?.some(([r, c]) => row === r && col === c) ? typeof v === 'string' && v.slice(0, 2000) + '…' === original : v === original;
          }))
      )
        throw new Error('Строка изменилась — открой таблицу заново');
      const text = column === undefined ? dbLine(values) : String(values[0] ?? 'NULL');
      const json = column !== undefined && dbPreview(text) ? text : JSON.stringify(column === undefined ? dbRecord(columns, values) : values[0], null, 2);
      setDetail({ title: (column === undefined ? 'Строка' : columns[column]) + ' · ' + (d.offset + row + 1), text, json });
    });
  const download = (json: boolean, all: boolean) =>
    task(async (signal) => {
      setMenu(false);
      const chunks: BlobPart[] = [json ? '[' : '\ufeff' + dbLine(columns, ',') + '\r\n'];
      let bytes = 0,
        count = 0,
        offset = 0;
      do {
        const part = all || d.clipped?.length ? await fetchPage({ ...ask, offset: all ? offset : d.offset, full: true }, signal) : d;
        const rows = all ? part.rows : visible.map(({ i }) => part.rows[i]);
        const block = rows
          .map((row) => {
            if (!row) throw new Error('Таблица изменилась — открой её заново');
            return json ? (count++ ? ',' : '') + JSON.stringify(dbRecord(columns, row)) : dbLine(row, ',') + '\r\n';
          })
          .join('');
        const chunk = new Blob([block]);
        if ((bytes += chunk.size) > 64 * 1024 * 1024) throw new Error('Выгрузка больше 64 МБ — сузь запрос');
        chunks.push(chunk);
        offset += part.rows.length;
        if (!all || !part.rows.length || part.rows.length < CHAT_DB_ROWS_MAX || (part.total !== null && offset >= part.total)) break;
      } while (!signal.aborted);
      if (json) chunks.push(']');
      const output = new File(chunks, (table || 'Запрос') + (json ? '.json' : '.csv'), { type: json ? 'application/json' : 'text/csv' });
      if (touch && navigator.canShare?.({ files: [output] })) {
        try {
          await navigator.share({ files: [output] });
          return;
        } catch (e) {
          if ((e as Error).name === 'AbortError') return;
        }
      }
      const link = document.createElement('a');
      link.download = output.name;
      link.href = URL.createObjectURL(output);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    });
  return (
    <div
      className="fv-fill fv-db"
      onKeyDown={(e) => {
        if (e.code === 'Escape' && (detail || menu || schema || picker !== null)) {
          e.preventDefault();
          close();
        }
        if (detail && (e.ctrlKey || e.metaKey) && e.code === 'KeyC' && !window.getSelection()?.toString()) {
          e.preventDefault();
          void copy(detail.text);
        }
      }}
    >
      <StageTools>
        <button
          className="btn ghost fv-save"
          aria-pressed={asking}
          onClick={() => {
            setAsking(!asking);
            if (!sql) setSql(table ? 'SELECT * FROM ' + quote(table) + ' LIMIT 100' : 'SELECT name FROM sqlite_schema');
          }}
        >
          <span className="fv-tool-word">Запрос</span>
        </button>
      </StageTools>
      <div className="fv-db-head">
        {!!tables.length && (
          <input
            className="fv-db-tables"
            aria-label="Таблица базы"
            role="combobox"
            aria-expanded={picker !== null}
            value={picker ?? table ?? last?.data.table ?? ''}
            placeholder="Найти таблицу"
            onFocus={() => setPicker('')}
            onChange={(e) => setPicker(e.target.value)}
            onBlur={() => setPicker(null)}
            onKeyDown={(e) => {
              if (e.code !== 'Enter') return;
              const t =
                tables.find((t) => t.name.toLowerCase() === picker?.toLowerCase()) ??
                tables.find((t) => t.name.toLowerCase().includes((picker ?? '').toLowerCase()));
              if (t) {
                e.preventDefault();
                setAsking(false);
                void read({ table: t.name });
                e.currentTarget.blur();
              }
            }}
          />
        )}
        {picker !== null && (
          <div className="db-list" role="listbox" onMouseDown={(e) => e.preventDefault()}>
            {tables
              .filter((t) => t.name.toLowerCase().includes(picker.toLowerCase()))
              .map((t) => (
                <button
                  key={t.name}
                  className="btn ghost"
                  role="option"
                  aria-selected={t.name === table}
                  onClick={() => {
                    (document.activeElement as HTMLElement)?.blur();
                    setAsking(false);
                    void read({ table: t.name });
                  }}
                >
                  {t.name}
                  {t.kind === 'view' ? ' · представление' : t.rows !== null ? ' · ' + groupNumber(t.rows) : ''}
                </button>
              ))}
          </div>
        )}
        {ask.sql && (
          <button
            className="btn ghost"
            onClick={() => {
              session.current?.abort();
              setBusy(false);
              close();
              setFilter('');
              setPage(last);
              setAsking(false);
            }}
          >
            Результат запроса ×
          </button>
        )}
        {busy && (
          <button
            className="btn ghost db-stop"
            onClick={() => {
              session.current?.abort();
              setBusy(false);
            }}
          >
            Остановить
          </button>
        )}
        {(table || ask.sql) && <span className="fv-note">{pageWords(d, CHAT_DB_QUERY_ROWS_MAX)}</span>}
        {table && (d.offset > 0 || hasNext) && (
          <div className="fv-db-pages">
            {[-1, 1].map((dir) => (
              <button
                key={dir}
                className="btn icon ghost"
                disabled={busy || (dir < 0 ? !d.offset : !hasNext)}
                aria-label={dir < 0 ? 'Предыдущие строки' : 'Следующие строки'}
                onClick={() => read({ ...ask, offset: d.offset + dir * CHAT_DB_ROWS_MAX })}
              >
                {dir < 0 ? <IcChevronLeft size={16} /> : <IcChevronRight size={16} />}
              </button>
            ))}
          </div>
        )}
      </div>
      {asking && (
        <div className="fv-db-ask">
          <div className="db-tools">
            {!!history.length && (
              <select value="" aria-label="История запросов" onChange={(e) => setSql(e.target.value)}>
                <option value="" disabled>
                  История
                </option>
                {history.map((s) => (
                  <option key={s} value={s}>
                    {s.slice(0, 80)}
                  </option>
                ))}
              </select>
            )}
            {columns.map((c, i) => (
              <button
                key={i}
                className="btn ghost sm"
                onClick={() => {
                  const el = editor.current!;
                  el.setRangeText(quote(c), el.selectionStart, el.selectionEnd, 'end');
                  setSql(el.value);
                  el.focus();
                }}
              >
                {c}
              </button>
            ))}
          </div>
          <textarea
            className="fv-db-sql"
            ref={editor}
            value={sql}
            rows={touch ? 2 : 3}
            spellCheck={false}
            onChange={(e) => setSql(e.target.value)}
            aria-label="Запрос SQL"
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.code === 'Enter') {
                e.preventDefault();
                run();
              }
            }}
          />
          <div className="fv-db-ask-row">
            <span className="fv-note">Только чтение</span>
            <span className="spacer" />
            <button className="btn primary sm" disabled={busy || !sql.trim()} onClick={run}>
              <IcPlay size={16} />
              Выполнить
            </button>
          </div>
        </div>
      )}
      {!!columns.length && (
        <div className="db-tools db-main-tools">
          <input placeholder="Фильтр страницы" aria-label="Фильтр страницы" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {filter && (
            <span>
              {visible.length} из {d.rows.length}
            </span>
          )}
          {table && filter && (
            <button className="btn ghost" onClick={() => read({ ...ask, offset: 0, search: filter })}>
              По всей таблице
            </button>
          )}
          {ask.search && (
            <button className="btn ghost" onClick={() => read({ ...ask, offset: 0, search: '' })}>
              {ask.search} ×
            </button>
          )}
          <button className="btn ghost" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
            Перенос
          </button>
          {d.schema && (
            <button
              className="btn ghost"
              onClick={() => {
                close();
                setSchema(!schema);
              }}
            >
              Схема
            </button>
          )}
          <button className="btn ghost" onClick={() => setMenu(!menu)}>
            Экспорт ▾
          </button>
        </div>
      )}
      {menu && (
        <div className="db-tools">
          {[false, true].map((json) => (
            <div key={String(json)}>
              <button className="btn ghost" onClick={() => download(json, false)}>
                {table ? 'Страница' : 'Результат'} · {json ? 'JSON' : 'CSV'}
              </button>
              {table && (
                <button className="btn ghost" onClick={() => download(json, true)}>
                  Вся таблица · {json ? 'JSON' : 'CSV'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {message && !detail && (
        <div className="fv-bar" role="status">
          {message}
        </div>
      )}
      <div ref={scroller} className="fv-scroll fv-db-scroll">
        <div ref={content} className="fv-db-zoom" style={{ fontSize: 13 * zoom }}>
          {columns.length ? (
            <table className={'fv-db-grid' + (wrap ? ' wrap' : '')}>
              <thead>
                <tr>
                  <th className="fv-db-n">#</th>
                  {columns.map((c, i) => (
                    <th key={i} aria-sort={ask.sort === i ? (ask.desc ? 'descending' : 'ascending') : undefined}>
                      <button disabled={!table} onClick={() => read({ ...ask, sort: i, desc: ask.sort === i && !ask.desc, offset: 0 })}>
                        {c} {ask.sort === i && (ask.desc ? '▼' : '▲')}
                        <small>{d.types?.[i]}</small>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map(({ row, i }) => (
                  <tr key={i}>
                    <td className="fv-db-n">
                      <button onClick={() => inspect(i)}>{d.offset + i + 1}</button>
                    </td>
                    {row.map((v, k) => (
                      <td key={k} className={typeof v === 'number' ? 'fv-db-num' : ''}>
                        <button
                          onClick={() => inspect(i, k)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            void inspect(i, k);
                          }}
                        >
                          {label(v)}
                        </button>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="fv-db-empty fv-note">{!tables.length && !ask.sql ? 'В базе нет таблиц' : 'Запрос не вернул столбцов'}</div>
          )}
        </div>
      </div>
      {(detail || schema) && (
        <aside className="db-panel" aria-label={schema ? 'Схема' : 'Значение'}>
          <div className="db-tools">
            <button className="btn ghost" aria-label="Закрыть панель" autoFocus onClick={close}>
              Закрыть
            </button>
            {detail && (
              <>
                <button className="btn ghost" onClick={() => copy(detail.text)}>
                  Копировать
                </button>
                <button className="btn ghost" onClick={() => copy(detail.json)}>
                  Копировать JSON
                </button>
              </>
            )}
          </div>
          {detail && (
            <>
              <strong>{detail.title}</strong> {message}
              <pre>{formatted(detail.text)}</pre>
            </>
          )}
          {schema && d.schema && (
            <>
              {[
                ['Столбцы', d.schema.columns],
                ['Внешние ключи', d.schema.keys],
                ['Индексы', d.schema.indexes],
                ['Определение', [d.schema.create]],
              ].map(([title, lines]) => (
                <div key={String(title)}>
                  <strong>{title}</strong>
                  <pre>{(lines as string[]).join('\n') || '—'}</pre>
                </div>
              ))}
            </>
          )}
        </aside>
      )}
    </div>
  );
}
