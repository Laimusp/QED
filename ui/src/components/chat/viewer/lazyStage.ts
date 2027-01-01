/**
 * Resilient dynamic-import loader for viewer stages and libraries (T-437):
 * - Never caches rejected `import()` promises (unlike `React.lazy`, where a 1-second mobile drop permanently breaks a
 *   format until manual F5).
 * - Retries transient chunk/network errors with short abortable backoff and repairs failed Vite CSS preload `<link>` tags.
 * - On persistent chunk failure, probes server health: offline/unreachable stays retryable without reloading, stale server
 *   never loads new UI over an old server, and a genuinely missing chunk triggers one guarded board reload that reopens
 *   the file automatically.
 */
import { useEffect, useState, type ComponentType } from 'react';
import { ROUTES, type HealthResponse } from '@shared/api';
import { reloadForChunk, type ViewerReopenSnapshot } from '../../../boardreload';
import { getState } from '../../../store';
import type { StageProps } from './stage';

const CHUNK_ERR_RE =
  /dynamically imported module|importing a module script failed|unable to preload css|loading (?:css )?chunk|chunkloaderror/i;
const NETWORK_ERR_RE = /failed to fetch|load failed|networkerror|network error|err_network|err_internet/i;
const PRELOAD_CSS_RE = /unable to preload css for\s+(\S+)/i;

export const DEFAULT_IMPORT_RETRY_DELAYS = [300, 900] as const;
const HEALTH_PROBE_MS = 4_000;

function errorText(e: unknown): { name: string; message: string } {
  if (e instanceof Error) return { name: e.name, message: e.message };
  if (typeof e === 'object' && e !== null) {
    const o = e as { name?: unknown; message?: unknown };
    return { name: typeof o.name === 'string' ? o.name : '', message: typeof o.message === 'string' ? o.message : String(e) };
  }
  return { name: '', message: String(e) };
}

/** True when an error comes from a missing/failed lazy JS or CSS chunk (Chrome, Safari, Firefox, Vite). */
export function isChunkLoadError(e: unknown): boolean {
  const { name, message } = errorText(e);
  return name === 'ChunkLoadError' || CHUNK_ERR_RE.test(message);
}

/** True when a dynamic import or resource request failed due to a transient transport/offline error. */
export function isNetworkLoadError(e: unknown): boolean {
  return NETWORK_ERR_RE.test(errorText(e).message);
}

export function isRetryableImportError(e: unknown): boolean {
  return isChunkLoadError(e) || isNetworkLoadError(e);
}

function extractPreloadCssUrl(e: unknown): string | null {
  const m = PRELOAD_CSS_RE.exec(errorText(e).message);
  return m ? m[1].replace(/[.,;)]+$/, '') : null;
}

function matchingStylesheets(url: string): HTMLLinkElement[] {
  if (typeof document === 'undefined') return [];
  let abs = url;
  try {
    abs = new URL(url, document.baseURI).href;
  } catch {
    /* keep raw url */
  }
  return Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).filter(
    (link) => link.href === abs || link.getAttribute('href') === url,
  );
}

function removeBrokenStylesheet(url: string): void {
  for (const link of matchingStylesheets(url)) {
    if (!link.sheet) link.remove();
  }
}

/** Re-attaches a stylesheet if Vite's preload cache skipped a previously failed CSS link on retry. */
function ensureStylesheet(url: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  const existing = matchingStylesheets(url);
  if (existing.some((link) => link.sheet)) return;
  for (const link of existing) link.remove();
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.crossOrigin = '';
  link.href = url;
  document.head.appendChild(link);
}

function abortError(): Error {
  return typeof DOMException !== 'undefined' ? new DOMException('aborted', 'AbortError') : new Error('aborted');
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ImportRetryOptions {
  delays?: readonly number[];
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Runs a dynamic `import()` with abortable retry on chunk/network failures; never caches rejections. */
export async function importWithRetry<T>(importer: () => Promise<T>, opts: ImportRetryOptions = {}): Promise<T> {
  const delays = opts.delays ?? DEFAULT_IMPORT_RETRY_DELAYS;
  const sleep = opts.sleep ?? waitAbortable;
  const failedCss = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    if (opts.signal?.aborted) throw abortError();
    try {
      const mod = await importer();
      for (const cssUrl of failedCss) ensureStylesheet(cssUrl);
      return mod;
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      const cssUrl = extractPreloadCssUrl(e);
      if (cssUrl) {
        failedCss.add(cssUrl);
        removeBrokenStylesheet(cssUrl);
      }
      if (attempt >= delays.length || !isRetryableImportError(e)) throw e;
      await sleep(delays[attempt], opts.signal);
    }
  }
}

export type StageModule = { default: ComponentType<StageProps> };
export type StageImporter = () => Promise<StageModule>;

/** Resolved stage components only. Failed attempts are never retained here. */
const resolvedStages = new Map<StageImporter, ComponentType<StageProps>>();

export function getLoadedStage(importer: StageImporter | undefined): ComponentType<StageProps> | null {
  return importer ? (resolvedStages.get(importer) ?? null) : null;
}

export async function loadStageModule(importer: StageImporter, opts?: ImportRetryOptions): Promise<ComponentType<StageProps>> {
  const cached = resolvedStages.get(importer);
  if (cached) return cached;
  const mod = await importWithRetry(importer, opts);
  const comp = mod.default;
  resolvedStages.set(importer, comp);
  return comp;
}

export function clearStageCache(): void {
  resolvedStages.clear();
}

export type ChunkRecoveryOutcome =
  | { kind: 'reloading' }
  | { kind: 'fail'; why: string; retryable: boolean };

export interface ChunkRecoveryDeps {
  probeHealth?: (signal?: AbortSignal) => Promise<boolean>;
  isStale?: () => boolean;
  reload?: (viewer?: ViewerReopenSnapshot) => boolean;
}

async function defaultProbeHealth(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctl.abort(), HEALTH_PROBE_MS);
  try {
    const res = await fetch(ROUTES.health, { cache: 'no-cache', signal: ctl.signal });
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as HealthResponse | null;
    return body?.app === 'qed';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Decides what to do after retries of a chunk/module import still failed:
 * - unreachable server → tell the user to retry once connectivity returns (never reload offline);
 * - stale server (`build.stale`) → never load new UI over an older server;
 * - live compatible server → reload once with saved tab/drafts/file (loop-guarded in `boardreload.ts`).
 */
export async function recoverChunkFailure(
  error: unknown,
  opts: {
    reopen?: ViewerReopenSnapshot;
    local?: boolean;
    signal?: AbortSignal;
    fallbackMessage?: string;
  } = {},
  deps: ChunkRecoveryDeps = {},
): Promise<ChunkRecoveryOutcome> {
  const probe = deps.probeHealth ?? defaultProbeHealth;
  const isStale = deps.isStale ?? (() => Boolean(getState().build?.stale));
  const reload = deps.reload ?? reloadForChunk;
  const fallback = opts.fallbackMessage ?? 'просмотр этого вида не загрузился — обнови доску';

  if (!isRetryableImportError(error)) {
    const msg = errorText(error).message.slice(0, 160);
    return { kind: 'fail', why: msg ? `просмотр не справился с файлом: ${msg}` : fallback, retryable: true };
  }

  const reachable = await probe(opts.signal);
  if (opts.signal?.aborted) return { kind: 'fail', why: '', retryable: true };
  if (!reachable) {
    return { kind: 'fail', why: 'нет связи с доской — проверь подключение и попробуй ещё раз', retryable: true };
  }
  if (isStale()) {
    return { kind: 'fail', why: 'сервер QED обновляется — попробуй открыть файл чуть позже', retryable: true };
  }
  if (!opts.local && reload(opts.reopen)) {
    return { kind: 'reloading' };
  }
  return { kind: 'fail', why: fallback, retryable: true };
}

export type LazyStageState =
  | { status: 'loading' }
  | { status: 'reloading' }
  | { status: 'ready'; Component: ComponentType<StageProps> }
  | { status: 'failed'; why: string; retryable: boolean };

/** Loads a stage module without `React.lazy`, retrying transient failures and never sticking on rejections. */
export function useLazyStage(
  importer: StageImporter | undefined,
  opts: {
    attempt: number;
    reopen?: ViewerReopenSnapshot;
    local?: boolean;
    fallbackMessage?: string;
  },
): LazyStageState {
  const cached = getLoadedStage(importer);
  const [entry, setEntry] = useState<{ importer: StageImporter | undefined; attempt: number; state: LazyStageState }>(() => ({
    importer,
    attempt: opts.attempt,
    state: cached ? { status: 'ready', Component: cached } : { status: 'loading' },
  }));

  const sessionId = opts.reopen?.sessionId;
  const filePath = opts.reopen?.filePath;
  const itemId = opts.reopen?.itemId;
  const zipEntry = opts.reopen?.zipEntry;
  const local = opts.local;
  const fallbackMessage = opts.fallbackMessage;
  const attempt = opts.attempt;

  useEffect(() => {
    if (!importer) return;
    const ready = getLoadedStage(importer);
    if (ready) {
      setEntry({ importer, attempt, state: { status: 'ready', Component: ready } });
      return;
    }
    const ctl = new AbortController();
    setEntry({ importer, attempt, state: { status: 'loading' } });
    const reopen = sessionId && filePath ? { sessionId, filePath, itemId, zipEntry } : undefined;
    void loadStageModule(importer, { signal: ctl.signal })
      .then((Component) => {
        if (!ctl.signal.aborted) setEntry({ importer, attempt, state: { status: 'ready', Component } });
      })
      .catch(async (e: unknown) => {
        if (ctl.signal.aborted) return;
        const outcome = await recoverChunkFailure(e, { reopen, local, signal: ctl.signal, fallbackMessage });
        if (ctl.signal.aborted) return;
        setEntry({
          importer,
          attempt,
          state: outcome.kind === 'reloading' ? { status: 'reloading' } : { status: 'failed', why: outcome.why, retryable: outcome.retryable },
        });
      });
    return () => ctl.abort();
  }, [importer, attempt, sessionId, filePath, itemId, zipEntry, local, fallbackMessage]);

  if (!importer) return { status: 'loading' };
  if (cached) return { status: 'ready', Component: cached };
  if (entry.importer !== importer || entry.attempt !== attempt) return { status: 'loading' };
  return entry.state;
}
