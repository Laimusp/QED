/**
 * What a ZIP archive holds, in the viewer (T-309, ui/design/chat-files.md §«Просмотрщик»): a tree of its folders and
 * files with sizes and dates, «12 файлов · 3,4 МБ» on top. A press on a file inside: a picture, a text (its first
 * 200 КБ), a PDF, a Word document, slides — shown right here, with «К списку» back; anything else — «Скачать этот
 * файл». Guards: the list comes from the archive's own table of contents (zipIndex.ts) — names in cp866 of an old
 * Windows read as Russian, a file under a password is listed and not opened; nothing over 20 МБ unpacked is unpacked,
 * and an unpacking that outgrows its stated size is stopped (a «ZIP bomb»).
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import JSZip from 'jszip';
import type { ChatFile } from '@shared/api';
import { IcArrowLeft, IcChevronDown, IcChevronRight, IcDownload, IcFile, IcFolder, IcFolderOpen, IcImage, IcSlides, IcSpinner, IcTable } from '../../../icons2';
import '../../../styles/viewer-office.css';
import { loadFailure } from './officeDocx';
import { imagePlan, svgDataUrl } from './officeMedia';
import { VIEW_BYTES } from '../fileview';
import { StageGuard, decodeText, loadBytes, type StageProps } from './stage';
import { useViewer } from './useZoom';
import { ZipError, decodeName, readZipIndex, type ZipEntryInfo, type ZipIndex } from './zipIndex';
import {
  ZIP_TEXT_BYTES,
  baseName,
  buildZipTree,
  bytesWord,
  cannotOpen,
  filesWord,
  extOf,
  initialOpen,
  innerView,
  visibleRows,
  zipDate,
  zipSummary,
  type ZipFileNode,
  type ZipInnerView,
  type ZipNode,
} from './zipTree';

/** The stages a file inside opens with (each loaded on first use). */
const INNER: Partial<Record<ZipInnerView, LazyExoticComponent<ComponentType<StageProps>>>> = {
  pdf: lazy(() => import('./PdfStage')),
  docx: lazy(() => import('./DocxStage')),
  pptx: lazy(() => import('./PptxStage')),
};

interface Unpacked {
  data: Uint8Array;
  /** only the first bytes (a long text) */
  cut: boolean;
}

/** JSZip's stream of a file (not in its typings): its chunks as they are unpacked. */
interface ZipStream {
  on(ev: 'data', f: (chunk: Uint8Array) => void): ZipStream;
  on(ev: 'error', f: (e: unknown) => void): ZipStream;
  on(ev: 'end', f: () => void): ZipStream;
  resume(): ZipStream;
  pause(): ZipStream;
}

/**
 * Unpacks a file inside, stopping at `cap` bytes — more than the archive says means a lie of its header (a bomb), an
 * error; `head` — only the first bytes are wanted (a text's start), the rest is never unpacked.
 */
function unpack(zip: JSZip, name: string, cap: number, signal: AbortSignal, head?: number): Promise<Unpacked> {
  const f = zip.file(name) as (JSZip.JSZipObject & { internalStream(t: 'uint8array'): ZipStream }) | null;
  if (!f) return Promise.reject(new Error('файла нет в архиве'));
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let done = false;
    const stream = f.internalStream('uint8array');
    const finish = (cut: boolean) => {
      done = true;
      const size = head && cut ? Math.min(head, total) : total;
      const out = new Uint8Array(size);
      let p = 0;
      for (const c of chunks) {
        if (p >= size) break;
        const part = c.subarray(0, Math.min(c.length, size - p));
        out.set(part, p);
        p += part.length;
      }
      resolve({ data: out, cut });
    };
    const stop = (e: unknown) => {
      if (done) return;
      done = true;
      stream.pause();
      reject(e);
    };
    signal.addEventListener('abort', () => stop(new DOMException('aborted', 'AbortError')), { once: true });
    stream
      .on('data', (chunk) => {
        if (done) return;
        chunks.push(chunk);
        total += chunk.length;
        if (head && total >= head) {
          stream.pause();
          finish(true);
        } else if (total > cap) stop(new Error('файл распаковывается больше, чем написано в архиве — не открываю его'));
      })
      .on('error', (e) => stop(e))
      .on('end', () => {
        if (!done) finish(false);
      })
      .resume();
  });
}

function rowIcon(n: ZipNode, open: boolean) {
  if (n.kind === 'dir') return open ? <IcFolderOpen size={16} /> : <IcFolder size={16} />;
  const v = innerView(n.entry);
  if (v === 'image') return <IcImage size={16} />;
  if (v === 'pptx') return <IcSlides size={16} />;
  if (['xlsx', 'xls', 'csv', 'tsv', 'ods'].includes(extOf(n.name))) return <IcTable size={16} />;
  return <IcFile size={16} />;
}

export default function ZipStage({ url, onFail }: StageProps) {
  const { touch } = useViewer();
  const [arch, setArch] = useState<{ index: ZipIndex; data: Uint8Array } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<ZipFileNode | null>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  const zipRef = useRef<Promise<JSZip> | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    void (async () => {
      let data: Uint8Array;
      try {
        data = new Uint8Array((await loadBytes(url, ctl.signal, undefined, VIEW_BYTES.zip)).data);
      } catch (e) {
        if (!ctl.signal.aborted) fail.current(loadFailure(e));
        return;
      }
      try {
        const index = readZipIndex(data);
        if (ctl.signal.aborted) return;
        setOpen(initialOpen(buildZipTree(index.entries)));
        setArch({ index, data });
      } catch (e) {
        if (ctl.signal.aborted) return;
        if (e instanceof ZipError) fail.current(e.kind === 'not-zip' ? 'это не ZIP-архив или файл повреждён' : e.message);
        else fail.current('архив не читается');
      }
    })();
    return () => ctl.abort();
  }, [url]);

  const tree = useMemo(() => (arch ? buildZipTree(arch.index.entries) : null), [arch]);
  const rows = useMemo(() => (tree ? visibleRows(tree, open) : null), [tree, open]);

  /** JSZip over the same bytes, its names decoded as the index decoded them (it is asked by name). */
  const getZip = useCallback((): Promise<JSZip> => {
    if (!arch) return Promise.reject(new Error('архив ещё не прочитан'));
    if (!zipRef.current) {
      const enc = arch.index.encoding;
      zipRef.current = JSZip.loadAsync(arch.data, {
        decodeFileName: (b) => decodeName(b instanceof Uint8Array ? b : Uint8Array.from(b as unknown as ArrayLike<number>), enc),
      }).catch((e: unknown) => {
        zipRef.current = null;
        throw /Encrypted/i.test(e instanceof Error ? e.message : '')
          ? new Error('в архиве есть файлы под паролем — браузер его не распаковывает, открой архив программой')
          : e;
      });
    }
    return zipRef.current;
  }, [arch]);

  const toggle = (path: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  if (!arch || !tree || !rows) {
    return (
      <div className="fv-fill fv-office">
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю архив…
        </div>
      </div>
    );
  }

  if (shown) return <ZipInner node={shown} getZip={getZip} onBack={() => setShown(null)} touch={touch} />;

  return (
    <div className={`fv-fill fv-office fv-zip${touch ? ' touch' : ''}`}>
      <div className="fv-zip-card">
        {tree.files > 0 && <div className="fv-zip-sum">{zipSummary(tree, arch.index.entries)}</div>}
        {tree.files === 0 ? (
          <div className="fv-zip-empty fv-note">В архиве нет файлов</div>
        ) : (
          <div className="fv-scroll fv-zip-scroll">
            {!touch && (
              <div className="fv-zip-row fv-zip-cols" aria-hidden="true">
                <span className="fv-zip-name">Имя</span>
                <span className="fv-zip-size">Размер</span>
                <span className="fv-zip-size">Сжато</span>
                <span className="fv-zip-date">Изменён</span>
              </div>
            )}
            <ul className="fv-zip-list" role="list">
              {rows.rows.map((n) => (
                <ZipRow key={`${n.kind}:${n.path}`} node={n} open={n.kind === 'dir' && open.has(n.path)} touch={touch} onToggle={toggle} onOpen={setShown} />
              ))}
            </ul>
            {rows.more > 0 && <div className="fv-zip-more fv-note">Ещё {rows.more} — скачай архив целиком, чтобы увидеть всё</div>}
          </div>
        )}
      </div>
    </div>
  );
}

function ZipRow({
  node,
  open,
  touch,
  onToggle,
  onOpen,
}: {
  node: ZipNode;
  open: boolean;
  touch: boolean;
  onToggle(path: string): void;
  onOpen(n: ZipFileNode): void;
}) {
  const isDir = node.kind === 'dir';
  const e = node.kind === 'file' ? node.entry : node.entry;
  const size = node.kind === 'dir' ? node.size : node.entry.size;
  const packed = node.kind === 'file' ? node.entry.packed : null;
  const date = zipDate(e?.mtime ?? null);
  const locked = node.kind === 'file' && node.entry.encrypted;
  const meta = isDir
    ? `${filesWord(node.files)} · ${bytesWord(size)}`
    : [bytesWord(size), packed !== null && packed < size ? `сжато ${bytesWord(packed)}` : '', locked ? 'под паролем' : '', date].filter(Boolean).join(' · ');
  return (
    <li>
      <button
        type="button"
        className={`fv-zip-row${isDir ? ' dir' : ''}${locked ? ' locked' : ''}`}
        style={{ paddingLeft: `${12 + node.depth * (touch ? 16 : 20)}px` }}
        aria-expanded={isDir ? open : undefined}
        title={node.path}
        onClick={() => (node.kind === 'dir' ? onToggle(node.path) : onOpen(node))}
      >
        <span className="fv-zip-name">
          <span className="fv-zip-chev">{isDir ? open ? <IcChevronDown size={14} /> : <IcChevronRight size={14} /> : null}</span>
          <span className="fv-zip-ic">{rowIcon(node, open)}</span>
          <span className="fv-zip-label">{node.name}</span>
          {isDir && !touch && <span className="fv-zip-count">{filesWord(node.files)}</span>}
          {touch && <span className="fv-zip-meta">{meta}</span>}
        </span>
        {!touch && (
          <>
            <span className="fv-zip-size">{bytesWord(size)}</span>
            <span className="fv-zip-size">{isDir ? '' : locked ? 'пароль' : packed !== null ? bytesWord(packed) : ''}</span>
            <span className="fv-zip-date">{date}</span>
          </>
        )}
      </button>
    </li>
  );
}

/** A file inside, shown: a bar «К списку · name · Скачать этот файл» over its view. */
function ZipInner({ node, getZip, onBack, touch }: { node: ZipFileNode; getZip(): Promise<JSZip>; onBack(): void; touch: boolean }) {
  const e: ZipEntryInfo = node.entry;
  const view = innerView(e);
  const refusal = cannotOpen(e);
  // a long text is read by its start even past the size limit; anything else needs the whole file under it
  const textHead = view === 'text' && !e.encrypted && (e.method === 0 || e.method === 8);
  const [got, setGot] = useState<{ url: string; text: string | null; cut: boolean } | null>(null);
  const [err, setErr] = useState<string | null>(refusal && !textHead ? refusal : null);
  const [innerFail, setInnerFail] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const urlRef = useRef<string | null>(null);

  useEffect(() => {
    const onKey = (k: KeyboardEvent) => {
      if (k.key !== 'Escape') return;
      // Esc goes back to the list first; the next Esc closes the viewer
      k.preventDefault();
      k.stopPropagation();
      onBack();
    };
    document.addEventListener('keydown', onKey, { capture: true });
    return () => document.removeEventListener('keydown', onKey, { capture: true });
  }, [onBack]);

  useEffect(() => {
    if (view === 'none' || (refusal && !textHead)) return;
    const ctl = new AbortController();
    void (async () => {
      try {
        const zip = await getZip();
        const head = view === 'text' ? ZIP_TEXT_BYTES : undefined;
        const { data, cut } = await unpack(zip, e.name, Math.max(e.size, 0) + 64 * 1024, ctl.signal, head);
        if (ctl.signal.aborted) return;
        if (view === 'text') {
          const t = decodeText(data, { partial: cut });
          if (!t) return setErr('это не текст — его можно скачать');
          setGot({ url: '', text: t.text, cut });
          return;
        }
        let type = view === 'pdf' ? 'application/pdf' : 'application/octet-stream';
        if (view === 'image') {
          // a picture under the type its bytes show: an SVG as a data: URL (a Blob URL is the board's origin — opened by
          // itself, an SVG's scripts would run with the board's rights), a raster as a Blob URL of its own type
          const plan = imagePlan(data.subarray(0, 2048));
          if (plan.kind === 'data') return setGot({ url: svgDataUrl(data), text: null, cut: false });
          if (plan.type === 'application/octet-stream') return setErr('это не картинка или браузер её не показывает — её можно скачать');
          type = plan.type;
        }
        if (ctl.signal.aborted) return;
        const u = URL.createObjectURL(new Blob([data as BlobPart], { type }));
        urlRef.current = u;
        setGot({ url: u, text: null, cut: false });
      } catch (x) {
        if (!ctl.signal.aborted) setErr(x instanceof Error && /[а-яё]/i.test(x.message) ? x.message : 'файл не распаковался — архив повреждён');
      }
    })();
    return () => {
      ctl.abort();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    };
  }, [e, getZip, node.name, refusal, textHead, view]);

  const canSave = !cannotOpen(e);
  const save = async () => {
    if (saving || !canSave) return;
    setSaving(true);
    try {
      let href = got?.url && !got.cut ? got.url : '';
      let temp = '';
      if (!href) {
        const zip = await getZip();
        const { data } = await unpack(zip, e.name, e.size + 64 * 1024, new AbortController().signal);
        temp = URL.createObjectURL(new Blob([data as BlobPart], { type: 'application/octet-stream' }));
        href = temp;
      }
      const a = document.createElement('a');
      a.href = href;
      a.download = baseName(e.path);
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (temp) setTimeout(() => URL.revokeObjectURL(temp), 60_000);
    } catch (x) {
      setErr(x instanceof Error && /[а-яё]/i.test(x.message) ? x.message : 'файл не распаковался — архив повреждён');
    } finally {
      setSaving(false);
    }
  };

  const Inner = INNER[view];
  const innerFile: ChatFile = { path: '', name: node.name, size: e.size, kind: view === 'pdf' ? 'pdf' : 'doc' };
  let body: ReactNode;
  if (err || innerFail !== null) body = <div className="fv-zip-msg fv-note">{err ?? (innerFail || 'этот файл здесь не показывается')} </div>;
  else if (view === 'none') body = <div className="fv-zip-msg fv-note">Такой файл здесь не показывается — его можно скачать</div>;
  else if (!got)
    body = (
      <div className="fv-wait fv-office-wait">
        <IcSpinner size={16} className="spin" />
        Распаковываю…
      </div>
    );
  else if (view === 'image') body = <div className="fv-zip-pic">{<img src={got.url} alt={node.name} draggable={false} />}</div>;
  else if (view === 'text')
    body = (
      <div className="fv-scroll fv-zip-text">
        <pre>{got.text}</pre>
        {got.cut && (
          <div className="fv-note fv-zip-cut">
            Показаны первые {bytesWord(ZIP_TEXT_BYTES)} из {bytesWord(e.size)}
          </div>
        )}
      </div>
    );
  else if (Inner)
    body = (
      <div className="fv-zip-stage">
        <StageGuard onFail={(why) => setInnerFail(why ?? '')}>
          <Suspense
            fallback={
              <div className="fv-wait fv-office-wait">
                <IcSpinner size={16} className="spin" />
                Открываю…
              </div>
            }
          >
            <Inner file={innerFile} url={got.url} onFail={(why) => setInnerFail(why ?? '')} />
          </Suspense>
        </StageGuard>
      </div>
    );

  return (
    <div className={`fv-fill fv-office fv-zip fv-zip-open${touch ? ' touch' : ''}`}>
      <div className="fv-zip-bar">
        <button type="button" className="btn ghost fv-zip-back" onClick={onBack} title="К списку архива (Esc)">
          <IcArrowLeft size={16} />
          <span>К списку</span>
        </button>
        <span className="fv-zip-path" title={e.path}>
          {e.path}
        </span>
        <span className="fv-zip-bar-size">{bytesWord(e.size)}</span>
        <button
          type="button"
          className="btn ghost fv-zip-save"
          onClick={() => void save()}
          disabled={!canSave}
          aria-busy={saving || undefined}
          title={canSave ? `Скачать ${baseName(e.path)}` : (cannotOpen(e) ?? '')}
        >
          {saving ? <IcSpinner size={16} className="spin" /> : <IcDownload size={16} />}
          <span>Скачать этот файл</span>
        </button>
      </div>
      <div className="fv-zip-body">{body}</div>
    </div>
  );
}
