/**
 * A text in the file viewer (T-309, ui/design/chat-files.md §«Текст и код»): code with its syntax colours and line
 * numbers, a note (markdown) drawn as in the chat or as its text, a log, a config, any file that turns out to be a
 * text (a sent file of no known kind is read and shown if it is one). Zoomed as a document (the size of the letters).
 * Edited in place — «Изменить», then «Сохранить» (Ctrl+S): the whole text back to the file on the PC, its line ends,
 * BOM and the version it was read in kept (the server refuses a save over a file changed since — «Открыть заново»).
 * Unsaved edits outlive a close (drafts.ts). A large file is shown by its start, read only.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { chatFileEditable, chatFileExt } from '@shared/api';
import { IcCheck, IcEdit, IcRetry, IcSpinner } from '../../../icons2';
import { ChatMarkdown } from '../ChatMarkdown';
import { useChatEnv } from '../env';
import { fileSizeWords, fileFormat } from '../fileview';
import { highlight, type Run } from '../highlight';
import { keepDraft, peekDraft, takeDraft } from './drafts';
import { LoadHttpError, StageTools, TooBigError, decodeText, encodeText, loadBytes, type DecodedText, type StageProps } from './stage';
import { useDocZoom, useViewer } from './useZoom';

/** A text longer than this is shown by its start (TEXT_HEAD_BYTES) and not edited: a phone would choke on the page. */
export const TEXT_FULL_BYTES = 4 * 1024 * 1024;
export const TEXT_HEAD_BYTES = 1024 * 1024;
/** Past this the syntax colours stop (the rest plain): the scanner is linear, the DOM of the spans is not free. */
const HL_BYTES = 400 * 1024;
/** A piece the scanner takes at once (highlight.ts draws longer blocks plain): cut at a line end. */
const HL_PIECE = 24_000;

/** The language of the syntax colours by the extension (highlight.ts knows most by their own names). */
const LANG_OF: Readonly<Record<string, string>> = { mdx: 'md', jsonl: 'json', ndjson: 'json', geojson: 'json', pyi: 'py', mts: 'ts', cts: 'ts', psm1: 'ps1', psd1: 'ps1', bat: 'sh', cmd: 'sh', zsh: 'sh', fish: 'sh', gradle: 'kotlin', xsd: 'xml', xsl: 'xml', resx: 'xml', props: 'xml', targets: 'xml' };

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
  const { touch } = useViewer();
  const ext = chatFileExt(file.name);
  const markdown = fileFormat(file) === 'markdown';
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
    const head = () => loadBytes(url, ctl.signal, TEXT_HEAD_BYTES);
    (file.size > TEXT_FULL_BYTES
      ? head().catch((e: unknown) => (e instanceof LoadHttpError && e.status === 416 ? whole() : Promise.reject(e)))
      : whole().catch((e: unknown) => (e instanceof TooBigError ? head() : Promise.reject(e))))
      .then(({ data, etag, total }) => {
        const partial = data.byteLength < total;
        const dec = decodeText(data, { partial });
        if (!dec) return fail.current('это не текст — доска такой файл не показывает');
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
        if (!ctl.signal.aborted) fail.current(e.message);
      });
    return () => ctl.abort();
  }, [url, file.size, draftKey, reload, readOnly]);

  const ready = st.kind === 'ready' ? st : null;
  const editable = !readOnly && !!ready && !ready.partial && ready.dec.encoding === 'utf-8' && chatFileEditable(file.path);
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

  const { zoom } = useDocZoom(scroller, content, { disabled: !ready, min: 0.5, max: 4 });

  const save = useCallback(async () => {
    // nothing changed (Ctrl+S in a clean editor): no write — the file stays byte for byte
    if (!ready || edit === null || saving || !ready.etag || !dirty) return;
    const sent = edit;
    const bytes = encodeText(sent, ready.dec);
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
      setEdit(null);
      keepDraft(draftKey, null);
      setNote({ text: `Сохранено · ${fileSizeWords(r.size)}` });
    } else setNote({ text: `Сохранено · ${fileSizeWords(r.size)} — новые правки ещё не сохранены` });
  }, [actions, dirty, draftKey, edit, file.path, itemId, ready, saving]);

  // Ctrl+S saves (never the browser's «save the page»)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'ы' || e.code === 'KeyS')) {
        e.preventDefault();
        void save();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [save]);

  const startEdit = () => {
    if (!ready) return;
    setEdit(ready.dec.text.replace(/\r\n|\r/g, '\n'));
    setMode('text');
    setNote(null);
    setTimeout(() => area.current?.focus(), 0);
  };
  const cancelEdit = () => {
    if (dirty && !window.confirm('Отменить правки этого файла?')) return;
    setEdit(null);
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
  const dropStale = () => {
    if (!window.confirm('Выбросить несохранённые правки к прошлой версии файла?')) return;
    setStale(null);
    keepDraft(draftKey, null);
    setNote(null);
  };

  const lang = LANG_OF[ext] ?? ext;
  const text = ready?.dec.text ?? '';
  const runs = useMemo(() => (ready && mode === 'text' && edit === null ? highlightLong(text.replace(/\r\n/g, '\n'), lang) : []), [ready, mode, edit, text, lang]);
  const lines = useMemo(() => {
    if (!ready || wrap || mode !== 'text') return '';
    const n = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return Array.from({ length: Math.max(1, n) }, (_, i) => String(i + 1)).join('\n');
  }, [ready, wrap, mode, text]);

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
        {markdown && edit === null && (
          <button type="button" className="btn ghost fv-save" onClick={() => setMode(mode === 'view' ? 'text' : 'view')} title={mode === 'view' ? 'Показать текст заметки' : 'Показать заметку оформленной'}>
            <span className="fv-tool-word">{mode === 'view' ? 'Текст' : 'Вид'}</span>
          </button>
        )}
        {mode === 'text' && edit === null && !touch && (
          <button type="button" className="btn ghost fv-save" aria-pressed={wrap} onClick={() => setWrap(!wrap)} title={wrap ? 'Не переносить длинные строки' : 'Переносить длинные строки'}>
            {/* one word, its state — the pressed plate (aria-pressed), as «Запрос» of a base */}
            <span className="fv-tool-word">Перенос</span>
          </button>
        )}
        {editable && edit === null && (
          <button type="button" className="btn ghost fv-save" onClick={startEdit} title="Править текст и сохранить в файл" aria-label="Изменить">
            <IcEdit size={16} />
            <span className="fv-save-word">Изменить</span>
          </button>
        )}
        {edit !== null && (
          <>
            <button type="button" className="btn ghost fv-save" onClick={cancelEdit} title="Отменить правки — вернуть текст файла" aria-label="Отменить">
              {/* not ×: on a phone it stands beside the × of the window */}
              <IcRetry size={16} />
              <span className="fv-save-word">Отменить</span>
            </button>
            <button type="button" className={`btn fv-save${dirty ? ' primary' : ' ghost'}`} onClick={() => void save()} disabled={!dirty || saving} aria-busy={saving || undefined} title="Сохранить в файл (Ctrl+S)" aria-label="Сохранить">
              {saving ? <IcSpinner size={16} className="spin" /> : <IcCheck size={16} />}
              <span className="fv-save-word">Сохранить</span>
            </button>
          </>
        )}
      </StageTools>
      {(note || ready.partial || (!readOnly && ready.dec.encoding !== 'utf-8' && chatFileEditable(file.path))) && (
        <div className={`fv-bar${note?.error ? ' err' : ''}`} role={note?.error ? 'alert' : 'status'}>
          {note ? <span>{note.text}</span> : ready.partial ? <span>Показано начало: {fileSizeWords(TEXT_HEAD_BYTES)} из {fileSizeWords(file.size)} — весь файл в программе или «Скачать»</span> : <span>Кодировка {ready.dec.encoding !== 'utf-8' ? ENCODING_LABEL[ready.dec.encoding] : 'UTF-8'}: здесь только чтение, правь в программе</span>}
          {stale !== null && (
            <>
              {editable && (
                <button type="button" className="btn sm" onClick={showStale}>
                  Показать правки
                </button>
              )}
              <button type="button" className="btn sm" onClick={dropStale}>
                Выбросить
              </button>
            </>
          )}
          {note?.changed && (
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (dirty && !window.confirm('Перечитать файл с диска? Твои правки пропадут.')) return;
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
      <div ref={scroller} className={`fv-scroll fv-text-scroll${edit !== null ? ' editing' : ''}`}>
        {/* reading: the layout zoomed as a whole (CSS zoom); editing: the letters (a field keeps the stage's height) */}
        <div ref={content} className="fv-text-zoom" style={edit !== null ? { fontSize: `${zoom}em` } : { zoom }}>
          {edit !== null ? (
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
                // Tab writes a tab (code), Shift+Tab leaves the field
                if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
                  e.preventDefault();
                  const t = e.currentTarget;
                  const a = t.selectionStart;
                  const b = t.selectionEnd;
                  setEdit(t.value.slice(0, a) + '\t' + t.value.slice(b));
                  requestAnimationFrame(() => t.setSelectionRange(a + 1, a + 1));
                }
              }}
              aria-label={`Текст файла ${file.name}`}
            />
          ) : mode === 'view' ? (
            <div className="fv-md">
              <ChatMarkdown text={text} />
            </div>
          ) : (
            <div className={`fv-code${wrap ? ' wrap' : ''}`}>
              {lines && (
                <pre className="fv-gutter" aria-hidden="true">
                  {lines}
                </pre>
              )}
              <pre className="fv-src">
                {runs.map((r, i) =>
                  r.t ? (
                    <span key={i} className={`sx-${r.t}`}>
                      {r.s}
                    </span>
                  ) : (
                    r.s
                  ),
                )}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
