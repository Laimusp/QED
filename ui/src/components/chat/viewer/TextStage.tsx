/**
 * A text in the file viewer (T-309, ui/design/chat-files.md §«Текст и код»): code with its syntax colours and line
 * numbers, a note (markdown) drawn as in the chat or as its text, a log, a config, any file that turns out to be a
 * text (a sent file of no known kind is read and shown if it is one). Zoomed as a document (the size of the letters).
 * Edited in place — «Изменить», then «Сохранить» (Ctrl+S): the whole text back to the file on the PC, its line ends,
 * BOM and the version it was read in kept (the server refuses a save over a file changed since — «Открыть заново»).
 * Unsaved edits outlive a close (drafts.ts). A large file is shown by its start, read only.
 */
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chatFileEditable, chatFileExt } from '@shared/api';
import { IcSearch, IcCopy, IcCheck, IcEdit, IcRetry, IcSpinner } from '../../../icons2';
import { ChatMarkdown } from '../ChatMarkdown';
import { useChatEnv } from '../env';
import { fileSizeWords, fileFormat } from '../fileview';
import { highlight, type Run } from '../highlight';
import { keepDraft, peekDraft, takeDraft } from './drafts';
import { LoadHttpError, StageTools, TooBigError, decodeText, encodeText, loadBytes, type DecodedText, type StageProps } from './stage';
import { useDocZoom, useViewer, ViewerContext } from './useZoom';
import { copyText } from '../../../remote/browser';
import { editKey, jsonRows, lineRuns, noteOutline, textHits, toggleNote, type TextRow } from './textview';
import ImageStage from './ImageStage';
import '../../../styles/viewer-text.css';

const PAGE = 3000;
function marked(value: string, needle: string, at?: number) {
  const re = new RegExp(needle.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&'), 'gi');
  const parts = [];
  let last = 0;
  for (const match of value.matchAll(re)) {
    const current = at === match.index;
    if (parts.length > 200 && !current) continue;
    parts.push(
      value.slice(last, match.index),
      <mark key={match.index} className={current ? 'active' : ''}>
        {match[0]}
      </mark>,
    );
    last = match.index + needle.length;
  }
  return [...parts, value.slice(last)];
}

/** A text longer than this is shown by its start (TEXT_HEAD_BYTES) and not edited: a phone would choke on the page. */
export const TEXT_FULL_BYTES = 4 * 1024 * 1024;
export const TEXT_HEAD_BYTES = 1024 * 1024;
/** Past this the syntax colours stop (the rest plain): the scanner is linear, the DOM of the spans is not free. */
const HL_BYTES = 400 * 1024;
/** A piece the scanner takes at once (highlight.ts draws longer blocks plain): cut at a line end. */
const HL_PIECE = 24_000;

/** The language of the syntax colours by the extension (highlight.ts knows most by their own names). */
const LANG_OF: Readonly<Record<string, string>> = {
  mdx: 'md',
  jsonl: 'json',
  ndjson: 'json',
  geojson: 'json',
  pyi: 'py',
  mts: 'ts',
  cts: 'ts',
  psm1: 'ps1',
  psd1: 'ps1',
  bat: 'sh',
  cmd: 'sh',
  zsh: 'sh',
  fish: 'sh',
  gradle: 'kotlin',
  xsd: 'xml',
  xsl: 'xml',
  resx: 'xml',
  props: 'xml',
  targets: 'xml',
};

/** Prose wraps its lines; code keeps them whole (scrolls sideways) with their numbers. */
const PROSE = new Set(['txt', 'text', 'md', 'markdown', 'mdx', 'rst', 'adoc', 'org', 'log', 'out', 'err', 'srt', 'vtt', 'tex', '']);

const ENCODING_LABEL: Record<Exclude<DecodedText['encoding'], 'utf-8'>, string> = {
  'windows-1251': 'Windows-1251',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
};

type State = { kind: 'loading' } | { kind: 'ready'; dec: DecodedText; etag: string | null; partial: boolean };

/** The runs of a long text: pieces cut at line ends, each through the scanner; past HL_BYTES — plain. */
export function highlightLong(text: string, lang: string): Run[] {
  const out: Run[] = [];
  let i = 0;
  while (i < text.length) {
    if (i >= HL_BYTES) {
      out.push({ s: text.slice(i) });
      break;
    }
    let end = Math.min(text.length, i + HL_PIECE);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > i) end = nl + 1;
    }
    out.push(...highlight(text.slice(i, end), lang));
    i = end;
  }
  return out;
}

export default function TextStage({ file, url, itemId, readOnly = false, onFail }: StageProps) {
  const { actions } = useChatEnv();
  const viewer = useViewer();
  const { touch } = viewer;
  const ext = chatFileExt(file.name);
  const markdown = fileFormat(file) === 'markdown';
  const log = ['log', 'out', 'err'].includes(ext);
  const json = ['json', 'jsonl', 'ndjson', 'geojson'].includes(ext);
  const [tail, setTail] = useState(false);
  const [levels, setLevels] = useState<string[]>([]);
  const [pretty, setPretty] = useState(false);
  const [folded, setFolded] = useState(new Set<string>());
  const [find, setFind] = useState<'search' | 'line'>();
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState(0);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<[number, number]>();
  const [caret, setCaret] = useState(1);
  const [confirm, setConfirm] = useState<'discard' | 'reload' | 'stale'>();
  const [toc, setToc] = useState(false);
  const [picture, setPicture] = useState('');
  const [copied, setCopied] = useState('');
  const [progress, setProgress] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const restore = useRef<{ ratio: number; line?: number } | null>(null);
  const encoding = useRef<DecodedText['encoding']>('utf-8');
  const draftKey = `text:${file.path}`;
  const [st, setSt] = useState<State>({ kind: 'loading' });
  const [mode, setMode] = useState<'view' | 'text'>(markdown ? 'view' : 'text');
  const [wrap, setWrap] = useState(PROSE.has(ext) || touch);
  /** the text being edited; null — not editing */
  const [edit, setEdit] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean; changed?: boolean } | null>(null);
  /** edits kept over an older version of the file (a save refused, the file changed): shown on the person's word */
  const [stale, setStale] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const fail = useRef(onFail);
  fail.current = onFail;

  useEffect(() => {
    const ctl = new AbortController();
    setSt({ kind: 'loading' });
    // the size the chat gave may be old: a file that grew past TEXT_FULL_BYTES is read by its start after all;
    // a previously large file truncated to 0 bytes returns 416 on Range → fall back to a whole read
    const whole = () => loadBytes(url, ctl.signal, undefined, TEXT_FULL_BYTES);
    const head = () => loadBytes(url, ctl.signal, TEXT_HEAD_BYTES, undefined, tail);
    (file.size > TEXT_FULL_BYTES
      ? head().catch((e: unknown) => (e instanceof LoadHttpError && e.status === 416 ? whole() : Promise.reject(e)))
      : whole().catch((e: unknown) => (e instanceof TooBigError ? head() : Promise.reject(e)))
    )
      .then(({ data, etag, total }) => {
        const partial = data.byteLength < total;
        if (ctl.signal.aborted) return;
        let bytes: Uint8Array = new Uint8Array(data);
        if (tail && partial) {
          if (encoding.current === 'utf-16le' || encoding.current === 'utf-16be') {
            const little = encoding.current === 'utf-16le';
            let start = (total - bytes.length) % 2;
            for (let i = start; i + 1 < bytes.length; i += 2) {
              if (bytes[i] === (little ? 10 : 0) && bytes[i + 1] === (little ? 0 : 10)) {
                start = i + 2;
                break;
              }
            }
            const aligned = new Uint8Array(bytes.length - start + 2);
            aligned.set(little ? [255, 254] : [254, 255]);
            aligned.set(bytes.subarray(start), 2);
            bytes = aligned;
          } else {
            const nl = bytes.indexOf(10);
            if (nl >= 0 && nl < bytes.length - 1) bytes = bytes.subarray(nl + 1);
            else if (encoding.current === 'utf-8') while ((bytes[0] & 192) === 128) bytes = bytes.subarray(1);
          }
        }
        const dec = decodeText(bytes, { partial });
        if (!dec) throw new Error('это не текст — доска такой файл не показывает');
        if (!tail) encoding.current = dec.encoding;
        setSt({ kind: 'ready', dec, etag, partial });
        if (partial || readOnly) return;
        const kept = takeDraft<string>(draftKey, etag);
        if (kept !== null) {
          setEdit(kept);
          setMode('text');
          setNote({ text: 'Восстановил несохранённые правки' });
        } else if (peekDraft<string>(draftKey)) {
          setStale(peekDraft<string>(draftKey)!.data);
          setNote({ text: 'Файл изменился после твоих правок — твоя версия отложена' });
        }
      })
      .catch((e: Error) => {
        if (ctl.signal.aborted) return;
        if (tail) {
          setTail(false);
          setNote({ text: 'Не удалось прочитать конец — показано начало', error: true });
        } else fail.current(e.message);
      });
    return () => ctl.abort();
  }, [url, file.size, draftKey, reload, readOnly, tail]);

  const ready = st.kind === 'ready' ? st : null;
  const editable = !readOnly && !!ready && !ready.partial && ready.dec.encoding === 'utf-8' && chatFileEditable(file.path);
  const editing = edit !== null && mode === 'text';
  const dirty = edit !== null && !!ready && edit !== ready.dec.text.replace(/\r\n|\r/g, '\n');
  // edits outlive a close of the viewer (Back on a phone closes it without asking); a close with nothing unsaved leaves
  // the kept draft alone — it is dropped by a save, «Отменить» or its taking (a clean unmount before the load, as
  // React's development double mount, would drop a draft not yet taken)
  const live = useRef({ dirty, edit, etag: ready?.etag ?? null });
  live.current = { dirty, edit, etag: ready?.etag ?? null };
  useEffect(
    () => () => {
      const l = live.current;
      if (l.dirty && l.edit !== null) keepDraft(draftKey, { etag: l.etag, data: l.edit });
    },
    [draftKey],
  );

  const { zoom } = useDocZoom(scroller, content, { disabled: !ready || !!picture, min: 0.5, max: 4 });

  const save = useCallback(async () => {
    // nothing changed (Ctrl+S in a clean editor): no write — the file stays byte for byte
    if (!ready || edit === null || saving || !ready.etag || !dirty) return;
    const sent = edit;
    const bytes = encodeText(sent, ready.dec);
    setConfirm(undefined);
    setSaving(true);
    setNote(null);
    const r = await actions.saveFile(file.path, bytes, ready.etag, itemId);
    setSaving(false);
    if (!r.ok) {
      setNote({ text: `Не сохранилось: ${r.error}`, error: true, changed: r.code === 'changed' });
      return;
    }
    // the file is now the bytes sent; letters typed while they went stay in the editor, unsaved
    const dec = decodeText(bytes) ?? { ...ready.dec, text: sent };
    setSt({ kind: 'ready', partial: false, etag: r.etag, dec });
    if (live.current.edit === sent) {
      remember();
      setConfirm(undefined);
      setEdit(null);
      keepDraft(draftKey, null);
      setNote({ text: `Сохранено · ${fileSizeWords(r.size)}` });
    } else setNote({ text: `Сохранено · ${fileSizeWords(r.size)} — новые правки ещё не сохранены` });
  }, [actions, dirty, draftKey, edit, file.path, itemId, ready, saving]);

  const remember = () => {
    const box = area.current ?? scroller.current;
    if (!box) return;
    let line: number | undefined;
    if (markdown && box.scrollTop > 0) {
      const top = box.getBoundingClientRect().top;
      if (area.current) line = Math.floor(box.scrollTop / parseFloat(getComputedStyle(box).lineHeight));
      else {
        const first = Array.from(box.querySelectorAll<HTMLElement>('[data-source]')).find((el) => el.getBoundingClientRect().top >= top - 4);
        if (first && first.getBoundingClientRect().top - top < 60) line = Number(first.dataset.source);
      }
      if (line !== undefined) setPage(Math.floor(line / PAGE));
    }
    restore.current = { line, ratio: box.scrollTop / Math.max(1, box.scrollHeight - box.clientHeight) };
  };
  useLayoutEffect(() => {
    const box = area.current ?? scroller.current;
    if (box && restore.current !== null) {
      const { line, ratio } = restore.current;
      const target = line === undefined ? null : box.querySelector('[data-source="' + line + '"]');
      if (target) target.scrollIntoView({ block: 'start' });
      else if (line !== undefined && area.current) box.scrollTop = line * parseFloat(getComputedStyle(box).lineHeight);
      else box.scrollTop = ratio * (box.scrollHeight - box.clientHeight);
      restore.current = null;
    }
  }, [mode, editing]);
  const startEdit = () => {
    if (!ready) return;
    remember();
    setEdit(edit ?? ready.dec.text.replace(/\r\n|\r/g, '\n'));
    setMode('text');
    setToc(false);
    setFind(undefined);
    setNote(null);
    setTimeout(() => area.current?.focus({ preventScroll: true }), 0);
  };
  const cancelEdit = () => {
    if (saving) return;
    if (dirty) {
      setConfirm('discard');
      return;
    }
    remember();
    setEdit(null);
    setNote(null);
  };
  const discard = () => {
    if (confirm === 'stale') setStale(null);
    else setEdit(null);
    if (confirm === 'reload') setReload((n) => n + 1);
    setConfirm(undefined);
    keepDraft(draftKey, null);
    setNote(null);
  };
  // the kept edits over the old version: into the editor (a save puts them over the file as it is now), or away
  const showStale = () => {
    if (stale === null) return;
    setEdit(stale);
    setStale(null);
    setMode('text');
    setNote({ text: 'Твоя версия поверх прошлой: «Сохранить» заменит файл на диске целиком' });
  };
  const lang = log ? 'log' : (LANG_OF[ext] ?? ext);
  const source = edit ?? ready?.dec.text ?? '';
  const text = useMemo(() => source.replace(/\r\n?/g, '\n'), [source]);
  const outline = useMemo(() => noteOutline(markdown && mode === 'view' ? text : ''), [markdown, mode, text]);
  const formatted = useMemo(
    () => (pretty && !editing ? jsonRows(text, ext === 'jsonl' || ext === 'ndjson', folded) : null),
    [pretty, editing, text, ext, folded],
  );
  const rows = useMemo<TextRow[]>(() => {
    if (mode === 'view' || (editing && !find)) return [];
    if (formatted) return formatted;
    const all = text.split('\n').map((value, i) => ({ value, line: i + 1 }));
    return levels.length && !editing ? all.filter((r) => levels.some((level) => r.value.toUpperCase().includes(level))) : all;
  }, [text, levels, formatted, mode, editing, find]);
  const needle = find === 'search' ? query : '';
  const hits = useMemo(() => textHits(rows, needle), [rows, needle]);
  const index = hits.length ? current % hits.length : 0;
  const hit = hits[index];
  const offset = Math.min(page, Math.max(0, Math.floor((rows.length - 1) / PAGE))) * PAGE;
  const slice = useMemo(() => rows.slice(offset, offset + PAGE), [rows, offset]);
  const runs = useMemo(() => (editing ? [] : lineRuns(highlightLong(slice.map((r) => r.value).join('\n'), lang))), [slice, lang, editing]);
  const locate = useCallback((i: number, at = 0, len = 0) => {
    if (area.current) {
      const t = area.current;
      let pos = 0;
      for (let n = 0; n < i; n++) pos = t.value.indexOf('\n', pos) + 1;
      t.setSelectionRange(pos + at, pos + at + len);
      t.scrollTop = Math.max(0, i - 3) * parseFloat(getComputedStyle(t).lineHeight);
      setCaret(i + 1);
      return;
    }
    setPage(Math.floor(i / PAGE));
    requestAnimationFrame(() => {
      const el = content.current?.querySelector('[data-index="' + i + '"]');
      (el?.querySelector('mark.active') ?? el)?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
  }, []);
  useLayoutEffect(() => {
    if (hit) locate(hit.row, hit.at, needle.length);
  }, [hit, needle, locate]);
  const move = (delta: number) => {
    if (find === 'line') {
      const i = rows.findIndex((r) => r.line === Number(query.replace(/^:/, '')));
      if (i >= 0) {
        locate(i);
        setSelected([i, i]);
        setFind(undefined);
        area.current?.focus();
      }
    } else if (hits.length) {
      setCurrent((index + delta + hits.length) % hits.length);
      if (hits.length === 1) locate(hit.row, hit.at, needle.length);
    }
  };
  // Removing the search field can leave focus on body, outside the modal's key handlers.
  useLayoutEffect(() => {
    if (ready && document.activeElement === document.body) (area.current ?? scroller.current)?.focus({ preventScroll: true });
  });
  const openFind = (kind: 'search' | 'line') => {
    if (mode === 'view') {
      remember();
      setMode('text');
      setToc(false);
    }
    if (kind === 'line') {
      setPretty(false);
      setLevels([]);
    }
    if (kind !== find) {
      setQuery('');
      setCurrent(0);
    }
    setFind(kind);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.select();
    });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || !ready) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.code === 'KeyS') {
          e.preventDefault();
          void save();
        }
        if (e.code === 'KeyF' || e.code === 'KeyG') {
          e.preventDefault();
          openFind(e.code === 'KeyF' ? 'search' : 'line');
        }
      } else if (e.code === 'Escape') {
        if (picture) setPicture('');
        else if (toc) setToc(false);
        else if (find) {
          setFind(undefined);
          area.current?.focus();
        } else if (confirm) setConfirm(undefined);
        else if (editing && !saving) cancelEdit();
        else return;
        e.preventDefault();
      }
    };
    const dialog = content.current?.closest('dialog') ?? document;
    dialog.addEventListener('keydown', onKey as EventListener);
    return () => dialog.removeEventListener('keydown', onKey as EventListener);
  });
  const copy = async (value: string) => {
    setCopied((await copyText(value)) ? 'Скопировано' : 'Не скопировалось');
    setTimeout(() => setCopied(''), 1600);
  };
  const jump = (fragment: string) => {
    setToc(false);
    if (!fragment || fragment === 'top') {
      scroller.current?.scrollTo(0, 0);
      return;
    }
    let id = fragment;
    try {
      id = decodeURIComponent(id);
    } catch {
      /* literal % */
    }
    Array.from(content.current?.querySelectorAll('[data-source]') ?? [])
      .find((el) => el.id === id.toLowerCase())
      ?.scrollIntoView({ block: 'start' });
  };
  const toEnd = () => {
    setPage(Math.max(0, Math.floor((rows.length - 1) / PAGE)));
    requestAnimationFrame(() => scroller.current?.scrollTo(0, scroller.current.scrollHeight));
  };
  useLayoutEffect(() => {
    if (tail && ready) toEnd();
  }, [tail, ready]);
  if (!ready)
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Открываю…
      </div>
    );

  return (
    <div className="fv-fill fv-text-stage">
      <StageTools>
        {markdown && (
          <button
            type="button"
            className="btn ghost fv-save"
            onClick={() => {
              remember();
              setToc(false);
              setFind(undefined);
              setMode(mode === 'view' ? 'text' : 'view');
            }}
            title={mode === 'view' ? 'Показать текст заметки' : 'Показать заметку оформленной'}
          >
            <span className="fv-tool-word">{mode === 'view' ? 'Текст' : 'Вид'}</span>
          </button>
        )}
        {mode === 'text' && !touch && (
          <button
            type="button"
            className="btn ghost fv-save"
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
            title={wrap ? 'Не переносить длинные строки' : 'Переносить длинные строки'}
          >
            {/* one word, its state — the pressed plate (aria-pressed), as «Запрос» of a base */}
            <span className="fv-tool-word">Перенос</span>
          </button>
        )}
        {editable && edit === null && stale === null && (
          <button type="button" className="btn ghost fv-save" onClick={startEdit} title="Править текст и сохранить в файл" aria-label="Изменить">
            <IcEdit size={16} />
            <span className="fv-save-word">Изменить</span>
          </button>
        )}
        {edit !== null && (
          <>
            <button
              type="button"
              className="btn ghost fv-save"
              onClick={cancelEdit}
              disabled={saving}
              title="Отменить правки — вернуть текст файла"
              aria-label="Отменить"
            >
              {/* not ×: on a phone it stands beside the × of the window */}
              <IcRetry size={16} />
              <span className="fv-save-word">Отменить</span>
            </button>
            <button
              type="button"
              className={`btn fv-save${dirty ? ' primary' : ' ghost'}`}
              onClick={() => void save()}
              disabled={!dirty || saving}
              aria-busy={saving || undefined}
              title="Сохранить в файл (Ctrl+S)"
              aria-label="Сохранить"
            >
              {saving ? <IcSpinner size={16} className="spin" /> : <IcCheck size={16} />}
              <span className="fv-save-word">Сохранить</span>
            </button>
          </>
        )}
      </StageTools>
      <div className="text-tools text-main-tools">
        <button className="btn ghost" aria-label={ready.partial ? 'Копировать фрагмент' : 'Копировать всё'} onClick={() => copy(source)}>
          {touch ? copied ? <IcCheck size={16} /> : <IcCopy size={16} /> : copied || (ready.partial ? 'Копировать фрагмент' : 'Копировать всё')}
        </button>
        <button className="btn ghost" aria-label="Поиск" onClick={() => openFind('search')}>
          {touch ? <IcSearch size={16} /> : 'Поиск'}
        </button>
        {mode === 'text' && (
          <button className="btn ghost" onClick={() => openFind('line')}>
            К строке
          </button>
        )}
        {touch && mode === 'text' && (
          <button className="btn ghost" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
            Перенос
          </button>
        )}
        {log && !editing && (
          <>
            <button className="btn ghost" onClick={toEnd}>
              ↓ В конец
            </button>
            {ready.partial && (
              <button
                className="btn ghost"
                onClick={() => {
                  setTail(!tail);
                  setPage(0);
                }}
              >
                {tail ? 'Показать начало' : 'Показать хвост'}
              </button>
            )}
            {['ERROR', 'WARN'].map((level) => (
              <button
                key={level}
                className="btn ghost"
                aria-pressed={levels.includes(level)}
                onClick={() => {
                  setLevels(levels.includes(level) ? levels.filter((l) => l !== level) : [...levels, level]);
                  setPage(0);
                  setSelected(undefined);
                }}
              >
                {level}
              </button>
            ))}
          </>
        )}
        {json && !editing && (
          <button
            className="btn ghost"
            aria-pressed={pretty}
            onClick={() => {
              setPretty(!pretty);
              setPage(0);
              setSelected(undefined);
            }}
          >
            {pretty ? 'Исходник' : 'Форматировать'}
          </button>
        )}
        {pretty && !formatted && !editing && <span>Не удалось разобрать JSON</span>}
        {mode === 'view' && (
          <>
            {!!outline.items.length && (
              <button className="btn ghost" onClick={() => setToc(!toc)}>
                Содержание
              </button>
            )}
            <button className="btn ghost" onClick={() => jump('')}>
              ↑ Наверх
            </button>
          </>
        )}
        {touch && copied && <span role="status">{copied}</span>}
        {editing && (
          <span>
            Стр. {caret}
            {dirty ? ' · Не сохранено' : ''}
          </span>
        )}
      </div>
      {find && (
        <div className="text-tools">
          <input
            ref={field}
            aria-label={find === 'line' ? 'Номер строки' : 'Поиск в тексте'}
            placeholder={find === 'line' ? 'Номер строки' : 'Найти'}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setCurrent(0);
            }}
            onKeyDown={(e) => {
              if (e.code === 'Enter') {
                e.preventDefault();
                move(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {find === 'search' && (
            <>
              <span>
                {hits.length ? index + 1 : 0} из {hits.length}
              </span>
              <button className="btn ghost" aria-label="Предыдущее совпадение" onClick={() => move(-1)}>
                ↑
              </button>
            </>
          )}
          <button className="btn ghost" aria-label="Перейти" onClick={() => move(1)}>
            {find === 'line' ? 'Перейти' : '↓'}
          </button>
          <button className="btn ghost" aria-label="Закрыть поиск" onClick={() => setFind(undefined)}>
            ×
          </button>
        </div>
      )}
      {toc && (
        <nav className="text-outline">
          {outline.items.map((h) => (
            <div key={h.id}>
              <button className="btn ghost" style={{ paddingLeft: h.level * 12 }} onClick={() => jump(h.id)}>
                {h.title}
              </button>
              <button className="btn ghost" title="Копировать ссылку" onClick={() => copy('#' + h.id)}>
                #
              </button>
            </div>
          ))}
        </nav>
      )}
      {confirm && (
        <div className="fv-bar" role="alert">
          Выбросить несохранённые правки?
          <button className="btn ghost" onClick={() => setConfirm(undefined)}>
            Оставить
          </button>
          <button className="btn ghost" onClick={discard}>
            Выбросить
          </button>
        </div>
      )}
      {mode === 'view' && (
        <div
          className="note-progress"
          role="progressbar"
          aria-label="Прогресс чтения"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(Math.min(1, Math.max(0, progress)) * 100)}
        >
          <span style={{ width: `${Math.min(1, Math.max(0, progress)) * 100}%` }} />
        </div>
      )}
      {picture && (
        <div className="note-overlay">
          <ViewerContext.Provider value={{ ...viewer, close: () => setPicture(''), swipe: () => {} }}>
            <ImageStage file={{ ...file, kind: 'image' }} url={picture} readOnly onFail={() => setPicture('')} />
          </ViewerContext.Provider>
          <button className="btn" onClick={() => setPicture('')}>
            Закрыть картинку
          </button>
        </div>
      )}
      {(note || ready.partial || (!readOnly && ready.dec.encoding !== 'utf-8' && chatFileEditable(file.path))) && (
        <div className={`fv-bar${note?.error ? ' err' : ''}`} role={note?.error ? 'alert' : 'status'}>
          {note ? (
            <span>{note.text}</span>
          ) : ready.partial ? (
            <span>
              Показано {tail ? 'окончание' : 'начало'}: {fileSizeWords(TEXT_HEAD_BYTES)} из {fileSizeWords(file.size)} — весь файл в программе или «Скачать»
            </span>
          ) : (
            <span>Кодировка {ready.dec.encoding !== 'utf-8' ? ENCODING_LABEL[ready.dec.encoding] : 'UTF-8'}: здесь только чтение, правь в программе</span>
          )}
          {stale !== null && (
            <>
              {editable && (
                <button type="button" className="btn sm" onClick={showStale}>
                  Показать правки
                </button>
              )}
              <button type="button" className="btn sm" onClick={() => setConfirm('stale')}>
                Выбросить
              </button>
            </>
          )}
          {note?.changed && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (dirty) {
                  setConfirm('reload');
                  return;
                }
                setEdit(null);
                keepDraft(draftKey, null);
                setNote(null);
                setReload((n) => n + 1);
              }}
            >
              <IcRetry size={16} />
              Открыть заново
            </button>
          )}
        </div>
      )}
      {!editing && rows.length > PAGE && (
        <div className="text-tools">
          <button className="btn ghost" disabled={!offset} onClick={() => locate(offset - PAGE)}>
            ←
          </button>
          {offset + 1}–{offset + slice.length} из {rows.length}
          <button className="btn ghost" disabled={offset + PAGE >= rows.length} onClick={() => locate(offset + PAGE)}>
            →
          </button>
        </div>
      )}
      <div
        ref={scroller}
        tabIndex={-1}
        onScroll={(e) => {
          if (mode === 'view') {
            const el = e.currentTarget;
            setProgress(el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight));
          }
        }}
        className={`fv-scroll fv-text-scroll${editing ? ' editing' : ''}`}
      >
        {/* reading: the layout zoomed as a whole (CSS zoom); editing: the letters (a field keeps the stage's height) */}
        <div ref={content} className="fv-text-zoom" style={editing ? { fontSize: `${zoom}em` } : { zoom }}>
          {editing ? (
            <textarea
              ref={area}
              className="fv-text-area"
              wrap={wrap ? 'soft' : 'off'}
              value={edit}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onChange={(e) => setEdit(e.target.value)}
              onKeyDown={(e) => {
                if ((e.code === 'Tab' || e.code === 'Enter') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  const t = e.currentTarget;
                  const change = editKey(t.value, t.selectionStart, t.selectionEnd, e.code, e.shiftKey);
                  setEdit(change.text);
                  requestAnimationFrame(() => t.setSelectionRange(change.start, change.end));
                }
              }}
              onSelect={(e) => setCaret(e.currentTarget.value.slice(0, e.currentTarget.selectionStart).split('\n').length)}
              aria-label={`Текст файла ${file.name}`}
            />
          ) : mode === 'view' ? (
            <div className="fv-md">
              <ChatMarkdown
                text={text}
                note={{
                  ...outline,
                  jump,
                  picture: setPicture,
                  toggle:
                    editable && stale === null
                      ? (line) => {
                          setEdit(toggleNote(text, line));
                          setNote(null);
                        }
                      : undefined,
                }}
              />
            </div>
          ) : (
            <div className={`fv-code${wrap ? ' wrap' : ''}`}>
              {slice.map((r, j) => {
                const i = offset + j;
                const chosen = selected && i >= Math.min(...selected) && i <= Math.max(...selected);
                return (
                  <div key={i} data-index={i} data-source={r.line - 1} className={'text-row' + (chosen ? ' chosen' : '')}>
                    <button
                      className="fv-gutter"
                      onClick={(e) => {
                        const a = e.shiftKey && selected ? selected[0] : i;
                        setSelected([a, i]);
                        void copy(
                          rows
                            .slice(Math.min(a, i), Math.max(a, i) + 1)
                            .map((x) => x.value)
                            .join('\n'),
                        );
                      }}
                    >
                      {r.line}
                    </button>
                    {r.path !== undefined && (
                      <>
                        <button className="json-path" title={'Копировать путь ' + (r.path || '$')} onClick={() => copy(r.path || '$')}>
                          #
                        </button>
                        {r.branch && (
                          <button
                            className="json-path"
                            aria-label="Свернуть или раскрыть"
                            onClick={() => {
                              const next = new Set(folded);
                              if (next.has(r.path!)) next.delete(r.path!);
                              else next.add(r.path!);
                              setFolded(next);
                            }}
                          >
                            {folded.has(r.path) ? '▸' : '▾'}
                          </button>
                        )}
                      </>
                    )}
                    <pre className="fv-src">
                      {needle
                        ? marked(r.value, needle, hit?.row === i ? hit.at : undefined)
                        : runs[j]?.map((run, k) =>
                            run.t ? (
                              <span className={'sx-' + run.t} key={k}>
                                {run.s}
                              </span>
                            ) : (
                              run.s
                            ),
                          )}
                    </pre>
                  </div>
                );
              })}
              {!rows.length && <div className="fv-bar">Нет подходящих строк</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
