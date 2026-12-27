/**
 * The files Claude named in its text (T-206, ui/design/chat-files.md) or sent with SendUserFile (T-221: under the call's
 * row): a row of buttons under the text — a picture's own thumbnail or the icon of its kind, the name, «Таблица · 24 КБ».
 * A press opens the file over the chat in the viewer of its format (T-309, `fileFormat`): a picture zoomed by the fingers
 * and the wheel, a PDF, a Word document, slides, a workbook or a csv as a sheet (edited), a text or code (edited), a
 * SQLite base, an archive, a video, a sound, an html page (T-299: sandboxed srcDoc inside the board so isolated PWAs
 * never hit `unpaired`); ← → to the next one of the same text. What the viewer does not draw (an old .doc, a file too
 * big for the page) — its program on the PC, a cookie-safe download on a device. The bytes come from the server
 * (`ChatActions.fileUrl`), the PC and the devices alike.
 */
import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type LazyExoticComponent, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { ChatFile, ChatFileKind } from '@shared/api';
import { CHAT_FILE_FORMAT_LABEL, CHAT_FILE_KIND_LABEL } from '@shared/labels';
import type { ChatActions } from '../../chat/types';
import { IcArchive, IcChevronLeft, IcChevronRight, IcClose, IcDatabase, IcDownload, IcExpand, IcFile, IcGlobe, IcImage, IcMinus, IcMusic, IcPlus, IcSlides, IcSpinner, IcTable, IcVideo, type IconProps } from '../../icons2';
import { isDevice, useAccess } from '../../remote/access';
import { useChatEnv } from './env';
import { FILE_ACTION_HINT, fileAction, fileFormat, fileSizeWords, nameParts, opensInProgram, shouldBlobDownload, type FileAction, type FileFormat } from './fileview';
import { preparePageHtml } from './viewer/pagezoom';
import ImageStage from './viewer/ImageStage';
import { StageGuard, type StageProps } from './viewer/stage';
import { ViewerContext, typingTarget, useNoPageZoom, type ViewerApi, type ZoomControls } from './viewer/useZoom';

/** Refresh the pre-fetched external-tab ticket before the 5-minute server TTL expires while viewing an HTML page. */
const TICKET_REFRESH_MS = 4 * 60_000;

/** Triggers a native download from a local URL or ticketed server URL. */
function triggerAnchorDownload(href: string, name: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** Downloads a file inside the PWA cookie jar (same-origin fetch → Blob), falling back to a ticketed URL for large files. */
async function downloadDeviceFile(actions: ChatActions, file: ChatFile, device: boolean, itemId?: string): Promise<void> {
  if (shouldBlobDownload(file, device)) {
    try {
      const res = await fetch(actions.fileUrl(file.path, true, undefined, itemId));
      if (res.ok) {
        const blob = await res.blob();
        const obj = URL.createObjectURL(blob);
        triggerAnchorDownload(obj, file.name);
        setTimeout(() => URL.revokeObjectURL(obj), 60_000);
        return;
      }
      // Server returned an explicit HTTP error (404 disappeared file, 401/403 denied): never save JSON error as the file
      if (res.status >= 400) return;
    } catch {
      /* fall through to ticketed download */
    }
  }
  const ticket = device ? await actions.fileTicket(file.path, itemId) : null;
  if (device && !ticket) return;
  triggerAnchorDownload(actions.fileUrl(file.path, true, ticket ?? undefined, itemId), file.name);
}

/**
 * Opens a file in a new browser tab from a paired device without losing PWA auth (T-299): opens a blank tab
 * synchronously while user activation is fresh (Safari blocks `window.open` after `await`), fetches a short-lived
 * single-file ticket, and navigates the tab to the ticketed URL. Falls back to same-window navigation if a standalone
 * PWA refused the blank popup.
 */
async function openDeviceTab(actions: ChatActions, file: ChatFile, itemId?: string): Promise<void> {
  const tab = window.open('', '_blank');
  const ticket = await actions.fileTicket(file.path, itemId);
  if (!ticket) {
    try {
      tab?.close();
    } catch {
      /* cross-context */
    }
    return;
  }
  const url = actions.fileUrl(file.path, false, ticket, itemId);
  if (tab && !tab.closed) {
    try {
      tab.opener = null;
    } catch {
      /* cross-context */
    }
    tab.location.replace(url);
    return;
  }
  window.location.assign(url);
}

const KIND_ICON: Record<ChatFileKind, (p: IconProps) => ReactElement> = {
  image: IcImage,
  video: IcVideo,
  audio: IcMusic,
  table: IcTable,
  doc: IcFile,
  pdf: IcFile,
  page: IcGlobe,
  file: IcFile,
};

/** A format whose face is not its kind's: a presentation among documents, a base, an archive (T-309). */
const FORMAT_ICON: Partial<Record<FileFormat, (p: IconProps) => ReactElement>> = {
  pptx: IcSlides,
  sqlite: IcDatabase,
  zip: IcArchive,
};

/** The second line of a file's button: its kind («Таблица»), a sent file of no kind — its format («Текст», «База данных»), else «Файл». */
function kindWords(file: ChatFile): string {
  if (file.kind !== 'file') return CHAT_FILE_KIND_LABEL[file.kind];
  return CHAT_FILE_FORMAT_LABEL[fileFormat(file) ?? ''] ?? CHAT_FILE_KIND_LABEL.file;
}

export const ChatFiles = memo(function ChatFiles({ files, itemId, className = '' }: { files: readonly ChatFile[]; itemId?: string; className?: string }) {
  const device = useAccess(isDevice);
  const [shown, setShown] = useState<number | null>(null);
  const viewable = files.filter((f) => !!f.path && fileAction(f, device) === 'view');
  return (
    <div className={className ? `cf-row ${className}` : 'cf-row'}>
      {files.map((f, i) =>
        f.path ? (
          <FileButton key={f.path} file={f} itemId={itemId} action={fileAction(f, device)} onView={() => setShown(viewable.indexOf(f))} />
        ) : (
          <PendingFileCard key={`${f.name}:${i}`} file={f} />
        ),
      )}
      {/* in <body>, not in the entry: an entry of the feed is `content-visibility: auto` (FeedList), the window is not its part */}
      {shown !== null && viewable.length > 0 && createPortal(<FileViewer files={viewable} itemId={itemId} index={Math.min(shown, viewable.length - 1)} onIndex={setShown} onClose={() => setShown(null)} />, document.body)}
    </div>
  );
});

/** Optimistic in-flight file card shown in `LocalBubble` before the server echo provides the real disk path (T-405). */
function PendingFileCard({ file }: { file: ChatFile }) {
  const format = fileFormat(file);
  const Icon = (format && FORMAT_ICON[format]) || KIND_ICON[file.kind];
  const { stem, ext } = nameParts(file.name);
  return (
    <div className="cf pending" title={file.name}>
      <span className={`cf-face k-${file.kind}`} aria-hidden="true">
        <Icon size={20} />
      </span>
      <span className="cf-text">
        <span className="cf-name">
          <span className="cf-stem">{stem}</span>
          {ext && <span className="cf-ext">{ext}</span>}
        </span>
        <span className="cf-meta">
          {kindWords(file)} · {fileSizeWords(file.size)}
        </span>
      </span>
    </div>
  );
}

/** The face of a file: a picture's thumbnail (its icon while it loads or when it does not), otherwise the icon of its kind. */
function FileFace({ file, itemId, busy }: { file: ChatFile; itemId?: string; busy: boolean }) {
  const { actions } = useChatEnv();
  const [broken, setBroken] = useState(false);
  const format = fileFormat(file);
  const Icon = (format && FORMAT_ICON[format]) || KIND_ICON[file.kind];
  return (
    <span className={`cf-face k-${file.kind}`}>
      {busy ? <IcSpinner size={16} className="spin" /> : <Icon size={20} />}
      {file.kind === 'image' && !broken && !busy && <img src={actions.fileUrl(file.path, false, undefined, itemId)} alt="" loading="lazy" draggable={false} onError={() => setBroken(true)} />}
    </span>
  );
}

function FileButton({ file, itemId, action, onView }: { file: ChatFile; itemId?: string; action: FileAction; onView: () => void }) {
  const { actions } = useChatEnv();
  const device = useAccess(isDevice);
  const [busy, setBusy] = useState(false);
  const { stem, ext } = nameParts(file.name);
  const body = (
    <>
      <FileFace file={file} itemId={itemId} busy={busy} />
      <span className="cf-text">
        <span className="cf-name">
          <span className="cf-stem">{stem}</span>
          {ext && <span className="cf-ext">{ext}</span>}
        </span>
        <span className="cf-meta">
          {kindWords(file)} · {fileSizeWords(file.size)}
        </span>
      </span>
    </>
  );
  const title = `${file.name} — ${FILE_ACTION_HINT[action].toLowerCase()}`;
  if (action === 'tab' && !device)
    return (
      <a className="cf" href={actions.fileUrl(file.path, false, undefined, itemId)} target="_blank" rel="noopener noreferrer" title={title}>
        {body}
      </a>
    );
  if (action === 'download' && !device)
    return (
      <a className="cf" href={actions.fileUrl(file.path, true, undefined, itemId)} download={file.name} title={title}>
        {body}
      </a>
    );
  const press = () => {
    if (action === 'view') return onView();
    if (busy) return;
    setBusy(true);
    const work = action === 'tab' ? openDeviceTab(actions, file, itemId) : action === 'download' ? downloadDeviceFile(actions, file, device, itemId) : actions.openFile(file.path, itemId);
    void work.finally(() => setBusy(false));
  };
  return (
    <button type="button" className="cf" onClick={press} title={title} aria-busy={busy || undefined}>
      {body}
    </button>
  );
}

/**
 * Files of one text over everything: a modal <dialog> (the chat behind is inert; Back on a phone closes it), as a
 * picture of a task (ui/design/task-images.md). The head — the name, «1 / 3», the stage's own buttons (save, edit…),
 * «− 100 % +» of the stage's zoom (a mouse; a finger pinches), «В программе» (a workbook or a document on the PC),
 * «Новая вкладка» (a page, a PDF), «Скачать», ×; ← → and the side buttons to the next file, unless a video or a sound has
 * the keys (they seek there) or the stage is a document (its arrows stay in the head so they never cover its controls).
 * While it is open the page itself never zooms (T-309): Ctrl + the wheel, a pinch, Ctrl + / − / 0 zoom the file.
 */
export function FileViewer({
  files,
  itemId,
  index,
  onIndex,
  onClose,
  local = false,
}: {
  files: readonly ChatFile[];
  itemId?: string;
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** Preview-only mode for unsent local composer files whose `file.path` is a `blob:` URL (T-405). */
  local?: boolean;
}) {
  const { actions, touch } = useChatEnv();
  const device = useAccess(isDevice);
  const ref = useRef<HTMLDialogElement>(null);
  const many = files.length > 1;
  const f = files[index];
  const format = fileFormat(f) ?? 'unknown';
  const isPage = format === 'html';
  const docLike = !SIDE_ARROW_FORMATS.has(format);
  const headArrows = many && (touch || docLike);
  const [saving, setSaving] = useState(false);
  const [tabTicket, setTabTicket] = useState<string | null>(null);
  const [tools, setTools] = useState<HTMLElement | null>(null);
  const [zoom, setZoomState] = useState<ZoomControls | null>(null);
  const zoomRef = useRef<ZoomControls | null>(null);
  zoomRef.current = zoom;
  const go = (step: number) => onIndex((index + step + files.length) % files.length);
  const goRef = useRef(go);
  goRef.current = go;
  const close = useCallback(() => ref.current?.close(), []);
  const viewerApi = useMemo<ViewerApi>(() => ({ tools, setZoom: setZoomState, swipe: (dir) => goRef.current(dir), touch, close }), [tools, touch, close]);
  useNoPageZoom(zoomRef);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    d?.focus();
  }, []);
  useEffect(() => {
    if (!many) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.target instanceof HTMLMediaElement) return; // the player seeks with them
      if (docLike || typingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return; // a document scrolls, a field moves its caret
      e.preventDefault();
      goRef.current(e.key === 'ArrowLeft' ? -1 : 1);
    };
    const d = ref.current;
    d?.addEventListener('keydown', onKey);
    return () => d?.removeEventListener('keydown', onKey);
  }, [many, docLike]);
  // pre-fetch a short-lived single-file ticket for «Новая вкладка» on a paired device so the link stays synchronous
  // (Safari / iOS standalone PWA never blocks a native <a target="_blank"> tap)
  const tabbed = !local && (isPage || format === 'pdf');
  useEffect(() => {
    setTabTicket(null);
    if (local || !device || !tabbed) return;
    let alive = true;
    const load = () => {
      void actions.fileTicket(f.path, itemId).then((t) => {
        if (alive && t) setTabTicket(t);
      });
    };
    load();
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, TICKET_REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [actions, device, tabbed, local, f.path, itemId]);

  const onSave = () => {
    if (saving) return;
    setSaving(true);
    void downloadDeviceFile(actions, f, device, itemId).finally(() => setSaving(false));
  };

  return (
    <dialog
      ref={ref}
      className={`pic-view file-view fv-f-${format}${touch ? ' touch' : ''}${isPage ? ' fv-page-mode' : ''}${docLike ? ' fv-doc-mode' : ''}`}
      tabIndex={-1}
      aria-label={many ? `${f.name}, ${index + 1} из ${files.length}` : f.name}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('pv-stage')) ref.current?.close();
      }}
    >
      <div className="pv-head">
        <span className="fv-name" title={f.name}>
          {f.name}
        </span>
        {many && (
          <span className="pv-count">
            {index + 1} / {files.length}
          </span>
        )}
        <span className="spacer" />
        {/* the stage's own buttons: save, edit, the mode of a note… (StageTools portals into it) */}
        <span className="fv-tools" ref={setTools} />
        {zoom && !touch && (
          <span className="fv-zoom" role="group" aria-label="Масштаб">
            <button type="button" className="btn icon ghost" onClick={() => zoom.zoomOut()} title="Уменьшить (Ctrl −)" aria-label="Уменьшить">
              <IcMinus size={16} />
            </button>
            <button type="button" className="btn ghost fv-zoom-pct" onClick={() => zoom.reset()} title="Исходный размер (Ctrl 0)">
              {zoom.percent} %
            </button>
            <button type="button" className="btn icon ghost" onClick={() => zoom.zoomIn()} title="Увеличить (Ctrl +)" aria-label="Увеличить">
              <IcPlus size={16} />
            </button>
          </span>
        )}
        {/* a finger or a document: the arrows in the head — at the sides they would cover a page's controls, a table's first column or a video's edges */}
        {headArrows && (
          <>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(-1)} aria-label="Предыдущий файл">
              <IcChevronLeft />
            </button>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(1)} aria-label="Следующий файл">
              <IcChevronRight />
            </button>
          </>
        )}
        {!local && opensInProgram(f, device) && (
          <button type="button" className="btn ghost fv-save" onClick={() => void actions.openFile(f.path, itemId)} title={`Открыть ${f.name} в программе компьютера`} aria-label="Открыть в программе">
            <IcExpand size={16} />
            <span className="fv-save-word">В программе</span>
          </button>
        )}
        {tabbed &&
          (!device || tabTicket ? (
            <a
              className="btn ghost fv-save"
              href={actions.fileUrl(f.path, false, tabTicket ?? undefined, itemId)}
              target="_blank"
              rel="noopener noreferrer"
              title={`Открыть ${f.name} в новой вкладке`}
              aria-label="Открыть в новой вкладке"
            >
              <IcGlobe size={16} />
              <span className="fv-save-word">Новая вкладка</span>
            </a>
          ) : (
            <button
              type="button"
              className="btn ghost fv-save"
              onClick={() => void openDeviceTab(actions, f, itemId)}
              title={`Открыть ${f.name} в новой вкладке`}
              aria-label="Открыть в новой вкладке"
            >
              <IcGlobe size={16} />
              <span className="fv-save-word">Новая вкладка</span>
            </button>
          ))}
        {!local &&
          (device ? (
            <button
              type="button"
              className="btn ghost fv-save"
              onClick={onSave}
              aria-busy={saving || undefined}
              title={`Скачать ${f.name} · ${fileSizeWords(f.size)}`}
              aria-label="Скачать"
            >
              {saving ? <IcSpinner size={16} className="spin" /> : <IcDownload size={16} />}
              <span className="fv-save-word">Скачать</span>
            </button>
          ) : (
            <a className="btn ghost fv-save" href={actions.fileUrl(f.path, true, undefined, itemId)} download={f.name} title={`Скачать ${f.name} · ${fileSizeWords(f.size)}`} aria-label="Скачать">
              <IcDownload size={16} />
              <span className="fv-save-word">Скачать</span>
            </a>
          ))}
        <button type="button" className="btn icon ghost pv-btn" onClick={() => ref.current?.close()} title="Закрыть (Esc)" aria-label="Закрыть">
          <IcClose />
        </button>
      </div>
      <div className="pv-stage">
        {many && !headArrows && (
          <button type="button" className="btn icon ghost pv-btn pv-prev" onClick={() => go(-1)} title="Предыдущий (←)" aria-label="Предыдущий файл">
            <IcChevronLeft />
          </button>
        )}
        <ViewerContext.Provider value={viewerApi}>
          <FileStage key={f.path} file={f} itemId={itemId} format={format} local={local} />
        </ViewerContext.Provider>
        {many && !headArrows && (
          <button type="button" className="btn icon ghost pv-btn pv-next" onClick={() => go(1)} title="Следующий (→)" aria-label="Следующий файл">
            <IcChevronRight />
          </button>
        )}
      </div>
    </dialog>
  );
}

/** Formats whose stage leaves room at the sides for the arrows: a picture, a video, a sound (the rest fill the stage). */
const SIDE_ARROW_FORMATS: ReadonlySet<FileFormat> = new Set(['image', 'video', 'audio']);

/** The stages of the formats, each loaded when a file of it is opened first (pdf.js, SheetJS, docx-preview stay out of the board's bundle). */
const STAGES: Partial<Record<FileFormat, LazyExoticComponent<ComponentType<StageProps>>>> = {
  pdf: lazy(() => import('./viewer/PdfStage')),
  docx: lazy(() => import('./viewer/DocxStage')),
  pptx: lazy(() => import('./viewer/PptxStage')),
  sheet: lazy(() => import('./viewer/SheetStage')),
  text: lazy(() => import('./viewer/TextStage')),
  markdown: lazy(() => import('./viewer/TextStage')),
  unknown: lazy(() => import('./viewer/TextStage')),
  sqlite: lazy(() => import('./viewer/DbStage')),
  zip: lazy(() => import('./viewer/ZipStage')),
};

/** The file itself on the stage; one that does not open (gone from the disk, a kind the browser does not play) — why, and «Скачать». */
function FileStage({ file, itemId, format, local = false }: { file: ChatFile; itemId?: string; format: FileFormat; local?: boolean }) {
  const { actions } = useChatEnv();
  const [failed, setFailed] = useState<string | null>(null);
  const onFail = useCallback((why?: string) => setFailed(why ?? ''), []);
  const url = local ? file.path : actions.fileUrl(file.path, false, undefined, itemId);
  if (failed !== null) return <StageFail file={file} itemId={itemId} why={failed} local={local} />;
  if (local && format === 'sqlite') return <StageFail file={file} itemId={itemId} why="базу SQLite можно открыть после отправки в чат" local />;
  switch (format) {
    case 'image':
      return <ImageStage file={file} url={url} itemId={itemId} readOnly={local} onFail={onFail} />;
    case 'video':
      return <video className="fv-video" src={url} controls autoPlay playsInline preload="metadata" onError={() => setFailed('')} />;
    case 'audio':
      return (
        <div className="fv-audio">
          <IcMusic size={32} />
          <span className="fv-audio-name">{file.name}</span>
          <audio src={url} controls autoPlay preload="metadata" onError={() => setFailed('')} />
        </div>
      );
    case 'html':
      return <PageStage file={file} url={url} onFail={() => setFailed('')} />;
  }
  const Stage = STAGES[format];
  if (!Stage) return <StageFail file={file} itemId={itemId} why="" local={local} />;
  return (
    <StageGuard onFail={onFail}>
      <Suspense
        fallback={
          <div className="fv-wait">
            <IcSpinner size={16} className="spin" />
            Открываю…
          </div>
        }
      >
        <Stage file={file} url={url} itemId={itemId} readOnly={local} onFail={onFail} />
      </Suspense>
    </StageGuard>
  );
}

/**
 * An HTML page right inside the board (T-299): fetched through the board's own origin (always carries the device cookie
 * in installed iPhone/Android/MacBook PWAs) and mounted in a sandboxed iframe (`srcDoc`, no `allow-same-origin` — same
 * opaque `null` origin as `Content-Security-Policy: sandbox` on the server).
 */
function PageStage({ file, url, onFail }: { file: ChatFile; url: string; onFail: () => void }) {
  const [html, setHtml] = useState<string | null>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  useEffect(() => {
    const ctl = new AbortController();
    fetch(url, { signal: ctl.signal })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(setHtml)
      .catch(() => {
        if (!ctl.signal.aborted) fail.current();
      });
    return () => ctl.abort();
  }, [url]);
  const srcDoc = useMemo(() => (html === null ? null : preparePageHtml(html)), [html]);
  if (srcDoc === null)
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Загружаю страницу…
      </div>
    );
  // T-309/T-394: zoom, about:srcdoc base + history-safe anchors, external popups escape sandbox while the frame stays opaque
  return (
    <iframe
      className="fv-page"
      title={file.name}
      sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
      referrerPolicy="no-referrer"
      srcDoc={srcDoc}
    />
  );
}

/** «Не открылось» with why (the stage's words; none — the file is gone or the browser does not show its kind), «В программе» on the PC, «Скачать». */
function StageFail({ file, itemId, why, local = false }: { file: ChatFile; itemId?: string; why: string; local?: boolean }) {
  const { actions } = useChatEnv();
  const device = useAccess(isDevice);
  const [saving, setSaving] = useState(false);
  return (
    <div className="fv-fail" role="alert">
      <span>
        Не открылось: {why || (local ? 'браузер не показывает этот вид файла, но агент сможет прочитать его после отправки' : 'файла уже нет на диске или браузер не показывает такой вид')}
      </span>
      {!local && opensInProgram(file, device) && (
        <button type="button" className="btn sm" onClick={() => void actions.openFile(file.path, itemId)}>
          <IcExpand size={16} />
          Открыть в программе
        </button>
      )}
      {!local &&
        (device ? (
          <button
            type="button"
            className="btn sm"
            aria-busy={saving || undefined}
            onClick={() => {
              if (saving) return;
              setSaving(true);
              void downloadDeviceFile(actions, file, true, itemId).finally(() => setSaving(false));
            }}
          >
            {saving ? <IcSpinner size={16} className="spin" /> : <IcDownload size={16} />}
            Скачать
          </button>
        ) : (
          <a className="btn sm" href={actions.fileUrl(file.path, true, undefined, itemId)} download={file.name}>
            <IcDownload size={16} />
            Скачать
          </a>
        ))}
    </div>
  );
}
