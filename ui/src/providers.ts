/**
 * Model providers on the board's side (T-134, ui/design/providers.md): GET /api/providers when the settings window
 * opens and when a chat or the profiles need the prices; every change answers with the provider (or the list) and the
 * store takes it at once. «Разобрать документацию» runs on the server; the board asks for its job every DOCS_POLL_MS
 * while it runs and reads the providers again when it ends. «Пояснить нейронке» (T-143) runs on the server as well: the
 * board asks for the runs every AI_POLL_MS while one goes — here, not in the window, so the settings may close — and
 * reads the providers again when one ends. The service's model list is kept here for a while — it is long and the
 * server may ask the service for it.
 */
import type {
  AiSetup,
  AiSetupRequest,
  AiSetupsResponse,
  DocsJob,
  Provider,
  ProviderCatalogResponse,
  ProviderConnect,
  ProviderEndpointsResponse,
  ProviderKeysAddRequest,
  ProviderKeysAddResponse,
  ProviderKeysCheckResponse,
  ProviderKeysPatchRequest,
  ProviderKeysResetResponse,
  ProviderModelEdit,
  ProviderPatch,
  ProviderPoolSnapshot,
  ProviderReport,
  ProvidersResponse,
} from '@shared/api';
import { ApiError, rest } from './api';
import { getState, setState } from './store';

/** The words of a board newer than its server (only the page was rebuilt). */
export const PROVIDERS_OLD = 'Сервер старой версии не знает провайдеров → перезапусти QED.';
/** The same of «Пояснить нейронке»: a server before T-143 reads `/api/providers/ai` as a provider. */
export const AI_OLD = 'Сервер старой версии не умеет настраивать провайдера нейросетью → перезапусти QED.';
/** How often the board asks for the network's runs while one goes. */
export const AI_POLL_MS = 3000;
/** How often the board asks for a running «Разобрать документацию». */
export const DOCS_POLL_MS = 3000;
/** Failed asks in a row after which the board stops asking (the server is gone for long). */
const DOCS_POLL_FAILS = 20;
/** The service's model list is read again after this long. */
const CATALOG_TTL_MS = 10 * 60_000;

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

let inflight: Promise<void> | null = null;

/** Reads the list once per call in flight; a server older than the providers (404) says so; down — the last list stays. */
export function loadProviders(): Promise<void> {
  inflight ??= rest
    .providers()
    .then((r) => setState({ providers: r, ...(r.runtime ? { providerRuntime: r.runtime } : {}), providersError: null }))
    .catch((e) => setState({ providersError: e instanceof ApiError && e.status === 404 ? PROVIDERS_OLD : `Список провайдеров не прочитан: ${words(e)}` }))
    .finally(() => (inflight = null));
  return inflight;
}

/** The list, read now if the board has none yet (a chat counting its money). */
export async function providersNow(): Promise<readonly Provider[] | undefined> {
  if (!getState().providers) await loadProviders();
  return getState().providers?.providers;
}

/** The provider as the server answered it, in its place of the list (a new one — at the end). */
function put(p: Provider, runtime?: ProviderPoolSnapshot): void {
  setState((s) => {
    const list = s.providers?.providers ?? [];
    const at = list.findIndex((x) => x.id === p.id);
    const next = at < 0 ? [...list, p] : list.map((x, i) => (i === at ? p : x));
    return {
      providers: { proxy: s.providers?.proxy ?? null, providers: next, ...(s.providers?.runtime ? { runtime: s.providers.runtime } : {}) },
      ...(runtime ? { providerRuntime: { ...s.providerRuntime, [p.id]: runtime } } : {}),
    };
  });
}

function withoutRuntime(rt: Readonly<Record<string, ProviderPoolSnapshot>>, id: string): Record<string, ProviderPoolSnapshot> {
  const { [id]: _gone, ...restMap } = rt;
  return restMap;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (e: unknown): { ok: false; error: string } => ({ ok: false, error: words(e) });

/** «Подключить»: the address and the key → what the server found, the provider added (or the same address updated). */
export async function connectProvider(req: ProviderConnect): Promise<Outcome<ProviderReport>> {
  try {
    const r = await rest.connectProvider(req);
    put(r.provider);
    return { ok: true, value: r };
  } catch (e) {
    return e instanceof ApiError && e.status === 404 ? { ok: false, error: PROVIDERS_OLD } : fail(e);
  }
}

export async function patchProvider(id: string, patch: ProviderPatch): Promise<Outcome<Provider>> {
  try {
    const p = await rest.patchProvider(id, patch);
    put(p);
    return { ok: true, value: p };
  } catch (e) {
    return fail(e);
  }
}

/** Removed → the list as the server keeps it now; refused (a profile is on it) → the server's words. */
export async function deleteProvider(id: string): Promise<Outcome<ProvidersResponse>> {
  try {
    const r = await rest.deleteProvider(id);
    setState((s) => ({
      providers: r,
      providerRuntime: r.runtime ?? withoutRuntime(s.providerRuntime, id),
      docsJobs: withoutJob(s.docsJobs, id),
    }));
    catalogs.delete(id);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

// ---------- token pool (T-417) ------------------------------------------------------------------------------------

export async function loadProviderKeysStatus(id: string): Promise<Outcome<ProviderPoolSnapshot>> {
  try {
    const rt = await rest.providerKeysStatus(id);
    setState((s) => ({ providerRuntime: { ...s.providerRuntime, [id]: rt } }));
    return { ok: true, value: rt };
  } catch (e) {
    return fail(e);
  }
}

export async function addProviderKeys(id: string, body: ProviderKeysAddRequest): Promise<Outcome<ProviderKeysAddResponse>> {
  try {
    const r = await rest.addProviderKeys(id, body);
    put(r.provider);
    void loadProviderKeysStatus(id);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

export async function patchProviderKeys(id: string, body: ProviderKeysPatchRequest): Promise<Outcome<Provider>> {
  try {
    const p = await rest.patchProviderKeys(id, body);
    put(p);
    void loadProviderKeysStatus(id);
    return { ok: true, value: p };
  } catch (e) {
    return fail(e);
  }
}

export async function removeProviderKey(id: string, keyId: string): Promise<Outcome<Provider>> {
  try {
    const p = await rest.removeProviderKey(id, keyId);
    put(p);
    void loadProviderKeysStatus(id);
    return { ok: true, value: p };
  } catch (e) {
    return fail(e);
  }
}

export async function checkProviderKeys(id: string, keyId?: string): Promise<Outcome<ProviderKeysCheckResponse>> {
  try {
    const r = await rest.checkProviderKeys(id, keyId ? { key: keyId } : {});
    put(r.provider, r.runtime);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

export async function resetProviderKeys(id: string, keyId?: string): Promise<Outcome<ProviderKeysResetResponse>> {
  try {
    const r = await rest.resetProviderKeys(id, keyId ? { key: keyId } : {});
    setState((s) => ({ providerRuntime: { ...s.providerRuntime, [id]: r.runtime } }));
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

/** «Проверить подключение» (`model` absent) or «Проверить» of a model: what the check found, the provider updated. */
export async function checkProvider(id: string, model?: string): Promise<Outcome<ProviderReport>> {
  try {
    const r = await rest.checkProvider(id, model ? { model } : {});
    put(r.provider);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

/** The model added (from the service's list), a field set by hand or given back, the model removed. */
export async function editModel(id: string, how: 'add' | 'edit', edit: ProviderModelEdit): Promise<Outcome<Provider>> {
  try {
    const p = await (how === 'add' ? rest.addProviderModel(id, edit) : rest.editProviderModel(id, edit));
    put(p);
    return { ok: true, value: p };
  } catch (e) {
    return fail(e);
  }
}

export async function removeModel(id: string, model: string): Promise<Outcome<Provider>> {
  try {
    const p = await rest.removeProviderModel(id, model);
    put(p);
    return { ok: true, value: p };
  } catch (e) {
    return fail(e);
  }
}

// ---------- the service's model list --------------------------------------------------------------------------------

const catalogs = new Map<string, { at: number; list: ProviderCatalogResponse }>();

/** The models «Добавить модель» offers: kept CATALOG_TTL_MS; `fresh` asks again. */
export async function loadCatalog(id: string, fresh = false, now = Date.now()): Promise<Outcome<ProviderCatalogResponse>> {
  const kept = catalogs.get(id);
  if (kept && !fresh && now - kept.at < CATALOG_TTL_MS) return { ok: true, value: kept.list };
  try {
    const list = await rest.providerCatalog(id);
    catalogs.set(id, { at: now, list });
    return { ok: true, value: list };
  } catch (e) {
    return fail(e);
  }
}

// ---------- the suppliers of a model (T-141) ----------------------------------------------------------------------

/** The suppliers of a model for the window «Поставщики» (the server keeps them 10 min; `fresh` reads them anew). */
export async function loadEndpoints(id: string, model: string, fresh = false): Promise<Outcome<ProviderEndpointsResponse>> {
  try {
    return { ok: true, value: await rest.providerEndpoints(id, model, fresh) };
  } catch (e) {
    return fail(e);
  }
}

// ---------- «Разобрать документацию» ------------------------------------------------------------------------------

function withoutJob(jobs: Readonly<Record<string, DocsJob>>, id: string): Record<string, DocsJob> {
  const { [id]: _gone, ...others } = jobs;
  return others;
}

function putJob(job: DocsJob): void {
  setState((s) => ({ docsJobs: { ...s.docsJobs, [job.provider]: job } }));
}

const polls = new Map<string, { timer: ReturnType<typeof setTimeout>; fails: number }>();

/** Asks for the job of `id` every DOCS_POLL_MS while it runs; when it ends — the providers again (it filled their fields). */
function poll(id: string, fails = 0): void {
  if (polls.has(id)) return;
  const timer = setTimeout(async () => {
    polls.delete(id);
    try {
      const job = await rest.docsJob(id);
      putJob(job);
      if (job.state === 'running') poll(id);
      else void loadProviders();
    } catch (e) {
      // the server started anew (it keeps no job) or the provider went: nothing to wait for
      if (e instanceof ApiError && e.status === 404) setState((s) => ({ docsJobs: withoutJob(s.docsJobs, id) }));
      else if (fails + 1 < DOCS_POLL_FAILS) poll(id, fails + 1);
    }
  }, DOCS_POLL_MS);
  polls.set(id, { timer, fails });
}

/** The job of a provider shown anew (its row opened): a job another board started, or one that ran while the window was closed. */
export async function readDocs(id: string): Promise<void> {
  try {
    const job = await rest.docsJob(id);
    putJob(job);
    if (job.state === 'running') poll(id);
  } catch {
    // 404 — none since the server started; anything else — the row shows no job, the button starts one
  }
}

export async function startDocs(id: string): Promise<Outcome<DocsJob>> {
  try {
    const job = await rest.startDocs(id);
    putJob(job);
    if (job.state === 'running') poll(id);
    return { ok: true, value: job };
  } catch (e) {
    return fail(e);
  }
}

export async function stopDocs(id: string): Promise<Outcome<DocsJob>> {
  const p = polls.get(id);
  if (p) clearTimeout(p.timer);
  polls.delete(id);
  try {
    const job = await rest.stopDocs(id);
    putJob(job);
    // stopped between two asks: what it filled so far is kept by the server
    void loadProviders();
    return { ok: true, value: job };
  } catch (e) {
    // still running on the server: keep asking, the row stays live
    if (getState().docsJobs[id]?.state === 'running') poll(id);
    return fail(e);
  }
}

// ---------- «Пояснить нейронке» (T-143) ---------------------------------------------------------------------------

let aiPoll: { timer: ReturnType<typeof setTimeout>; fails: number } | null = null;

/** The runs as the server told them; one that ended set its provider — the providers again; one going — ask again. */
function putSetups(list: readonly AiSetup[]): void {
  const before = getState().aiSetups;
  setState({ aiSetups: list });
  const ended = before.some((b) => b.state === 'running' && list.find((x) => x.id === b.id)?.state !== 'running');
  if (ended) void loadProviders();
  if (list.some((x) => x.state === 'running')) pollAi();
}

function pollAi(fails = 0): void {
  if (aiPoll) return;
  const timer = setTimeout(async () => {
    aiPoll = null;
    try {
      putSetups((await rest.aiSetups()).setups);
    } catch (e) {
      // a server older than T-143 or the server started anew without them: nothing to wait for
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) setState({ aiSetups: [] });
      else if (fails + 1 < DOCS_POLL_FAILS) pollAi(fails + 1);
    }
  }, AI_POLL_MS);
  aiPoll = { timer, fails };
}

/** The runs, read when the section opens: one another board started, or one that went while the window was closed. */
export async function loadAiSetups(): Promise<void> {
  try {
    putSetups((await rest.aiSetups()).setups);
  } catch {
    // an older server or none: no rows of the network
  }
}

/** «Готово» of the network's form: the run starts on the server, the board asks for it until it ends. */
export async function startAiSetup(req: AiSetupRequest): Promise<Outcome<AiSetup>> {
  try {
    const job = await rest.startAiSetup(req);
    setState((s) => ({ aiSetups: [...s.aiSetups.filter((x) => x.id !== job.id), job] }));
    pollAi();
    return { ok: true, value: job };
  } catch (e) {
    return e instanceof ApiError && (e.status === 404 || e.status === 405) ? { ok: false, error: AI_OLD } : fail(e);
  }
}

/** «Остановить» a run going, «Убрать» one that ended. */
export async function dropAiSetup(id: string): Promise<Outcome<AiSetupsResponse>> {
  try {
    const r = await rest.dropAiSetup(id);
    putSetups(r.setups);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

/** «Сохранить» (`keep`) or «Вернуть как было»: the list as the server keeps it now (a provider the network made may be gone). */
export async function settlePending(id: string, keep: boolean): Promise<Outcome<ProvidersResponse>> {
  try {
    const r = await rest.settlePending(id, { keep });
    const gone = !r.providers.some((p) => p.id === id);
    setState((s) => ({
      providers: r,
      ...(r.runtime ? { providerRuntime: r.runtime } : gone ? { providerRuntime: withoutRuntime(s.providerRuntime, id) } : {}),
      ...(gone ? { docsJobs: withoutJob(s.docsJobs, id) } : {}),
    }));
    catalogs.delete(id);
    return { ok: true, value: r };
  } catch (e) {
    return fail(e);
  }
}

/** Tests: forget the timers and the kept lists. */
export function resetProviders(): void {
  for (const p of polls.values()) clearTimeout(p.timer);
  polls.clear();
  if (aiPoll) clearTimeout(aiPoll.timer);
  aiPoll = null;
  catalogs.clear();
  inflight = null;
}
