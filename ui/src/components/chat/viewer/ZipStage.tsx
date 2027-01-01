/**
 * ZIP entries stay in memory. All previews and downloads pass through the same bounded stream.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import JSZip from 'jszip';
import type { ChatFile } from '@shared/api';
import type { ViewerReopenSnapshot } from '../../../boardreload';
import {
  IcMusic,
  IcVideo,
  IcTerminal,
  IcGlobe,
  IcChevronLeft,
  IcArrowLeft,
  IcChevronDown,
  IcChevronRight,
  IcDownload,
  IcFile,
  IcFolder,
  IcFolderOpen,
  IcImage,
  IcRetry,
  IcSlides,
  IcSpinner,
  IcTable,
} from '../../../icons2';
import '../../../styles/viewer-office.css';
import { useChatEnv } from '../env';
import { recoverChunkFailure, useLazyStage, type StageImporter } from './lazyStage';
import { loadFailure } from './officeDocx';
import '../../../styles/viewer-zip.css';
import { preparePageHtml } from './pagezoom';
import { base64, imagePlan, svgDataUrl } from './officeMedia';
import { VIEW_BYTES } from '../fileview';
import { StageGuard, decodeText, loadBytes, type StageFailOptions, type StageProps } from './stage';
import { typingTarget, ViewerContext, useViewer } from './useZoom';
import { ZipError, decodeName, readZipIndex, type ZipEntryInfo, type ZipIndex } from './zipIndex';
import {
  ZIP_ROWS_MAX,
  baseName,
  buildZipTree,
  bytesWord,
  cannotOpen,
  filesWord,
  extOf,
  initialOpen,
  innerView,
  zipListing,
  type ZipSort,
  zipDate,
  zipSummary,
  type ZipFileNode,
  type ZipInnerView,
  type ZipNode,
} from './zipTree';

/** The stages a file inside opens with, loaded dynamically without `React.lazy` so failures never stick (T-437). */
const INNER_IMPORTERS: Partial<Record<ZipInnerView, StageImporter>> = {
  image: () => import('./ImageStage'),
  text: () => import('./TextStage'),
  sheet: () => import('./SheetStage'),
  pdf: () => import('./PdfStage'),
  docx: () => import('./DocxStage'),
  pptx: () => import('./PptxStage'),
};

function findZipFile(node: ZipNode, targetPath: string): ZipFileNode | null {
  if (node.kind === 'file') return node.path === targetPath ? node : null;
  for (const child of node.children) {
    const hit = findZipFile(child, targetPath);
    if (hit) return hit;
  }
  return null;
}

/** JSZip's stream of a file (not in its typings): its chunks as they are unpacked. */
interface ZipStream {
  on(ev: 'data', f: (chunk: Uint8Array) => void): ZipStream;
  on(ev: 'error', f: (e: unknown) => void): ZipStream;
  on(ev: 'end', f: () => void): ZipStream;
  resume(): ZipStream;
  pause(): ZipStream;
}

/** Reject both a declared oversize and a stream exceeding the declaration. */
async function unpack(zip: JSZip, entry: ZipEntryInfo, signal: AbortSignal): Promise<Uint8Array> {
  const refusal = cannotOpen(entry);
  if (refusal) throw new Error(refusal);
  signal.throwIfAborted();
  const { name, size: cap } = entry;
  const f = zip.file(name) as (JSZip.JSZipObject & { internalStream(t: 'uint8array'): ZipStream }) | null;
  if (!f) return Promise.reject(new Error('файла нет в архиве'));
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let done = false;
    const stream = f.internalStream('uint8array');
    const finish = () => {
      done = true;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      resolve(out);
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
        if (total > cap) stop(new Error('файл распаковывается больше, чем написано в архиве — не открываю его'));
      })
      .on('error', (e) => stop(e))
      .on('end', () => {
        if (!done) finish();
      })
      .resume();
  });
}

function rowIcon(n: ZipNode, open: boolean) {
  if (n.kind === 'dir') return open ? <IcFolderOpen size={16} /> : <IcFolder size={16} />;
  const v = innerView(n.entry);
  if (v === 'image') return <IcImage size={16} />;
  if (v === 'pptx') return <IcSlides size={16} />;
  if (v === 'video') return <IcVideo size={16} />;
  if (v === 'audio') return <IcMusic size={16} />;
  if (v === 'html') return <IcGlobe size={16} />;
  if (v === 'text') return <IcTerminal size={16} />;
  if (v === 'pdf' || v === 'docx') return <span className="zip-format">{v === 'pdf' ? 'PDF' : 'W'}</span>;
  if (v === 'sheet') return <IcTable size={16} />;
  return <IcFile size={16} />;
}

export default function ZipStage({ file, url, itemId, readOnly, initialEntry, onFail }: StageProps) {
  const { touch } = useViewer();
  const [arch, setArch] = useState<{ index: ZipIndex; data: Uint8Array } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState<ZipFileNode | null>(null);
  const restoredEntry = useRef(false);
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
  useEffect(() => {
    if (!tree || !initialEntry || restoredEntry.current) return;
    restoredEntry.current = true;
    const hit = findZipFile(tree, initialEntry);
    if (hit && !cannotOpen(hit.entry) && innerView(hit.entry) !== 'none') setShown(hit);
  }, [tree, initialEntry]);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<ZipSort>('name');
  const [desc, setDesc] = useState(false);
  const [limit, setLimit] = useState(ZIP_ROWS_MAX);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const scope = useRef<HTMLDivElement>(null);
  const position = useRef({ top: 0, path: '' });
  const reader = useRef<AbortController | null>(null);
  useEffect(() => () => reader.current?.abort(), []);
  const rows = useMemo(() => tree && zipListing(tree, open, query, sort, desc, limit), [tree, open, query, sort, desc, limit]);
  const index = shown ? (rows?.files.indexOf(shown) ?? -1) : -1;
  const step = (direction: 1 | -1) => {
    if (!rows || index < 0 || !rows.files.length) return;
    setShown(rows.files[(index + direction + rows.files.length) % rows.files.length]);
    setError('');
  };
  useLayoutEffect(() => {
    if (shown || !list.current || !position.current.path) return;
    list.current.scrollTop = position.current.top;
    Array.from(list.current.querySelectorAll<HTMLButtonElement>('.fv-zip-row'))
      .find((el) => el.title === position.current.path)
      ?.focus({ preventScroll: true });
  }, [shown]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const dialog = scope.current?.closest('dialog');
      if (!dialog?.open || !(e.target instanceof Node) || (e.target !== document.body && !dialog.contains(e.target))) return;
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      if (e.code === 'Escape' && !shown && query) {
        e.preventDefault();
        setQuery('');
        return;
      }
      if (!shown || e.target instanceof HTMLMediaElement) return;
      if (typingTarget(e.target) && !(e.code === 'Escape' && (e.target as Element).matches('.ss-grid-input'))) return;
      if (e.code === 'Escape') {
        e.preventDefault();
        setShown(null);
      }
      if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        e.preventDefault();
        step(e.code === 'ArrowLeft' ? -1 : 1);
      }
    };
    // Bubble after the inner stage has handled search, grid movement or an editor.
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });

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

  const save = async (n: ZipFileNode) => {
    if (saving) return;
    setSaving(true);
    setError('');
    const ctl = (reader.current = new AbortController());
    try {
      const data = await unpack(await getZip(), n.entry, ctl.signal);
      const a = document.createElement('a');
      a.download = baseName(n.path);
      // A downloaded active document must never acquire the board's origin.
      a.href = 'data:application/octet-stream;base64,' + base64(data);
      a.click();
    } catch (e) {
      if (!ctl.signal.aborted) setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const show = (n: ZipFileNode) => {
    setError('');
    const reason = cannotOpen(n.entry);
    if (reason) {
      setError(reason);
      return;
    }
    if (innerView(n.entry) === 'none') {
      void save(n);
      return;
    }
    position.current = { top: list.current?.scrollTop ?? 0, path: n.path };
    setShown(n);
  };
  if (shown)
    return (
      <div ref={scope} className="zip-scope">
        <ZipInner
          key={shown.path}
          archiveFile={file}
          itemId={itemId}
          readOnly={readOnly}
          node={shown}
          getZip={getZip}
          onBack={() => setShown(null)}
          index={index}
          count={rows.files.length}
          step={step}
          onSave={() => save(shown)}
          saving={saving}
          error={error}
        />
      </div>
    );

  const titles = { name: 'Имя', size: 'Размер', packed: 'Сжато', mtime: 'Изменён' };
  const changeSort = (by: ZipSort) => {
    setDesc(by === sort && !desc);
    setSort(by);
  };
  return (
    <div ref={scope} className={`fv-fill fv-office fv-zip${touch ? ' touch' : ''}`}>
      <div className="fv-zip-card">
        {tree.files > 0 && <div className="fv-zip-sum">{zipSummary(tree, arch.index.entries)}</div>}
        <div className="zip-actions">
          <input
            type="search"
            aria-label="Поиск по архиву"
            placeholder="Найти в архиве"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(ZIP_ROWS_MAX);
            }}
          />
          <button
            className="btn ghost"
            onClick={() => {
              setQuery('');
              setOpen(initialOpen(tree, Infinity));
            }}
          >
            Развернуть всё
          </button>
          <button
            className="btn ghost"
            onClick={() => {
              setQuery('');
              setOpen(new Set());
            }}
          >
            Свернуть всё
          </button>
          {touch && (
            <select aria-label="Сортировка" value={sort} onChange={(e) => changeSort(e.target.value as ZipSort)}>
              {Object.entries(titles).map(([k, v]) => (
                <option value={k} key={k}>
                  {v}
                </option>
              ))}
            </select>
          )}
          {touch && (
            <button className="btn ghost" aria-label="Порядок" onClick={() => setDesc(!desc)}>
              {desc ? '↓' : '↑'}
            </button>
          )}
        </div>
        {error && (
          <div className="fv-bar err" role="alert">
            {error}
          </div>
        )}
        {tree.files === 0 ? (
          <div className="fv-zip-empty fv-note">В архиве нет файлов</div>
        ) : (
          <div ref={list} className="fv-scroll fv-zip-scroll">
            {!touch && (
              <div className="fv-zip-row fv-zip-cols">
                {(Object.keys(titles) as ZipSort[]).map((k) => (
                  <button key={k} onClick={() => changeSort(k)}>
                    {titles[k]} {sort === k && (desc ? '▼' : '▲')}
                  </button>
                ))}
              </div>
            )}
            {!rows.rows.length && <div className="fv-zip-empty fv-note">Ничего не найдено</div>}
            <ul className="fv-zip-list" role="list">
              {rows.rows.map((n) => (
                <ZipRow
                  key={`${n.kind}:${n.path}`}
                  node={n}
                  open={n.kind === 'dir' && open.has(n.path)}
                  touch={touch}
                  onToggle={toggle}
                  onOpen={show}
                  query={query.trim()}
                  onSave={save}
                  saving={saving}
                />
              ))}
            </ul>
            {rows.more > 0 && (
              <button className="btn ghost" onClick={() => setLimit(limit + ZIP_ROWS_MAX)}>
                Показать ещё {Math.min(rows.more, ZIP_ROWS_MAX)}
              </button>
            )}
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
  query,
  onSave,
  saving,
}: {
  query: string;
  onSave(n: ZipFileNode): void;
  saving: boolean;
  node: ZipNode;
  open: boolean;
  touch: boolean;
  onToggle(path: string): void;
  onOpen(n: ZipFileNode): void;
}) {
  const label = query ? node.path : node.name;
  const hit = query ? label.toLowerCase().indexOf(query.toLowerCase()) : -1;
  const isDir = node.kind === 'dir';
  const e = node.entry;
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
        style={{ paddingLeft: `${12 + (query ? 0 : Math.min(node.depth, 6)) * (touch ? 16 : 20)}px` }}
        aria-expanded={isDir ? open : undefined}
        title={node.path}
        onClick={() => (node.kind === 'dir' ? onToggle(node.path) : onOpen(node))}
      >
        <span className="fv-zip-name">
          <span className="fv-zip-chev">{isDir ? open ? <IcChevronDown size={14} /> : <IcChevronRight size={14} /> : null}</span>
          <span className="fv-zip-ic">{rowIcon(node, open)}</span>
          <span className="fv-zip-label">
            {hit < 0 ? (
              label
            ) : (
              <>
                {label.slice(0, hit)}
                <mark>{label.slice(hit, hit + query.length)}</mark>
                {label.slice(hit + query.length)}
              </>
            )}
          </span>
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
      {node.kind === 'file' && (
        <button
          className="btn ghost zip-download"
          aria-label={'Скачать ' + node.name}
          disabled={saving || !!cannotOpen(node.entry)}
          title={cannotOpen(node.entry) ?? 'Скачать'}
          onClick={() => onSave(node)}
        >
          <IcDownload size={16} />
        </button>
      )}
    </li>
  );
}

/** A file inside, shown: a bar «К списку · name · Скачать этот файл» over its view. */
function ZipInner({
  archiveFile,
  itemId,
  readOnly,
  node,
  getZip,
  onBack,
  index,
  count,
  step,
  onSave,
  saving,
  error,
}: {
  archiveFile: ChatFile;
  itemId?: string;
  readOnly?: boolean;
  node: ZipFileNode;
  getZip(): Promise<JSZip>;
  onBack(): void;
  index: number;
  count: number;
  step(direction: 1 | -1): void;
  onSave(): void;
  saving: boolean;
  error: string;
}) {
  const { sessionId } = useChatEnv();
  const viewer = useViewer();
  const { touch } = viewer;
  const start = useRef<{ x: number; y: number } | null>(null);
  const e = node.entry;
  const view = innerView(e);
  const [got, setGot] = useState<{ url: string; html?: string }>();
  const [err, setErr] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [innerFail, setInnerFail] = useState<{ why: string; retryable: boolean } | null>(null);
  const [reloading, setReloading] = useState(false);
  const recoverCtl = useRef<AbortController | null>(null);
  useEffect(() => () => recoverCtl.current?.abort(), []);

  const reopen = useMemo<ViewerReopenSnapshot | undefined>(
    () => (!readOnly && sessionId && archiveFile.path ? { sessionId, filePath: archiveFile.path, itemId, zipEntry: node.path } : undefined),
    [readOnly, sessionId, archiveFile.path, itemId, node.path],
  );
  const importer = INNER_IMPORTERS[view];
  const loaded = useLazyStage(got ? importer : undefined, { attempt, reopen, local: readOnly });

  const onInnerFail = useCallback(
    (why?: string, opts?: StageFailOptions) => {
      if (opts?.chunk) {
        recoverCtl.current?.abort();
        const ctl = (recoverCtl.current = new AbortController());
        void recoverChunkFailure(opts.error ?? new Error('Loading chunk failed'), {
          reopen,
          local: readOnly,
          signal: ctl.signal,
          fallbackMessage: why || undefined,
        }).then((outcome) => {
          if (ctl.signal.aborted) return;
          if (outcome.kind === 'reloading') setReloading(true);
          else setInnerFail({ why: outcome.why, retryable: outcome.retryable });
        });
        return;
      }
      setInnerFail({ why: why ?? '', retryable: opts?.retryable === true });
    },
    [reopen, readOnly],
  );

  const onRetry = useCallback(() => {
    recoverCtl.current?.abort();
    setReloading(false);
    setInnerFail(null);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    let url = '';
    void (async () => {
      try {
        const data = await unpack(await getZip(), e, ctl.signal);
        ctl.signal.throwIfAborted();
        if (view === 'html') {
          const decoded = decodeText(data);
          if (!decoded) throw new Error('Страница не читается');
          setGot({ url: '', html: preparePageHtml(decoded.text) });
          return;
        }
        let type = view === 'pdf' ? 'application/pdf' : 'application/octet-stream';
        if (view === 'image') {
          const plan = imagePlan(data.subarray(0, 2048));
          if (plan.kind === 'data') return setGot({ url: svgDataUrl(data) });
          if (plan.type === 'application/octet-stream' || extOf(node.name) === 'svg') throw new Error('Картинка не читается');
          type = plan.type;
        }
        if (view === 'video' || view === 'audio') {
          const media: Record<string, string> = {
            mp3: 'audio/mpeg',
            m4a: 'audio/mp4',
            mov: 'video/quicktime',
            m4v: 'video/mp4',
            ogv: 'video/ogg',
            opus: 'audio/ogg',
            mkv: 'video/x-matroska',
          };
          type = media[extOf(node.name)] ?? view + '/' + extOf(node.name);
        }
        url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
        setGot({ url });
      } catch (x) {
        if (!ctl.signal.aborted) setErr(x instanceof Error && /[а-яё]/i.test(x.message) ? x.message : 'Файл не распаковался');
      }
    })();
    return () => {
      ctl.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [e, getZip, node.name, view]);

  const innerFile: ChatFile = { path: '', name: node.name, size: e.size, kind: view === 'pdf' ? 'pdf' : 'doc' };
  let body: ReactNode;
  if (reloading || (got && importer && loaded.status === 'reloading')) {
    body = (
      <div className="fv-wait fv-office-wait">
        <IcSpinner size={16} className="spin" />
        Обновляю доску…
      </div>
    );
  } else if (err || innerFail !== null) {
    body = (
      <div className="fv-zip-msg fv-note">
        <span>{err || innerFail?.why || 'этот файл здесь не показывается'}</span>
        {!err && innerFail?.retryable && (
          <button type="button" className="btn sm" onClick={onRetry}>
            <IcRetry size={16} />
            Повторить
          </button>
        )}
      </div>
    );
  } else if (view === 'none') body = <div className="fv-zip-msg fv-note">Такой файл здесь не показывается — его можно скачать</div>;
  else if (!got)
    body = (
      <div className="fv-wait fv-office-wait">
        <IcSpinner size={16} className="spin" />
        Распаковываю…
      </div>
    );
  else if (view === 'html')
    body = (
      <iframe
        title={node.name}
        srcDoc={got.html}
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
      />
    );
  else if (view === 'audio') body = <audio controls src={got.url} />;
  else if (view === 'video') body = <video controls playsInline src={got.url} />;
  else if (importer) {
    if (loaded.status === 'loading') {
      body = (
        <div className="fv-wait fv-office-wait">
          <IcSpinner size={16} className="spin" />
          Открываю…
        </div>
      );
    } else if (loaded.status === 'failed') {
      body = (
        <div className="fv-zip-msg fv-note">
          <span>{loaded.why || 'этот файл здесь не показывается'}</span>
          {loaded.retryable && (
            <button type="button" className="btn sm" onClick={onRetry}>
              <IcRetry size={16} />
              Повторить
            </button>
          )}
        </div>
      );
    } else if (loaded.status === 'ready') {
      const Inner = loaded.Component;
      body = (
        <div className="fv-zip-stage">
          <StageGuard key={attempt} onFail={onInnerFail}>
            <Inner readOnly file={innerFile} url={got.url} onFail={onInnerFail} />
          </StageGuard>
        </div>
      );
    }
  }

  return (
    <div className={`fv-fill fv-office fv-zip fv-zip-open${touch ? ' touch' : ''}`}>
      <div className="fv-zip-bar">
        <button type="button" className="btn ghost fv-zip-back" onClick={onBack} title="К списку архива (Esc)">
          <IcArrowLeft size={16} />
          <span>К списку</span>
        </button>
        {count > 1 && (
          <>
            <button className="btn ghost icon" aria-label="Предыдущий в архиве" onClick={() => step(-1)}>
              <IcChevronLeft size={16} />
            </button>
            <span className="fv-note">
              {index + 1} / {count}
            </span>
            <button className="btn ghost icon" aria-label="Следующий в архиве" onClick={() => step(1)}>
              <IcChevronRight size={16} />
            </button>
          </>
        )}
        <span className="fv-zip-path" title={e.path}>
          {e.path}
        </span>
        <span className="fv-zip-bar-size">{bytesWord(e.size)}</span>
        <button
          type="button"
          className="btn ghost fv-zip-save"
          onClick={onSave}
          disabled={saving}
          aria-label="Скачать этот файл"
          aria-busy={saving || undefined}
          title={`Скачать ${baseName(e.path)}`}
        >
          {saving ? <IcSpinner size={16} className="spin" /> : <IcDownload size={16} />}
          <span>Скачать этот файл</span>
        </button>
      </div>
      {error && (
        <div role="alert" className="fv-bar err">
          {error}
        </div>
      )}
      <div
        className="fv-zip-body"
        onTouchStart={(ev) => {
          const t = ev.touches[0];
          const target = ev.target as HTMLElement;
          const scroll = target.closest('.fv-scroll');
          start.current =
            ev.touches.length === 1 &&
            view !== 'image' &&
            !typingTarget(target) &&
            !target.closest('video,audio,button,.fv-img') &&
            (!scroll || scroll.scrollWidth <= scroll.clientWidth)
              ? { x: t.clientX, y: t.clientY }
              : null;
        }}
        onTouchEnd={(ev) => {
          if (!start.current) return;
          const t = ev.changedTouches[0],
            dx = t.clientX - start.current.x;
          if (Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(t.clientY - start.current.y)) step(dx > 0 ? -1 : 1);
          start.current = null;
        }}
      >
        <ViewerContext.Provider value={{ ...viewer, swipe: step, close: onBack }}>{body}</ViewerContext.Provider>
      </div>
    </div>
  );
}
