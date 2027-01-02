/**
 * The files Claude named in its text (T-206, ui/design/chat-files.md) or sent with SendUserFile (T-221: under the call's
 * row): a row of buttons under the text — a picture's own thumbnail or the icon of its kind, the name, «Таблица · 24 КБ».
 * A press opens the file over the chat in the viewer of its format (T-309, `fileFormat`): a picture zoomed by the fingers
 * and the wheel, a PDF, a Word document, slides, a workbook or a csv as a sheet (edited), a text or code (edited), a
 * SQLite base, an archive, a video, a sound, an html page (T-299: sandboxed srcDoc inside the board so isolated PWAs
 * never hit `unpaired`); Shift + ← → to the next one of the same text. What the viewer does not draw (an old .doc, a file too
 * big for the page) — its program on the PC, a cookie-safe download on a device. The bytes come from the server
 * (`ChatActions.fileUrl`), the PC and the devices alike.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { createPortal } from 'react-dom';
import type { ChatFile, ChatFileKind } from '@shared/api';
import { CHAT_FILE_FORMAT_LABEL, CHAT_FILE_KIND_LABEL } from '@shared/labels';
import { clearViewerReopen, consumeViewerReopen, type ViewerReopenSnapshot } from '../../boardreload';
import type { ChatActions } from '../../chat/types';
import {
  IcArchive,
  IcDatabase,
  IcDownload,
  IcExpand,
  IcFile,
  IcGlobe,
  IcImage,
  IcMusic,
  IcRetry,
  IcSlides,
  IcSpinner,
  IcTable,
  IcVideo,
  type IconProps,
} from '../../icons2';
import { isDevice, useAccess } from '../../remote/access';
import { useChatEnv } from './env';
import {
  FILE_ACTION_HINT,
  fileAction,
  fileFormat,
  fileSizeWords,
  nameParts,
  opensInProgram,
  shouldBlobDownload,
  type FileAction,
  type FileFormat,
} from './fileview';
import { ViewerDialog } from './viewer/ViewerDialog';
import ImageStage from './viewer/ImageStage';
import { recoverChunkFailure, useLazyStage, type StageImporter } from './viewer/lazyStage';
import { StageGuard, type StageFailOptions } from './viewer/stage';
import { downloadUrl } from './viewer/viewerFiles';

/** Refresh the pre-fetched external-tab ticket before the 5-minute server TTL expires while viewing an HTML page. */
const TICKET_REFRESH_MS = 4 * 60_000;

/** Downloads a file inside the PWA cookie jar (same-origin fetch → Blob), falling back to a ticketed URL for large files. */
async function downloadDeviceFile(actions: ChatActions, file: ChatFile, device: boolean, itemId?: string): Promise<void> {
  if (shouldBlobDownload(file, device)) {
    try {
      const res = await fetch(actions.fileUrl(file.path, true, undefined, itemId));
      if (res.ok) {
        const blob = await res.blob();
        const obj = URL.createObjectURL(blob);
        downloadUrl(obj, file.name);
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
  downloadUrl(actions.fileUrl(file.path, true, ticket ?? undefined, itemId), file.name);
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
  const { sessionId } = useChatEnv();
  const device = useAccess(isDevice);
  const [shown, setShown] = useState<number | null>(null);
  const [initialZipEntry, setInitialZipEntry] = useState<string | undefined>(undefined);
  const viewable = useMemo(() => files.filter((f) => !!f.path && fileAction(f, device) === 'view'), [files, device]);

  useEffect(() => {
    if (!sessionId || !viewable.length) return;
    const hit = consumeViewerReopen(
      (s) =>
        s.sessionId === sessionId &&
        (s.itemId === undefined ? itemId === undefined : s.itemId === itemId) &&
        viewable.some((f) => f.path === s.filePath),
    );
    if (!hit) return;
    const idx = viewable.findIndex((f) => f.path === hit.filePath);
    if (idx >= 0) {
      setInitialZipEntry(hit.zipEntry);
      setShown(idx);
    }
  }, [sessionId, itemId, viewable]);

  return (
    <div className={className ? `cf-row ${className}` : 'cf-row'}>
      {files.map((f, i) =>
        f.path ? (
          <FileButton
            key={f.path}
            file={f}
            itemId={itemId}
            action={fileAction(f, device)}
            onView={() => {
              clearViewerReopen();
              setInitialZipEntry(undefined);
              setShown(viewable.indexOf(f));
            }}
          />
        ) : (
          <PendingFileCard key={`${f.name}:${i}`} file={f} />
        ),
      )}
      {/* in <body>, not in the entry: an entry of the feed is `content-visibility: auto` (FeedList), the window is not its part */}
      {shown !== null &&
        viewable.length > 0 &&
        createPortal(
          <FileViewer
            files={viewable}
            itemId={itemId}
            index={Math.min(shown, viewable.length - 1)}
            initialZipEntry={initialZipEntry}
            onIndex={(next) => {
              setInitialZipEntry(undefined);
              setShown(next);
            }}
            onClose={() => {
              clearViewerReopen();
              setInitialZipEntry(undefined);
              setShown(null);
            }}
          />,
          document.body,
        )}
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
      {file.kind === 'image' && !broken && !busy && (
        <img src={actions.fileUrl(file.path, false, undefined, itemId)} alt="" loading="lazy" draggable={false} onError={() => setBroken(true)} />
      )}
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
    const work =
      action === 'tab'
        ? openDeviceTab(actions, file, itemId)
        : action === 'download'
          ? downloadDeviceFile(actions, file, device, itemId)
          : actions.openFile(file.path, itemId);
    void work.finally(() => setBusy(false));
  };
  return (
    <button
      type="button"
      className="cf"
      onClick={(e) => {
        if (action === 'view') e.currentTarget.focus({ preventScroll: true });
        press();
      }}
      title={title}
      aria-busy={busy || undefined}
    >
      {body}
    </button>
  );
}

/** Chat-specific file actions. Local previews never request a ticket or launch a PC program. */
export function FileViewer({
  files,
  itemId,
  index,
  initialZipEntry,
  onIndex,
  onClose,
  local = false,
}: {
  files: readonly ChatFile[];
  itemId?: string;
  index: number;
  initialZipEntry?: string;
  onIndex: (i: number) => void;
  onClose: () => void;
  /** Preview-only mode for unsent local composer files whose `file.path` is a `blob:` URL (T-405). */
  local?: boolean;
}) {
  const { actions, touch } = useChatEnv();
  const device = useAccess(isDevice);
  const f = files[index];
  const format = fileFormat(f) ?? 'unknown';
  const isPage = format === 'html';
  const [saving, setSaving] = useState(false);
  const [tabTicket, setTabTicket] = useState<string | null>(null);
  const url = (file: ChatFile) => (local ? file.path : actions.fileUrl(file.path, false, undefined, itemId));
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
    <ViewerDialog
      name={f.name}
      meta={f.size > 0 ? fileSizeWords(f.size) : undefined}
      index={index}
      count={files.length}
      format={format}
      touch={touch}
      onClose={onClose}
      onIndex={onIndex}
      path={local ? undefined : f.path}
      url={url(f)}
      size={f.size}
      neighbour={(i) => ({ format: fileFormat(files[i]) ?? 'unknown', url: url(files[i]) })}
      download={local ? undefined : onSave}
      actions={
        <>
          {!local && opensInProgram(f, device) && (
            <button
              type="button"
              className="btn ghost fv-save"
              onClick={() => void actions.openFile(f.path, itemId)}
              title={`Открыть ${f.name} в программе компьютера`}
              aria-label="Открыть в программе"
            >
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
        </>
      }
    >
      <FileStage key={f.path} file={f} itemId={itemId} format={format} local={local} initialEntry={format === 'zip' ? initialZipEntry : undefined} />
    </ViewerDialog>
  );
}

/** The stages of the formats, loaded dynamically on first open without `React.lazy` so transient failures never stick (T-437). */
const STAGE_IMPORTERS: Partial<Record<FileFormat, StageImporter>> = {
  video: () => import('./viewer/VideoStage'),
  audio: () => import('./viewer/AudioStage'),
  html: () => import('./viewer/PageStage'),
  pdf: () => import('./viewer/PdfStage'),
  docx: () => import('./viewer/DocxStage'),
  pptx: () => import('./viewer/PptxStage'),
  sheet: () => import('./viewer/SheetStage'),
  text: () => import('./viewer/TextStage'),
  markdown: () => import('./viewer/TextStage'),
  unknown: () => import('./viewer/TextStage'),
  sqlite: () => import('./viewer/DbStage'),
  zip: () => import('./viewer/ZipStage'),
};

/** The file itself on the stage; one that does not open (gone from the disk, a kind the browser does not play) — why, and «Скачать». */
function FileStage({
  file,
  itemId,
  format,
  local = false,
  initialEntry,
}: {
  file: ChatFile;
  itemId?: string;
  format: FileFormat;
  local?: boolean;
  initialEntry?: string;
}) {
  const { actions, sessionId } = useChatEnv();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState<{ why: string; retryable: boolean } | null>(null);
  const [reloading, setReloading] = useState(false);
  const recoverCtl = useRef<AbortController | null>(null);
  useEffect(() => () => recoverCtl.current?.abort(), []);

  const reopen = useMemo<ViewerReopenSnapshot | undefined>(
    () => (!local && sessionId && file.path ? { sessionId, filePath: file.path, itemId } : undefined),
    [local, sessionId, file.path, itemId],
  );
  const importer = format === 'image' || (local && format === 'sqlite') ? undefined : STAGE_IMPORTERS[format];
  const loaded = useLazyStage(importer, { attempt, reopen, local });

  const onFail = useCallback(
    (why?: string, opts?: StageFailOptions) => {
      if (opts?.chunk) {
        recoverCtl.current?.abort();
        const ctl = (recoverCtl.current = new AbortController());
        void recoverChunkFailure(opts.error ?? new Error('Loading chunk failed'), {
          reopen,
          local,
          signal: ctl.signal,
          fallbackMessage: why || undefined,
        }).then((outcome) => {
          if (ctl.signal.aborted) return;
          if (outcome.kind === 'reloading') setReloading(true);
          else setFailed({ why: outcome.why, retryable: outcome.retryable });
        });
        return;
      }
      setFailed({ why: why ?? '', retryable: opts?.retryable === true });
    },
    [reopen, local],
  );

  const onRetry = useCallback(() => {
    recoverCtl.current?.abort();
    setReloading(false);
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);

  const url = local ? file.path : actions.fileUrl(file.path, false, undefined, itemId);
  if (reloading || loaded.status === 'reloading') {
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Обновляю доску…
      </div>
    );
  }
  if (failed !== null) return <StageFail file={file} itemId={itemId} why={failed.why} local={local} onRetry={failed.retryable ? onRetry : undefined} />;
  if (local && format === 'sqlite') return <StageFail file={file} itemId={itemId} why="базу SQLite можно открыть после отправки в чат" local />;
  if (format === 'image') return <ImageStage file={file} url={url} itemId={itemId} readOnly={local} onFail={onFail} />;
  if (!importer) return <StageFail file={file} itemId={itemId} why="" local={local} />;
  if (loaded.status === 'loading') {
    return (
      <div className="fv-wait">
        <IcSpinner size={16} className="spin" />
        Открываю…
      </div>
    );
  }
  if (loaded.status === 'failed') {
    return <StageFail file={file} itemId={itemId} why={loaded.why} local={local} onRetry={loaded.retryable ? onRetry : undefined} />;
  }
  const Stage = loaded.Component;
  return (
    <StageGuard key={attempt} onFail={onFail}>
      <Stage file={file} url={url} itemId={itemId} readOnly={local} initialEntry={initialEntry} onFail={onFail} />
    </StageGuard>
  );
}

/** «Не открылось» with why (the stage's words; none — the file is gone or the browser does not show its kind), «Повторить», «В программе» on the PC, «Скачать». */
function StageFail({
  file,
  itemId,
  why,
  local = false,
  onRetry,
}: {
  file: ChatFile;
  itemId?: string;
  why: string;
  local?: boolean;
  onRetry?: () => void;
}) {
  const { actions } = useChatEnv();
  const device = useAccess(isDevice);
  const [saving, setSaving] = useState(false);
  return (
    <div className="fv-fail" role="alert">
      <span>
        Не открылось:{' '}
        {why ||
          (local
            ? 'браузер не показывает этот вид файла, но агент сможет прочитать его после отправки'
            : 'файла уже нет на диске или браузер не показывает такой вид')}
      </span>
      {onRetry && (
        <button type="button" className="btn sm" onClick={onRetry}>
          <IcRetry size={16} />
          Повторить
        </button>
      )}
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
