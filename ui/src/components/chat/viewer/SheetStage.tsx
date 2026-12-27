/**
 * A workbook or a csv on the stage of the file viewer (T-309, ui/design/chat-files.md): a sheet as Excel draws it — the
 * letters of the columns and the numbers of the rows stuck to the edges, the frozen rows and columns, merged cells,
 * the widths and heights of the file, bold and fills; a cell is chosen by a click, a tap or the arrows; the formula bar
 * above shows its address and its formula or value; the sheets are tabs at the bottom. Only the rows and columns on the
 * screen are drawn (sheetlayout.ts), and of their cells only those with something in them (the grid is a line per row
 * and per column): a sheet of a hundred thousand rows opens on a phone.
 * An xlsx, a csv and a tsv are edited (`chatFileEditable`): a double click, Enter, F2 or typing (a double tap on a
 * phone) opens the editor; «Сохранить» (Ctrl+S) writes the file — an xlsx by surgery (xlsxpatch.ts: its styles, charts
 * and macros stay), a csv record by record (sheetcsv.ts) — with the `ETag` it was read with: a file changed on the disk
 * since is not overwritten. Unsaved edits live on when the viewer closes (drafts.ts) and come back with the same file.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { CHAT_FILE_SAVE_BYTES, chatFileEditable, chatFileExt } from '@shared/api';
import { IcCheck, IcClose, IcRetry, IcSpinner } from '../../../icons2';
import { useChatEnv } from '../env';
import { TABLE_VIEW_BYTES, fileSizeWords } from '../fileview';
import { hasDraft, keepDraft, takeDraft } from './drafts';
import { encodeCsv, parseCsv, writeCsv } from './sheetcsv';
import { parseInput } from './sheetfmt';
import { Axis, plural, scrollToShow, visibleSpan, type Span } from './sheetlayout';
import { arrayRange, csvBook, scanBookSheet, workbookBook, type Book, type Sheet } from './sheetread';
import { MAX_COLS, MAX_ROWS, cellKey, cellName, colName, inRange, keyCell, parseCell, type Range } from './sheetref';
import { BookView, baseText, editsProblem, inputProblem, type Shown } from './sheetview';
import { StageTools, decodeText, loadBytes, type DecodedText, type StageProps } from './stage';
import { useDocZoom, useViewer } from './useZoom';
import '../../../styles/viewer-sheet.css';

/** The head of the columns, px at 100 %. */
const HEAD = 24;
/** The longest text a cell draws (a cell may hold 32 767 letters: the rest is not on the screen anyway). */
const DRAW_CHARS = 2000;
/** The card of the sheet (`--bg-chat`): the fills of the file are mixed into it, so a fill hides the grid as in Excel. */
const CARD = '#1f1d1b';

type EditMap = Map<string, Map<number, string>>;

interface Loaded {
  book: Book;
  /** the file's bytes as read (an xlsx is patched over them) */
  bytes: ArrayBuffer;
  etag: string | null;
  /** a csv's text and how it was written */
  text: DecodedText | null;
}

/** One cell's edit, as undo and redo replay it: its text before and after (undefined — no edit). */
interface Change {
  sheet: string;
  key: number;
  before?: string;
  after?: string;
}

interface Editing {
  sheet: number;
  r: number;
  c: number;
  text: string;
  /** in the cell itself (a mouse) or in the formula bar (a finger, or a click on the bar) */
  where: 'cell' | 'bar';
  /** `enter` — typing started it: the arrows leave the cell, as in Excel; `edit` — F2 or a double click: they move the caret */
  mode: 'enter' | 'edit';
}

interface Notice {
  text: string;
  error?: boolean;
  /** the file changed on the disk: «Открыть заново» */
  changed?: boolean;
  /** about the edit of one cell (a formula refused): gone when that edit is taken or cancelled */
  cell?: boolean;
}

/** Unsaved edits as drafts.ts keeps them. */
interface DraftData {
  sheets: [string, [number, string][]][];
}

const toDraft = (e: EditMap): DraftData => ({ sheets: [...e].map(([s, m]) => [s, [...m]]) });
const fromDraft = (d: DraftData): EditMap => new Map(d.sheets.map(([s, cells]) => [s, new Map(cells)]));
const countEdits = (e: EditMap): number => [...e.values()].reduce((n, m) => n + m.size, 0);

function withEdit(prev: EditMap, sheet: string, key: number, raw: string | undefined): EditMap {
  const next = new Map(prev);
  const m = new Map(next.get(sheet) ?? []);
  if (raw === undefined) m.delete(key);
  else m.set(key, raw);
  if (m.size) next.set(sheet, m);
  else next.delete(sheet);
  return next;
}

const rgbOf = (hex: string): [number, number, number] => {
  const n = parseInt(hex.replace('#', '').slice(-6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/**
 * A fill of the file over the dark card: a third of its colour mixed into the card, solid (the words stay light and
 * read; the grid does not show through, as in Excel). White — the card itself (a sheet painted white to hide its grid).
 */
function fillColour(hex: string, card = CARD): string {
  const f = rgbOf(hex);
  const b = rgbOf(card);
  if (f.every((v) => v >= 0xf0)) return card;
  const mix = f.map((v, i) => Math.round(b[i] + (v - b[i]) * 0.32));
  return `rgb(${mix[0]}, ${mix[1]}, ${mix[2]})`;
}

/** The book of a file's bytes: a csv/tsv as text records, a workbook by SheetJS (its first sheet's own parts read too). */
async function readBook(data: ArrayBuffer, ext: string): Promise<{ book: Book; text: DecodedText | null }> {
  if (ext === 'csv' || ext === 'tsv') {
    const text = decodeText(data);
    if (!text) throw new Error('в файле не текст — это не csv');
    return { book: csvBook(parseCsv(text.text, ext === 'tsv' ? '\t' : undefined)), text };
  }
  const book = await workbookBook(data, ext);
  await scanBookSheet(book, book.first);
  return { book, text: null };
}

export default function SheetStage({ file, url, itemId, readOnly = false, onFail }: StageProps) {
  const { actions } = useChatEnv();
  const { touch } = useViewer();
  const ext = chatFileExt(file.name);
  const draftKey = `sheet:${file.path}`;
  const fail = useRef(onFail);
  fail.current = onFail;

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reload, setReload] = useState(0);
  const [si, setSi] = useState(0);
  const [edits, setEditsState] = useState<EditMap>(() => new Map());
  const [sel, setSel] = useState({ r: 0, c: 0 });
  const [editor, setEditorState] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const [scanTick, setScanTick] = useState(0);
  const [win, setWin] = useState({ r0: 0, r1: 0, c0: 0, c1: 0 });
  /** the scroller's room, px: the grid fills it with rows and columns, as Excel's window */
  const [room, setRoom] = useState({ w: 0, h: 0 });
  const [card, setCard] = useState(CARD);

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const sinkRef = useRef<HTMLTextAreaElement>(null);
  const cellEditorRef = useRef<HTMLTextAreaElement>(null);
  const barRef = useRef<HTMLTextAreaElement>(null);
  const editsRef = useRef(edits);
  const editorRef = useRef(editor);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const undoStack = useRef<Change[][]>([]);
  const redoStack = useRef<Change[][]>([]);
  const selBySheet = useRef(new Map<number, { r: number; c: number }>());
  const savingRef = useRef(false);
  const lastTap = useRef<{ r: number; c: number; t: number } | null>(null);
  /** when Esc last closed an editor: the dialog's `cancel` of that same press is refused */
  const escAt = useRef(0);

  const setEdits = useCallback((next: EditMap) => {
    editsRef.current = next;
    setEditsState(next);
  }, []);
  const setEditor = useCallback((next: Editing | null) => {
    editorRef.current = next;
    setEditorState(next);
  }, []);

  // ---- reading the file --------------------------------------------------------------------------------------
  useEffect(() => {
    const ctl = new AbortController();
    let alive = true;
    setLoaded(null);
    (async () => {
      const { data, etag } = await loadBytes(url, ctl.signal, undefined, TABLE_VIEW_BYTES);
      const { book, text } = await readBook(data, ext);
      if (!alive) return;
      let restored: EditMap = new Map();
      let note: Notice | null = null;
      if (!readOnly && hasDraft(draftKey)) {
        const d = takeDraft<DraftData>(draftKey, etag);
        if (d) {
          restored = fromDraft(d);
          note = { text: 'Восстановил несохранённые правки' };
        } else note = { text: 'Файл изменился на диске — прежние несохранённые правки к нему не подходят и сброшены' };
      }
      undoStack.current = [];
      redoStack.current = [];
      selBySheet.current.clear();
      setEdits(restored);
      setEditor(null);
      setSi(book.first);
      setSel({ r: 0, c: 0 });
      setNotice(note);
      setLoaded({ book, bytes: data, etag, text });
    })().catch((e: unknown) => {
      if (alive && !ctl.signal.aborted) fail.current(e instanceof Error && e.message ? e.message : 'таблица не прочиталась');
    });
    return () => {
      alive = false;
      ctl.abort();
    };
  }, [url, ext, reload, draftKey, readOnly, setEdits, setEditor]);

  // unsaved edits outlive the viewer (Back on a phone closes it without asking): kept on any close — with the text of
  // an editor still open — and given back when the same file opens again
  useEffect(
    () => () => {
      if (readOnly) return;
      const l = loadedRef.current;
      if (!l) return;
      let e = editsRef.current;
      const ed = editorRef.current;
      const sh = ed && l.book.sheets[ed.sheet];
      if (ed && sh) {
        const base = baseText(l.book, ed.sheet, ed.r, ed.c);
        e = withEdit(e, sh.name, cellKey(ed.r, ed.c), ed.text === base ? undefined : ed.text);
      }
      if (countEdits(e) > 0) keepDraft(draftKey, { etag: l.etag, data: toDraft(e) });
    },
    [draftKey],
  );

  // the colour of the card, for the fills mixed into it
  useEffect(() => {
    const v = rootRef.current ? getComputedStyle(rootRef.current).getPropertyValue('--bg-chat').trim() : '';
    if (/^#[0-9a-f]{6}$/i.test(v)) setCard(v);
  }, [loaded]);

  const book = loaded?.book ?? null;
  const sheet: Sheet | null = book?.sheets[si] ?? null;
  // scanTick: a sheet's looks were read into its cells — a new view lays them out
  const view = useMemo(() => (book ? new BookView(book, edits) : null), [book, edits, scanTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // a sheet shown first: its bold, panes and protection read (xlsx)
  useEffect(() => {
    if (!book) return;
    let alive = true;
    void scanBookSheet(book, si).then((changed) => {
      if (alive && changed) setScanTick((t) => t + 1);
    });
    return () => {
      alive = false;
    };
  }, [book, si]);

  // ---- what may be edited ------------------------------------------------------------------------------------
  // a file over what the server takes in a save (413) is not edited: the edits would never reach the disk
  const tooBig = (loaded ? loaded.bytes.byteLength : file.size) > CHAT_FILE_SAVE_BYTES;
  const readOnlyBook: string | null = !book
    ? null
    : readOnly
      ? 'предпросмотр до отправки — правка доступна после отправки'
      : !chatFileEditable(file.name)
      ? `книгу .${ext} здесь не правят — правь её в Excel`
      : tooBig
        ? `файл больше ${fileSizeWords(CHAT_FILE_SAVE_BYTES)} — правь его в Excel`
        : book.kind === 'book'
          ? 'части книги не разобрались для правки — правь её в Excel'
          : null;
  const whyReadOnly = (r: number, c: number): string | null => {
    if (readOnlyBook) return readOnlyBook;
    if (!sheet) return 'лист не открылся';
    if (sheet.chart) return 'на этом листе диаграмма';
    if (sheet.protected) return 'лист защищён — правят его в Excel';
    if (arrayRange(sheet.get(r, c))) return `ячейка ${cellName(r, c)} — часть формулы массива, правят её в Excel`;
    if (savingRef.current) return 'идёт сохранение — подожди секунду';
    return null;
  };

  // ---- the geometry ------------------------------------------------------------------------------------------
  const editExtent = useMemo(() => {
    let r = 0;
    let c = 0;
    if (sheet)
      for (const k of edits.get(sheet.name)?.keys() ?? []) {
        const p = keyCell(k);
        r = Math.max(r, p.r + 1);
        c = Math.max(c, p.c + 1);
      }
    return { r, c };
  }, [edits, sheet]);
  const { zoom: z } = useDocZoom(scrollRef, canvasRef, { disabled: !loaded });

  // the size of the used cells, px at 100 %
  const used = useMemo(() => {
    if (!sheet) return { w: 0, h: 0 };
    let w = 0;
    let h = 0;
    for (let c = 0; c < sheet.cols; c++) w += sheet.colPx[c] ?? sheet.defaultColPx;
    for (let r = 0; r < sheet.rows; r++) h += sheet.rowPx[r] ?? sheet.defaultRowPx;
    return { w, h };
  }, [sheet, scanTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // the grid goes past the used cells and fills the window, as Excel's: room to add a row or a column
  const fillCols = sheet ? Math.ceil(Math.max(0, room.w / z - 60 - used.w) / sheet.defaultColPx) : 0;
  const fillRows = sheet ? Math.ceil(Math.max(0, room.h / z - HEAD - used.h) / sheet.defaultRowPx) : 0;
  const rowsN = sheet ? Math.min(MAX_ROWS, Math.max(50, sheet.rows + fillRows + 1, Math.ceil((Math.max(sheet.rows, editExtent.r, sel.r + 1) + 20) / 32) * 32)) : 0;
  const colsN = sheet ? Math.min(MAX_COLS, Math.max(12, sheet.cols + Math.max(3, fillCols + 1), editExtent.c + 1, sel.c + 2)) : 0;
  const rowsAx = useMemo(() => new Axis(rowsN, (r) => sheet?.rowPx[r] ?? sheet?.defaultRowPx ?? 22), [rowsN, sheet, scanTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const colsAx = useMemo(() => new Axis(colsN, (c) => sheet?.colPx[c] ?? sheet?.defaultColPx ?? 64), [colsN, sheet, scanTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const side = Math.max(36, String(rowsN).length * 8 + 18);
  const fr = Math.min(sheet?.frozen.rows ?? 0, rowsN);
  const fc = Math.min(sheet?.frozen.cols ?? 0, colsN);


  const geo = useRef({ rowsAx, colsAx, fr, fc, z, side });
  geo.current = { rowsAx, colsAx, fr, fc, z, side };
  const measure = useCallback(() => {
    const sc = scrollRef.current;
    const g = geo.current;
    if (!sc) return;
    const rs = visibleSpan(g.rowsAx, g.fr, sc.scrollTop, sc.clientHeight, HEAD, g.z, 6);
    const cs = visibleSpan(g.colsAx, g.fc, sc.scrollLeft, sc.clientWidth, g.side, g.z, 2);
    setWin((w) => (w.r0 === rs.from && w.r1 === rs.to && w.c0 === cs.from && w.c1 === cs.to ? w : { r0: rs.from, r1: rs.to, c0: cs.from, c1: cs.to }));
    setRoom((v) => (v.w === sc.clientWidth && v.h === sc.clientHeight ? v : { w: sc.clientWidth, h: sc.clientHeight }));
  }, []);
  useLayoutEffect(measure, [measure, rowsAx, colsAx, fr, fc, z, side, loaded, si]);
  useEffect(() => {
    const sc = scrollRef.current;
    if (!sc) return;
    sc.addEventListener('scroll', measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(sc);
    return () => {
      sc.removeEventListener('scroll', measure);
      ro.disconnect();
    };
  }, [measure, loaded]);

  /** the merge a cell is part of */
  const mergeAt = useCallback((r: number, c: number): Range | undefined => sheet?.merges.find((m) => inRange(m, r, c)), [sheet]);

  /** keeps the chosen cell in view past the heads and the frozen rows */
  const showCell = useCallback(
    (r: number, c: number) => {
      const sc = scrollRef.current;
      if (!sc) return;
      const g = geo.current;
      const m = mergeAt(r, c);
      const top = scrollToShow(g.rowsAx, g.fr, r, sc.scrollTop, sc.clientHeight, HEAD, g.z, m ? m.e.r - m.s.r + 1 : 1);
      const left = scrollToShow(g.colsAx, g.fc, c, sc.scrollLeft, sc.clientWidth, g.side, g.z, m ? m.e.c - m.s.c + 1 : 1);
      if (top !== sc.scrollTop) sc.scrollTop = top;
      if (left !== sc.scrollLeft) sc.scrollLeft = left;
    },
    [mergeAt],
  );
  useLayoutEffect(() => {
    if (loaded) showCell(sel.r, sel.c);
  }, [sel, showCell, loaded, si]);

  const focusSink = useCallback(() => {
    if (!touch) sinkRef.current?.focus({ preventScroll: true });
  }, [touch]);
  useEffect(() => {
    if (loaded) focusSink();
  }, [loaded, focusSink]);

  // ---- edits -------------------------------------------------------------------------------------------------
  /** Writes texts into cells of the shown sheet (an edit equal to the file's text is no edit); one step of undo. */
  const applyTexts = (cells: { r: number; c: number; raw: string }[]): boolean => {
    if (!book || !sheet) return false;
    let next = editsRef.current;
    const group: Change[] = [];
    for (const { r, c, raw } of cells) {
      const key = cellKey(r, c);
      const before = next.get(sheet.name)?.get(key);
      const text = book.kind === 'csv' ? raw : raw.replace(/\r\n?/g, '\n');
      const after = text === baseText(book, si, r, c) ? undefined : text;
      if (before === after) continue;
      group.push({ sheet: sheet.name, key, before, after });
      next = withEdit(next, sheet.name, key, after);
    }
    if (!group.length) return false;
    undoStack.current.push(group);
    if (undoStack.current.length > 200) undoStack.current.shift();
    redoStack.current = [];
    setEdits(next);
    if (countEdits(next) === 0) keepDraft(draftKey, null);
    setNotice((n) => (n && !n.error && !n.changed ? null : n));
    return true;
  };

  const replay = (from: MutableRefObject<Change[][]>, to: MutableRefObject<Change[][]>, back: boolean) => {
    if (!book || savingRef.current) return;
    const group = from.current.pop();
    if (!group) return;
    let next = editsRef.current;
    for (const ch of back ? [...group].reverse() : group) next = withEdit(next, ch.sheet, ch.key, back ? ch.before : ch.after);
    to.current.push(group);
    setEdits(next);
    if (countEdits(next) === 0) keepDraft(draftKey, null);
    const at = book.sheets.findIndex((s) => s.name === group[0].sheet);
    if (at >= 0 && at !== si) {
      selBySheet.current.set(si, sel);
      setSi(at);
    }
    setSel(keyCell(group[0].key));
  };

  /** Opens the editor on a cell: `text` — what typing started with (null — the cell's own text). */
  const startEdit = (r: number, c: number, text: string | null, where: Editing['where'], mode: Editing['mode']) => {
    if (!view) return;
    const why = whyReadOnly(r, c);
    if (why) {
      setNotice({ text: `Только просмотр: ${why}` });
      return;
    }
    setEditor({ sheet: si, r, c, text: text ?? view.text(si, r, c), where, mode });
  };

  /**
   * Takes the editor's text into its cell, then moves by `move`; false — refused (a formula Excel would drop: the
   * editor stays open, the reason shown). `refocus` — the keys go back to the grid (not from a blur: the focus is going
   * where the person put it).
   */
  const commit = (move?: { dr: number; dc: number }, refocus = true): boolean => {
    const ed = editorRef.current;
    if (!ed || !book) return true;
    const problem = inputProblem(book, ed.sheet, ed.r, ed.c, ed.text);
    if (problem) {
      setNotice({ text: problem, error: true, cell: true });
      return false;
    }
    setEditor(null);
    setNotice((n) => (n?.cell ? null : n));
    if (ed.sheet === si) applyTexts([{ r: ed.r, c: ed.c, raw: ed.text }]);
    if (move) setSel(stepFrom(ed.r, ed.c, move.dr, move.dc));
    if (refocus) focusSink();
    return true;
  };

  const cancelEdit = () => {
    escAt.current = Date.now();
    setEditor(null);
    setNotice((n) => (n?.cell ? null : n));
    focusSink();
  };

  // Esc in the editor cancels the edit, not the viewer: the dialog's `cancel` of that press is refused
  useEffect(() => {
    const d = rootRef.current?.closest('dialog');
    if (!d) return;
    const onCancel = (e: Event) => {
      if (!editorRef.current && Date.now() - escAt.current > 300) return;
      e.preventDefault();
      if (editorRef.current) {
        escAt.current = Date.now();
        setEditor(null);
      }
    };
    d.addEventListener('cancel', onCancel);
    return () => d.removeEventListener('cancel', onCancel);
  }, [loaded, setEditor]);

  // the editor gets the focus, its caret at the end
  useLayoutEffect(() => {
    if (!editor) return;
    const el = editor.where === 'cell' ? cellEditorRef.current : barRef.current;
    if (!el || document.activeElement === el) return;
    el.focus({ preventScroll: true });
    const n = el.value.length;
    el.setSelectionRange(n, n);
  }, [editor]);

  // ---- moving ------------------------------------------------------------------------------------------------
  /** The next shown cell from (r, c) by (dr, dc): hidden rows and columns passed, a merge taken as one cell. */
  const stepFrom = (r: number, c: number, dr: number, dc: number): { r: number; c: number } => {
    const m = mergeAt(r, c);
    let nr = m && dr > 0 ? m.e.r + dr : m && dr < 0 ? m.s.r + dr : r + dr;
    let nc = m && dc > 0 ? m.e.c + dc : m && dc < 0 ? m.s.c + dc : c + dc;
    const hiddenRow = (i: number) => i >= 0 && i < rowsAx.count && rowsAx.size(i) === 0;
    const hiddenCol = (i: number) => i >= 0 && i < colsAx.count && colsAx.size(i) === 0;
    for (let k = 0; dr !== 0 && k < 10_000 && hiddenRow(nr); k++) nr += dr;
    for (let k = 0; dc !== 0 && k < 10_000 && hiddenCol(nc); k++) nc += dc;
    nr = Math.max(0, Math.min(MAX_ROWS - 1, nr));
    nc = Math.max(0, Math.min(MAX_COLS - 1, nc));
    const to = mergeAt(nr, nc);
    return to ? { r: to.s.r, c: to.s.c } : { r: nr, c: nc };
  };

  /** Ctrl + an arrow: to the edge of the block of filled cells, or to the next filled one, as Excel. */
  const jump = (dr: number, dc: number) => {
    if (!view || !sheet) return;
    const filled = (r: number, c: number) => view.show(si, r, c).text !== '';
    const lastR = Math.max(sheet.rows, editExtent.r, 1) - 1;
    const lastC = Math.max(sheet.cols, editExtent.c, 1) - 1;
    const inside = (r: number, c: number) => r >= 0 && c >= 0 && r <= Math.max(lastR, sel.r) && c <= Math.max(lastC, sel.c);
    let { r, c } = sel;
    if (!inside(r + dr, c + dc)) {
      setSel({ r: dr < 0 ? 0 : dr > 0 ? Math.max(lastR, r) : r, c: dc < 0 ? 0 : dc > 0 ? Math.max(lastC, c) : c });
      return;
    }
    if (filled(r, c) && filled(r + dr, c + dc)) {
      while (inside(r + dr, c + dc) && filled(r + dr, c + dc)) {
        r += dr;
        c += dc;
      }
    } else {
      r += dr;
      c += dc;
      while (!filled(r, c) && inside(r + dr, c + dc)) {
        r += dr;
        c += dc;
      }
    }
    setSel({ r, c });
  };

  const switchSheet = (i: number) => {
    if (i === si || !book) return;
    if (editorRef.current && !commit(undefined, false)) return;
    selBySheet.current.set(si, sel);
    setSi(i);
    setSel(selBySheet.current.get(i) ?? { r: 0, c: 0 });
    const sc = scrollRef.current;
    if (sc) {
      sc.scrollTop = 0;
      sc.scrollLeft = 0;
    }
  };

  // ---- saving ------------------------------------------------------------------------------------------------
  const dirty = countEdits(edits);

  const save = async () => {
    const l = loadedRef.current;
    if (!l || savingRef.current || readOnlyBook) return;
    if (editorRef.current && !commit()) return;
    const all = editsRef.current;
    if (countEdits(all) === 0) return;
    // every edit, whatever brought it (the editor checks its own; a paste and a kept draft did not pass it): one Excel
    // would refuse is not written — the cell is shown with the reason
    const bad = editsProblem(l.book, all, si);
    if (bad) {
      if (bad.sheet !== si) {
        selBySheet.current.set(si, sel);
        setSi(bad.sheet);
      }
      setSel({ r: bad.r, c: bad.c });
      setNotice({ text: bad.text, error: true, cell: true });
      focusSink();
      return;
    }
    if (!l.etag) {
      setNotice({ text: 'Не сохранилось: сервер не дал отметку версии файла — открой файл заново', error: true });
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      let bytes: Uint8Array;
      let text: DecodedText | null = l.text;
      if (l.book.kind === 'csv' && l.book.csv && l.text) {
        const rows = new Map<number, Map<number, string>>();
        for (const [key, raw] of all.get(l.book.sheets[0].name) ?? []) {
          const { r, c } = keyCell(key);
          let m = rows.get(r);
          if (!m) rows.set(r, (m = new Map()));
          m.set(c, raw);
        }
        const out = writeCsv(l.book.csv, rows);
        bytes = encodeCsv(out, l.text);
        text = { ...l.text, text: out };
      } else {
        const { patchXlsx } = await import('./xlsxpatch');
        const list = [...all].flatMap(([name, cells]) => {
          const sh = l.book.sheets.find((s) => s.name === name);
          return [...cells].map(([key, raw]) => {
            const { r, c } = keyCell(key);
            return { sheet: name, r, c, value: parseInput(raw, sh?.get(r, c)?.z, l.book.date1904) };
          });
        });
        bytes = await patchXlsx(l.bytes, list);
      }
      // the server takes a save up to CHAT_FILE_SAVE_BYTES (413 past it): not sent, the edits stay
      if (bytes.byteLength > CHAT_FILE_SAVE_BYTES) {
        setNotice({ text: `Не сохранилось: с правками файл больше ${fileSizeWords(CHAT_FILE_SAVE_BYTES)} — правь его в Excel`, error: true });
        return;
      }
      const res = await actions.saveFile(file.path, bytes, l.etag, itemId);
      if (!res.ok) {
        setNotice(
          res.code === 'changed'
            ? { text: 'Не сохранилось: файл изменился на диске, пока ты его правил — правки не записаны поверх', error: true, changed: true }
            : { text: `Не сохранилось: ${res.error}`, error: true },
        );
        return;
      }
      // the file as it is now on the disk: read anew, the edits are in it
      const buf = bytes.slice().buffer as ArrayBuffer;
      const fresh = l.book.kind === 'csv' && l.book.csv && text ? { book: csvBook(parseCsv(text.text, l.book.csv.sep)), text } : await readBook(buf, ext);
      const name = l.book.sheets[si]?.name;
      const at = fresh.book.sheets.findIndex((s) => s.name === name);
      if (at >= 0 && at !== fresh.book.first) await scanBookSheet(fresh.book, at);
      undoStack.current = [];
      redoStack.current = [];
      keepDraft(draftKey, null);
      setEdits(new Map());
      setLoaded({ book: fresh.book, bytes: buf, etag: res.etag, text: fresh.text });
      if (at >= 0) setSi(at);
      setNotice({ text: `Сохранено · ${fileSizeWords(res.size)}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setNotice({ text: `Не сохранилось: ${msg.slice(0, 240)}`, error: true });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const saveRef = useRef(save);
  saveRef.current = save;

  // Ctrl+S anywhere in the viewer: the file, not the page
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S' || e.key === 'ы' || e.key === 'Ы' || e.code === 'KeyS')) {
        e.preventDefault();
        void saveRef.current();
      }
    };
    document.addEventListener('keydown', onKey, { capture: true });
    return () => document.removeEventListener('keydown', onKey, { capture: true });
  }, []);

  const revert = () => {
    if (!dirty || savingRef.current) return;
    if (!window.confirm('Отменить все несохранённые правки этого файла?')) return;
    setEditor(null);
    undoStack.current = [];
    redoStack.current = [];
    keepDraft(draftKey, null);
    setEdits(new Map());
    setNotice(null);
    focusSink();
  };

  const reopen = () => {
    if (countEdits(editsRef.current) > 0 && !window.confirm('Открыть файл заново? Твои несохранённые правки пропадут')) return;
    keepDraft(draftKey, null);
    setEdits(new Map());
    setEditor(null);
    setNotice(null);
    setReload((n) => n + 1);
  };

  // ---- keys of the grid (a hidden field holds the focus on a PC) ------------------------------------------------
  const onSinkKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (!view || !sheet || e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const { r, c } = sel;
    const k = e.key;
    const code = e.code;
    const pageRows = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 400) / (sheet.defaultRowPx * z)) - 2);
    const go = (dr: number, dc: number) => {
      e.preventDefault();
      if (mod && k.startsWith('Arrow')) jump(dr, dc);
      else setSel(stepFrom(r, c, dr, dc));
    };
    switch (k) {
      case 'ArrowUp':
        return go(-1, 0);
      case 'ArrowDown':
        return go(1, 0);
      case 'ArrowLeft':
        return go(0, -1);
      case 'ArrowRight':
        return go(0, 1);
      case 'Tab':
        return go(0, e.shiftKey ? -1 : 1);
      case 'Enter':
        if (mod || e.altKey) return;
        return go(e.shiftKey ? -1 : 1, 0);
      case 'PageDown':
        e.preventDefault();
        return setSel(stepFrom(Math.min(MAX_ROWS - 1, r + pageRows - 1), c, 1, 0));
      case 'PageUp':
        e.preventDefault();
        return setSel(stepFrom(Math.max(0, r - pageRows + 1), c, -1, 0));
      case 'Home':
        e.preventDefault();
        return setSel(mod ? { r: 0, c: 0 } : { r, c: 0 });
      case 'End':
        if (!mod) return;
        e.preventDefault();
        return setSel({ r: Math.max(0, Math.max(sheet.rows, editExtent.r) - 1), c: Math.max(0, Math.max(sheet.cols, editExtent.c) - 1) });
      case 'F2':
        e.preventDefault();
        return startEdit(r, c, null, 'cell', 'edit');
      case 'Delete':
        e.preventDefault();
        if (whyReadOnly(r, c)) startEdit(r, c, null, 'cell', 'edit');
        else applyTexts([{ r, c, raw: '' }]);
        return;
      case 'Backspace':
        e.preventDefault();
        return startEdit(r, c, '', 'cell', 'enter');
    }
    if (mod && !e.altKey && (code === 'KeyZ' || k === 'z' || k === 'Z' || k === 'я' || k === 'Я')) {
      e.preventDefault();
      if (e.shiftKey) replay(redoStack, undoStack, false);
      else replay(undoStack, redoStack, true);
      return;
    }
    if (mod && !e.altKey && (code === 'KeyY' || k === 'y' || k === 'Y' || k === 'н' || k === 'Н')) {
      e.preventDefault();
      replay(redoStack, undoStack, false);
      return;
    }
    if (k.length === 1 && !mod && !e.altKey) {
      e.preventDefault();
      startEdit(r, c, k, 'cell', 'enter');
    }
  };

  const onCopy = (e: ReactClipboardEvent, cut: boolean) => {
    if (!view) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', view.show(si, sel.r, sel.c).text);
    if (cut && !whyReadOnly(sel.r, sel.c)) applyTexts([{ r: sel.r, c: sel.c, raw: '' }]);
  };

  /** A paste: one value into the cell; a block copied from Excel (tabs and lines) — over the cells from the chosen one. */
  const onPaste = (e: ReactClipboardEvent) => {
    const text = e.clipboardData.getData('text/plain');
    e.preventDefault();
    if (!text) return;
    const why = whyReadOnly(sel.r, sel.c);
    if (why) {
      setNotice({ text: `Только просмотр: ${why}` });
      return;
    }
    const body = text.replace(/\r?\n$/, '');
    const block = /[\t\n\r]/.test(body) ? parseCsv(body, '\t').rows : [[text]];
    const cells: { r: number; c: number; raw: string }[] = [];
    block.forEach((row, i) => row.forEach((v, j) => cells.push({ r: sel.r + i, c: sel.c + j, raw: v })));
    if (cells.length > 20_000) {
      setNotice({ text: 'Слишком большой кусок для вставки: больше 20 000 ячеек', error: true });
      return;
    }
    const taken = cells.filter((x) => x.r < MAX_ROWS && x.c < MAX_COLS && !arrayRange(sheet?.get(x.r, x.c)));
    applyTexts(taken);
    // a pasted formula Excel would refuse: named now — the save refuses it until it is put right
    if (book)
      for (const x of taken) {
        const problem = inputProblem(book, si, x.r, x.c, x.raw);
        if (problem) {
          setNotice({ text: `${problem} — поправь её, иначе не сохранится`, error: true, cell: true });
          break;
        }
      }
  };

  // ---- pointer ------------------------------------------------------------------------------------------------
  const cellOf = (t: EventTarget | null): { r: number; c: number } | null => {
    const el = t instanceof Element ? t.closest<HTMLElement>('[data-r]') : null;
    if (!el) return null;
    const r = Number(el.dataset.r ?? -1);
    const c = Number(el.dataset.c ?? -1);
    if (r < 0 && c >= 0) return { r: sel.r, c };
    if (c < 0 && r >= 0) return { r, c: sel.c };
    return r >= 0 && c >= 0 ? { r, c } : null;
  };

  /** The cell under a point of the grid (cells are drawn only where something is: an empty one is found by its place). */
  const cellAt = (clientX: number, clientY: number): { r: number; c: number } | null => {
    const cv = canvasRef.current;
    if (!cv) return null;
    const b = cv.getBoundingClientRect();
    const sc = scrollRef.current;
    const px = (clientX - b.left) / z;
    const py = (clientY - b.top) / z;
    // the frozen bands stick: a point over them is in them, whatever the scroll
    const sx = sc ? sc.scrollLeft / z : 0;
    const sy = sc ? sc.scrollTop / z : 0;
    const inFrozenCols = px - sx < side + colsAx.start(fc);
    const inFrozenRows = py - sy < HEAD + rowsAx.start(fr);
    const x = inFrozenCols ? px - sx - side : px - side;
    const y = inFrozenRows ? py - sy - HEAD : py - HEAD;
    if (x < 0 || y < 0) return null;
    return { r: rowsAx.at(y), c: colsAx.at(x) };
  };

  const pointCell = (e: { target: EventTarget | null; clientX: number; clientY: number }) => {
    if (e.target instanceof Element && e.target.closest('.ss-h')) return cellOf(e.target);
    return cellOf(e.target) ?? cellAt(e.clientX, e.clientY);
  };

  const choose = (r: number, c: number) => {
    const ed = editorRef.current;
    if (ed && (ed.r !== r || ed.c !== c || ed.sheet !== si) && !commit(undefined, false)) return;
    const m = mergeAt(r, c);
    setSel(m ? { r: m.s.r, c: m.s.c } : { r, c });
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    if ((e.target as Element).closest('.ss-editor')) return;
    const at = pointCell(e);
    if (!at) return;
    e.preventDefault();
    choose(at.r, at.c);
    if (!editorRef.current) focusSink();
  };

  const onClick = (e: ReactMouseEvent) => {
    if (!touch) return;
    if ((e.target as Element).closest('.ss-editor')) return;
    const at = pointCell(e);
    if (!at) return;
    const now = Date.now();
    const prev = lastTap.current;
    // a tap on the cell being edited in the bar: the tap's mousedown took the focus (and the keyboard) — give it back
    const ed = editorRef.current;
    const m0 = mergeAt(at.r, at.c);
    if (ed && ed.where === 'bar' && ed.sheet === si && ed.r === (m0 ? m0.s.r : at.r) && ed.c === (m0 ? m0.s.c : at.c)) {
      barRef.current?.focus({ preventScroll: true });
      return;
    }
    choose(at.r, at.c);
    if (prev && prev.r === at.r && prev.c === at.c && now - prev.t < 450) {
      lastTap.current = null;
      const m = mergeAt(at.r, at.c);
      startEdit(m ? m.s.r : at.r, m ? m.s.c : at.c, null, 'bar', 'edit');
    } else lastTap.current = { ...at, t: now };
  };

  const onDoubleClick = (e: ReactMouseEvent) => {
    if (touch || (e.target as Element).closest('.ss-h, .ss-editor')) return;
    const at = pointCell(e);
    if (!at) return;
    const m = mergeAt(at.r, at.c);
    startEdit(m ? m.s.r : at.r, m ? m.s.c : at.c, null, 'cell', 'edit');
  };

  // ---- drawing ------------------------------------------------------------------------------------------------
  const frH = rowsAx.start(fr);
  const fcW = colsAx.start(fc);
  /** a column's left edge and a row's top edge in its band (the frozen rows' band starts at the top of the canvas, the body's under it) */
  const xOf = (c: number) => (side + colsAx.start(c)) * z;
  const yOf = (r: number, frozenRow: boolean) => (frozenRow ? (HEAD + rowsAx.start(r)) * z : (rowsAx.start(r) - frH) * z);

  const bodyR: Span = { from: Math.max(fr, win.r0), to: Math.max(fr, Math.min(rowsN, win.r1)) };
  const bodyC: Span = { from: Math.max(fc, win.c0), to: Math.max(fc, Math.min(colsN, win.c1)) };

  /** The cells and grid lines of the four parts of the grid (the corner, the frozen rows, the frozen columns, the rest). */
  const parts = useMemo(() => {
    const empty = { corner: [] as ReactNode[], top: [] as ReactNode[], left: [] as ReactNode[], body: [] as ReactNode[] };
    if (!view || !sheet) return empty;
    const frozenR: Span = { from: 0, to: fr };
    const frozenC: Span = { from: 0, to: fc };
    const merges = sheet.merges.filter((m) => [frozenR, bodyR].some((g) => m.s.r < g.to && m.e.r >= g.from) && [frozenC, bodyC].some((g) => m.s.c < g.to && m.e.c >= g.from));
    const shown = new Map<number, Shown>();
    const showOf = (r: number, c: number): Shown => {
      const k = cellKey(r, c);
      let s = shown.get(k);
      if (!s) shown.set(k, (s = view.show(si, r, c)));
      return s;
    };
    const mergeOf = (r: number, c: number) => merges.find((g) => inRange(g, r, c));

    const region = (rows: Span, cols: Span, frozenRow: boolean, frozenCol: boolean): ReactNode[] => {
      const out: ReactNode[] = [];
      if (rows.from >= rows.to || cols.from >= cols.to) return out;
      const left = xOf(cols.from);
      const width = xOf(cols.to) - left;
      const top = yOf(rows.from, frozenRow);
      const height = yOf(rows.to, frozenRow) - top;
      // the grid: a line under each row and right of each column (cells are drawn only where something is)
      for (let r = rows.from; r < rows.to; r++) if (rowsAx.size(r) > 0) out.push(<div key={`gr${r}`} className="ss-gl" style={{ left, top: yOf(r + 1, frozenRow) - 1, width, height: 1 }} />);
      for (let c = cols.from; c < cols.to; c++) if (colsAx.size(c) > 0) out.push(<div key={`gc${c}`} className="ss-gl" style={{ left: xOf(c + 1) - 1, top, width: 1, height }} />);

      const cell = (r: number, c: number, w: number, h: number, s: Shown, key: string, extra: string, own?: number): ReactNode => {
        const st: CSSProperties = { left: xOf(c), top: yOf(r, frozenRow), width: w * z, height: h * z };
        if (s.fill) st.background = fillColour(s.fill, card);
        const l = s.look;
        if (l?.indent) st.paddingLeft = (4 + l.indent * 9) * z;
        if (own !== undefined) (st as Record<string, string | number>)['--own'] = `${own * z}px`;
        const cls = `ss-c a-${s.align}${l?.v === 'top' ? ' v-top' : l?.v === 'center' ? ' v-mid' : ''}${l?.b ? ' b' : ''}${l?.i ? ' i' : ''}${l?.u ? ' u' : ''}${l?.strike ? ' x' : ''}${l?.wrap ? ' wrap' : ''}${s.error ? ' err' : ''}${s.edited ? ' ed' : ''}${extra}`;
        return (
          <div key={key} className={cls} style={st} data-r={r} data-c={c}>
            {s.text.length > DRAW_CHARS ? s.text.slice(0, DRAW_CHARS) : s.text}
          </div>
        );
      };

      for (let r = rows.from; r < rows.to; r++) {
        const h = rowsAx.size(r);
        if (h === 0) continue;
        for (let c = cols.from; c < cols.to; c++) {
          const w = colsAx.size(c);
          if (w === 0) continue;
          const m = mergeOf(r, c);
          if (m) {
            // a merge is drawn once, in the band of its top-left cell, at the first of its cells drawn there
            const home = m.s.r < fr === frozenRow && m.s.c < fc === frozenCol;
            if (home && r === Math.max(m.s.r, rows.from) && c === Math.max(m.s.c, cols.from)) {
              const mw = colsAx.start(m.e.c + 1) - colsAx.start(m.s.c);
              const mh = rowsAx.start(m.e.r + 1) - rowsAx.start(m.s.r);
              out.push(cell(m.s.r, m.s.c, mw, mh, showOf(m.s.r, m.s.c), `m${m.s.r}:${m.s.c}`, ' merged'));
            }
            continue;
          }
          const s = showOf(r, c);
          if (!s.text && !s.fill && !s.edited) continue;
          let wide = w;
          // a text runs over the empty cells to its right, as in Excel (a number does not)
          if (s.text && s.align === 'left' && !s.fill && !s.look?.wrap && !s.text.includes('\n')) {
            const need = s.text.length * 7.2 + 10;
            for (let n = c + 1; n < cols.to && wide < need; n++) {
              if (colsAx.size(n) === 0) continue;
              const o = showOf(r, n);
              if (mergeOf(r, n) || o.text || o.fill || o.edited) break;
              wide += colsAx.size(n);
            }
          }
          out.push(cell(r, c, wide, h, s, `${r}:${c}`, wide > w ? ' spill' : '', wide > w ? w : undefined));
        }
      }
      return out;
    };
    return {
      corner: region(frozenR, frozenC, true, true),
      top: region(frozenR, bodyC, true, false),
      left: region(bodyR, frozenC, false, true),
      body: region(bodyR, bodyC, false, false),
    };
    // xOf, yOf, bodyR, bodyC read only what is listed
  }, [view, sheet, si, win, rowsN, colsN, rowsAx, colsAx, fr, fc, frH, z, side, card]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- the screen --------------------------------------------------------------------------------------------
  if (!loaded || !book || !sheet || !view) {
    return (
      <div className="fv-fill ss ss-loading" ref={rootRef}>
        <div className="fv-wait">
          <IcSpinner size={16} className="spin" />
          Открываю таблицу…
        </div>
      </div>
    );
  }

  const selM = mergeAt(sel.r, sel.c);
  const r0 = selM ? selM.s.r : sel.r;
  const c0 = selM ? selM.s.c : sel.c;
  const selRows = selM ? [selM.s.r, selM.e.r] : [sel.r, sel.r];
  const selCols = selM ? [selM.s.c, selM.e.c] : [sel.c, sel.c];

  const colHeads = (from: number, to: number): ReactNode[] => {
    const out: ReactNode[] = [];
    for (let c = from; c < to; c++) {
      const w = colsAx.size(c);
      if (w === 0) continue;
      out.push(
        <div key={`h${c}`} className={`ss-h ss-hc${c >= selCols[0] && c <= selCols[1] ? ' on' : ''}`} style={{ left: xOf(c), width: w * z, height: HEAD * z }} data-r={-1} data-c={c}>
          {colName(c)}
        </div>,
      );
    }
    return out;
  };
  const rowHeads = (from: number, to: number, frozenRow: boolean): ReactNode[] => {
    const out: ReactNode[] = [];
    for (let r = from; r < to; r++) {
      const h = rowsAx.size(r);
      if (h === 0) continue;
      out.push(
        <div key={`h${r}`} className={`ss-h ss-hr${r >= selRows[0] && r <= selRows[1] ? ' on' : ''}`} style={{ top: yOf(r, frozenRow), width: side * z, height: h * z }} data-r={r} data-c={-1}>
          {r + 1}
        </div>,
      );
    }
    return out;
  };

  const onEditorKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>, ed: Editing) => {
    const k = e.key;
    if (e.nativeEvent.isComposing) return;
    if (k === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelEdit();
      return;
    }
    if (k === 'Enter' && (e.altKey || (touch && e.shiftKey))) {
      // a new line inside the cell (Alt+Enter, as in Excel)
      e.preventDefault();
      const el = e.currentTarget;
      const a = el.selectionStart;
      const b = el.selectionEnd;
      setEditor({ ...ed, text: `${ed.text.slice(0, a)}\n${ed.text.slice(b)}` });
      requestAnimationFrame(() => el.setSelectionRange(a + 1, a + 1));
      return;
    }
    if (k === 'Enter') {
      e.preventDefault();
      commit({ dr: e.shiftKey ? -1 : 1, dc: 0 });
      return;
    }
    if (k === 'Tab') {
      e.preventDefault();
      commit({ dr: 0, dc: e.shiftKey ? -1 : 1 });
      return;
    }
    if (ed.mode === 'enter' && ed.where === 'cell' && k.startsWith('Arrow')) {
      e.preventDefault();
      commit({ dr: k === 'ArrowUp' ? -1 : k === 'ArrowDown' ? 1 : 0, dc: k === 'ArrowLeft' ? -1 : k === 'ArrowRight' ? 1 : 0 });
    }
  };

  /** The chosen cell's frame and the editor, in the band of the grid the cell is in. */
  const overlay = (frozenRow: boolean, frozenCol: boolean): ReactNode => {
    if (r0 < fr !== frozenRow || c0 < fc !== frozenCol) return null;
    const w = colsAx.start(selCols[1] + 1) - colsAx.start(c0);
    const h = rowsAx.start(selRows[1] + 1) - rowsAx.start(r0);
    const ed = editor && editor.where === 'cell' && editor.sheet === si && editor.r === r0 && editor.c === c0 ? editor : null;
    const lines = ed ? ed.text.split('\n') : [];
    const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
    const left = xOf(c0) - 1;
    const top = yOf(r0, frozenRow) - 1;
    return (
      <>
        <div className="ss-sel" style={{ left, top, width: w * z + 1, height: h * z + 1 }} />
        {ed && (
          <textarea
            ref={cellEditorRef}
            className="ss-editor"
            value={ed.text}
            spellCheck={false}
            aria-label={`Ячейка ${cellName(r0, c0)}`}
            style={{ left, top, width: Math.max(w * z + 1, Math.min((longest * 7.5 + 16) * z, 640)), height: Math.max(h * z + 1, (lines.length * 17 + 6) * z) }}
            onChange={(e) => setEditor({ ...ed, text: e.target.value })}
            onKeyDown={(e) => onEditorKey(e, ed)}
            onBlur={() => {
              if (editorRef.current === ed) commit(undefined, false);
            }}
          />
        )}
      </>
    );
  };

  const tabs = book.sheets.map((s, i) => ({ s, i })).filter(({ s, i }) => !s.hidden || i === si);
  const barEditing = editor && editor.where === 'bar' && editor.sheet === si ? editor : null;
  const editable = !readOnlyBook;
  const selAddr = cellName(r0, c0);
  const standing = readOnlyBook ? `Только просмотр: ${readOnlyBook}` : sheet.protected ? 'Только просмотр: лист защищён — правят его в Excel' : sheet.chart ? 'На этом листе диаграмма — её показывает Excel' : null;
  const bar = notice ?? (standing ? { text: standing } : null);

  return (
    <div className={`fv-fill ss${touch ? ' touch' : ''}`} ref={rootRef}>
      <StageTools>
        {editable && dirty > 0 && (
          <button type="button" className="btn ghost fv-save" onClick={revert} disabled={saving} title="Отменить все несохранённые правки — вернуть файл как был" aria-label="Отменить правки">
            {/* not ×: on a phone it stands beside the × of the window */}
            <IcRetry size={16} />
            <span className="fv-save-word">Отменить правки</span>
          </button>
        )}
        {editable && (
          <button
            type="button"
            className={`btn fv-save${dirty > 0 ? ' primary' : ' ghost'}`}
            onClick={() => void save()}
            disabled={saving || dirty === 0}
            aria-busy={saving || undefined}
            title={dirty > 0 ? 'Сохранить правки в файл (Ctrl+S)' : 'Правок нет'}
            aria-label="Сохранить"
          >
            {saving ? <IcSpinner size={16} className="spin" /> : <IcCheck size={16} />}
            <span className="fv-save-word">Сохранить</span>
          </button>
        )}
      </StageTools>

      <div className="ss-card">
        <div className="ss-bar">
          <input
            className="ss-addr"
            aria-label="Адрес ячейки"
            defaultValue={selAddr}
            key={`${si}:${selAddr}`}
            spellCheck={false}
            autoCapitalize="characters"
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                const p = parseCell(e.currentTarget.value.trim().toUpperCase());
                if (p) choose(p.r, p.c);
                else e.currentTarget.value = selAddr;
                focusSink();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                escAt.current = Date.now();
                e.currentTarget.value = selAddr;
                focusSink();
              }
            }}
          />
          <textarea
            ref={barRef}
            className={`ss-fx${barEditing ? ' editing' : ''}`}
            rows={1}
            aria-label="Содержимое ячейки"
            spellCheck={false}
            readOnly={!barEditing}
            value={barEditing ? barEditing.text : view.text(si, r0, c0)}
            onChange={(e) => barEditing && setEditor({ ...barEditing, text: e.target.value })}
            onFocus={() => {
              if (!editorRef.current && editable) startEdit(r0, c0, null, 'bar', 'edit');
            }}
            onKeyDown={(e) => barEditing && onEditorKey(e, barEditing)}
            onBlur={() => {
              // a finger: the bar loses the focus when the keyboard hides — ✓ and × decide
              if (!touch && barEditing && editorRef.current === barEditing) commit(undefined, false);
            }}
          />
          {barEditing && (
            <>
              <button type="button" className="btn icon ghost ss-bar-btn" onMouseDown={(e) => e.preventDefault()} onClick={cancelEdit} title="Отменить правку ячейки (Esc)" aria-label="Отменить правку ячейки">
                <IcClose size={16} />
              </button>
              <button type="button" className="btn icon ghost ss-bar-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => commit()} title="Принять (Enter)" aria-label="Принять правку ячейки">
                <IcCheck size={16} />
              </button>
            </>
          )}
        </div>

        {bar && (
          <div className={`fv-bar fv-note ss-note${bar.error ? ' err' : ''}`} role={bar.error ? 'alert' : 'status'}>
            <span className="ss-note-text">{bar.text}</span>
            {bar.changed && (
              <button type="button" className="btn sm" onClick={reopen}>
                <IcRetry size={16} />
                Открыть заново
              </button>
            )}
            {notice && (
              <button type="button" className="btn icon ghost sm ss-note-x" onClick={() => setNotice(null)} title="Скрыть" aria-label="Скрыть">
                <IcClose size={16} />
              </button>
            )}
          </div>
        )}

        <div className="fv-scroll ss-scroll" ref={scrollRef}>
          <div
            className="ss-canvas"
            ref={canvasRef}
            style={{ width: (side + colsAx.total) * z, height: (HEAD + rowsAx.total) * z, ['--z' as string]: z } as CSSProperties}
            onPointerDown={onPointerDown}
            onClick={onClick}
            onDoubleClick={onDoubleClick}
          >
            <div className="ss-top" style={{ height: (HEAD + frH) * z }}>
              {colHeads(bodyC.from, bodyC.to)}
              {parts.top}
              {overlay(true, false)}
              <div className="ss-corner" style={{ width: (side + fcW) * z, height: (HEAD + frH) * z }}>
                <div className="ss-h ss-h0" style={{ left: 0, top: 0, width: side * z, height: HEAD * z }} />
                {colHeads(0, fc)}
                {rowHeads(0, fr, true)}
                {parts.corner}
                {overlay(true, true)}
              </div>
            </div>
            <div className="ss-body" style={{ height: (rowsAx.total - frH) * z }}>
              {parts.body}
              {overlay(false, false)}
              <div className="ss-left" style={{ width: (side + fcW) * z }}>
                {rowHeads(bodyR.from, bodyR.to, false)}
                {parts.left}
                {overlay(false, true)}
              </div>
            </div>
          </div>
        </div>

        <div className="ss-foot">
          {tabs.length > 1 && (
            <div className="ss-tabs" role="tablist" aria-label="Листы книги">
              {tabs.map(({ s, i }) => (
                <button key={`${i}:${s.name}`} type="button" role="tab" aria-selected={i === si} className={`ss-tab${i === si ? ' on' : ''}`} onClick={() => switchSheet(i)} title={s.name}>
                  {s.name}
                </button>
              ))}
            </div>
          )}
          <span className="ss-status">{saving ? 'Сохраняю…' : dirty > 0 ? `Не сохранено: ${dirty} ${plural(dirty, 'ячейка', 'ячейки', 'ячеек')}` : ''}</span>
        </div>
      </div>

      {!touch && (
        <textarea
          ref={sinkRef}
          className="ss-sink"
          aria-label={`Таблица, ячейка ${selAddr}`}
          value=""
          onChange={() => {}}
          onKeyDown={onSinkKey}
          onCopy={(e) => onCopy(e, false)}
          onCut={(e) => onCopy(e, true)}
          onPaste={onPaste}
          tabIndex={-1}
        />
      )}
    </div>
  );
}
