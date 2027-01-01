import { ROUTES, type HealthResponse } from '@shared/api';
import { stashes, type StashReloadSnapshot } from './chat/stash';
import { drafts } from './chat/store';
import { hasAnyDraft } from './components/chat/viewer/drafts';
import { settingsSaving } from './settings';
import { getState, setState, tabDropped, type DockState } from './store';

const RELOAD_KEY = 'qed.board.reload';
const CHUNK_RELOAD_KEY = 'qed.board.chunk-reload';
const CHUNK_RELOAD_COOLDOWN_MS = 60_000;
const VIEWER_REOPEN_TTL_MS = 45_000;
const CHECK_MS = 30_000;
const guard = new Set<() => boolean>();
let requested = false;
let reloadingGlobal = false;
let beforeReload: (() => void) | undefined;
let pendingViewer: { snapshot: ViewerReopenSnapshot; at: number } | null = null;
// window.setInterval: a number in a browser, whatever Node types a library pulls into the build (jszip does)
let reloadTimer: number | null = null;
let tryReload: (() => void) | null = null;

function ensureReloadTimer(): void {
  if (!requested || reloadTimer !== null || !tryReload) return;
  reloadTimer = window.setInterval(tryReload, 1000);
}

function stopReloadTimer(): void {
  if (reloadTimer === null) return;
  window.clearInterval(reloadTimer);
  reloadTimer = null;
}

export interface ViewerReopenSnapshot {
  sessionId: string;
  filePath: string;
  itemId?: string;
  zipEntry?: string;
}

interface BoardSnapshot {
  root: string | null;
  drafts: ReturnType<typeof drafts.forReload>;
  stashes?: StashReloadSnapshot;
  dock: Pick<DockState, 'active' | 'open' | 'tabs' | 'views'>;
  settingsOpen: boolean;
  settingsTheme: string | null;
  search: string;
  viewer?: ViewerReopenSnapshot;
}

interface ChunkReloadRecord {
  at: number;
  assets: string;
}

export function blockBoardReload(whileUnsaved: () => boolean): void {
  guard.add(whileUnsaved);
}

export function peekViewerReopen(): ViewerReopenSnapshot | null {
  if (!pendingViewer) return null;
  if (Date.now() - pendingViewer.at > VIEWER_REOPEN_TTL_MS) {
    pendingViewer = null;
    return null;
  }
  return pendingViewer.snapshot;
}

export function consumeViewerReopen(match: (s: ViewerReopenSnapshot) => boolean): ViewerReopenSnapshot | null {
  const current = peekViewerReopen();
  if (!current || !match(current)) return null;
  pendingViewer = null;
  return current;
}

export function clearViewerReopen(): void {
  pendingViewer = null;
}

export function restoreBoardReload(): () => void {
  let saved: BoardSnapshot | undefined;
  pendingViewer = null;
  try {
    const data = sessionStorage.getItem(RELOAD_KEY);
    if (data) {
      sessionStorage.removeItem(RELOAD_KEY);
      saved = JSON.parse(data) as BoardSnapshot;
      drafts.restore(saved.drafts);
      if (saved.stashes) stashes.restore(saved.stashes);
      const v = saved.viewer;
      if (v && typeof v.sessionId === 'string' && v.sessionId && typeof v.filePath === 'string' && v.filePath) {
        pendingViewer = {
          snapshot: {
            sessionId: v.sessionId,
            filePath: v.filePath,
            ...(typeof v.itemId === 'string' ? { itemId: v.itemId } : {}),
            ...(typeof v.zipEntry === 'string' ? { zipEntry: v.zipEntry } : {}),
          },
          at: Date.now(),
        };
      }
    }
  } catch {
    saved = undefined;
  }
  return () => {
    const s = getState();
    if (!saved) return;
    const { root, dock, settingsOpen, settingsTheme, search } = saved;
    saved = undefined;
    if (root !== (s.repo?.root ?? null)) {
      pendingViewer = null;
      return;
    }
    const known = new Set(s.sessions.filter((session) => !tabDropped(session)).map((session) => session.session_id));
    const tabs = [...new Set([...dock.tabs.filter((id) => known.has(id)), ...s.dock.tabs])];
    const active = dock.active && tabs.includes(dock.active) ? dock.active : s.dock.active;
    setState({ dock: { ...s.dock, tabs, active, open: dock.open, views: dock.views }, settingsOpen, settingsTheme, search });
  };
}

export function requestBoardReload(onReload?: () => void): void {
  requested = true;
  if (onReload) beforeReload = onReload;
  ensureReloadTimer();
}

/** Vite hashes the entry, preloaded chunks and CSS by content, including builds of the same published version. */
export function boardAssets(doc: Document): string {
  const references = [...doc.querySelectorAll('script[type=module][src], link[rel=modulepreload][href], link[rel=stylesheet][href]')]
    .map((node) => node.getAttribute(node.tagName === 'SCRIPT' ? 'src' : 'href')!)
    .filter((url) => url.startsWith('/assets/'));
  return references.sort().join('\n');
}

function saveBoardSnapshot(viewer?: ViewerReopenSnapshot): boolean {
  const s = getState();
  try {
    const { active, open, tabs, views } = s.dock;
    const savedStashes = stashes.forReload();
    const snapshot: BoardSnapshot = {
      root: s.repo?.root ?? null,
      drafts: drafts.forReload(),
      ...(savedStashes.length ? { stashes: savedStashes } : {}),
      dock: { active, open, tabs, views },
      settingsOpen: s.settingsOpen,
      settingsTheme: s.settingsTheme,
      search: s.search,
      ...(viewer ? { viewer } : {}),
    };
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely reloads the board once after a genuinely missing viewer chunk, saving tabs, drafts, stashes and the opened
 * file so it reopens automatically. Refuses when the server build is stale (never loads new UI over an incompatible
 * server), when unsaved edits or voice recording are active, or when the same build already reloaded recently.
 */
export function reloadForChunk(viewer?: ViewerReopenSnapshot): boolean {
  if (reloadingGlobal) return true;
  const s = getState();
  if (s.conn !== 'open' || s.build?.stale || s.update?.run?.status === 'running' || s.busy.size || s.newTaskOpen || s.editing || s.dropAsk || settingsSaving()) {
    return false;
  }
  if (hasAnyDraft()) return false;
  if (document.querySelector('dialog[open]:not(.settings):not(.file-view), .cmp-voice, [contenteditable=true]:focus') || [...guard].some((f) => f())) {
    return false;
  }
  const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    'input:not([type=hidden], [type=checkbox], [type=radio], [type=range], .search input, .file-view input), textarea:not(.cmp-field, .xterm-helper-textarea, .file-view textarea)',
  );
  if ([...fields].some((field) => field.value && field.getClientRects().length)) return false;

  const current = boardAssets(document);
  try {
    const raw = sessionStorage.getItem(CHUNK_RELOAD_KEY);
    if (raw) {
      const prev = JSON.parse(raw) as Partial<ChunkReloadRecord>;
      if (typeof prev.at === 'number' && Date.now() - prev.at < CHUNK_RELOAD_COOLDOWN_MS && prev.assets === current) {
        return false;
      }
    }
  } catch {
    return false;
  }

  if (!saveBoardSnapshot(viewer)) return false;
  try {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, JSON.stringify({ at: Date.now(), assets: current } satisfies ChunkReloadRecord));
  } catch {
    try {
      sessionStorage.removeItem(RELOAD_KEY);
    } catch {
      /* ignore */
    }
    return false;
  }
  reloadingGlobal = true;
  requested = false;
  stopReloadTimer();
  beforeReload?.();
  location.reload();
  return true;
}

export function watchBoardBuild(): () => void {
  const current = boardAssets(document);
  let pid: number | null = null;
  let checking = false;
  let checkAgain = false;
  let composing = false;
  let lastInput = 0;
  const check = async () => {
    const s = getState();
    if (reloadingGlobal || (pid !== null && document.hidden) || s.conn !== 'open') return;
    if (checking) {
      checkAgain = true;
      return;
    }
    checking = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);
    try {
      const options = { cache: 'no-cache', signal: controller.signal } as const;
      const [health, page] = await Promise.allSettled([
        fetch(ROUTES.health, options).then((r) => r.ok ? r.json() as Promise<HealthResponse> : null),
        current && !s.build?.stale ? fetch('/index.html', options).then((r) => r.ok ? r.text() : '') : '',
      ]);
      if (health.status === 'fulfilled' && health.value?.app === 'qed' && Number.isInteger(health.value.pid)) {
        if (pid !== null && health.value.pid !== pid) requestBoardReload();
        pid = health.value.pid;
      }
      if (page.status === 'fulfilled' && page.value) {
        const installed = boardAssets(new DOMParser().parseFromString(page.value, 'text/html'));
        if (installed && installed !== current) requestBoardReload();
      }
    } finally {
      clearTimeout(timeout);
      checking = false;
      if (checkAgain) {
        checkAgain = false;
        void check();
      }
    }
  };
  const reload = () => {
    if (!requested) {
      stopReloadTimer();
      return;
    }
    if (reloadingGlobal || document.hidden || composing || Date.now() - lastInput < 1000) return;
    const s = getState();
    if (s.conn !== 'open' || s.build?.stale || s.update?.run?.status === 'running' || s.busy.size || s.newTaskOpen || s.editing || s.dropAsk || settingsSaving()) return;
    if (document.querySelector('dialog[open]:not(.settings), .cmp-voice, [contenteditable=true]:focus') || [...guard].some((f) => f())) return;
    const fields = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      'input:not([type=hidden], [type=checkbox], [type=radio], [type=range], .search input), textarea:not(.cmp-field, .xterm-helper-textarea)',
    );
    if ([...fields].some((field) => field.value && field.getClientRects().length)) return;
    if (!saveBoardSnapshot()) return;
    reloadingGlobal = true;
    requested = false;
    stopReloadTimer();
    beforeReload?.();
    location.reload();
  };
  tryReload = reload;
  document.addEventListener('input', () => (lastInput = Date.now()), true);
  document.addEventListener('compositionstart', () => (composing = true), true);
  document.addEventListener('compositionend', () => {
    composing = false;
    lastInput = Date.now();
  }, true);
  document.addEventListener('visibilitychange', () => void check());
  window.addEventListener('focus', () => void check());
  window.setInterval(check, CHECK_MS);
  ensureReloadTimer();
  return () => void check();
}
