/**
 * The models Antigravity offers (T-251, GET /api/agy/models): `agy models` — one line per model of the login,
 * `<id>\t<name>`, the level in the id's suffix (`gemini-4-neon-high\tGemini 4 Neon (High)`), no model call and no
 * quota (checked live 22.11 on agy 1.5.14: 27 lines in ~6 s; 1.4.7 printed the same form, helpers/agy.test.ts).
 * `agy models` has no `--output-format` (1.5.14: «flags provided but not defined: -output-format»).
 *
 * The board shows families with their levels apart, as agy's live session does (ACP `configOptions`: `model` —
 * `gemini-4-neon`, `thought_level` — low…xhigh, Flash without xhigh; acp-probe 22.11): a family of two levels or more
 * is one model with `efforts`; a line alone keeps its whole id and no levels (`gpt-oss-120b-medium`, as ACP lists it).
 * The first line is agy's own default (22.11: `gemini-4-neon-high` first in `agy models` and `currentModelId` of ACP
 * under a clean profile alike); a family's own level is its first line [гипотеза: agy lists a family's default first —
 * Neon High, Flash High agree with ACP].
 *
 * Kept like Codex's list (codex/models.ts): MODELS_TTL_MS, a failed read retried not sooner than MODELS_RETRY_MS, the
 * kept list served while a new one is read; a run of the helper registry is offered here too (`offer`): one `agy models`
 * serves both.
 */
import { AGY_EFFORTS, MODELS_RETRY_MS, MODELS_TTL_MS, PROFILE_ID_RE, isAgyEffort, isModelValue, type AgyEffort, type AgyModel, type AgyModelsProblem, type AgyModelsResponse, type SessionAgyRequest } from '../../shared/api.js';
import { AGY_EFFORT_LABEL } from '../../shared/labels.js';
import { AGY_MODELS_TIMEOUT_MS, CLAUDE_GPT_GROUP, GEMINI_GROUP, agyModelsEnv, rankModels, readAgyCredential } from '../helpers/agy.js';
import { firstLine, locateHelper, runHelper, type HelperRun } from '../helpers/proc.js';

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/** A level word of agy's names («Gemini 4 Neon (XHigh)»; ACP calls xhigh «Extra») → the level. */
const LEVEL_WORDS: Record<string, AgyEffort> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', extra: 'xhigh', max: 'max' };

/** `gemini-4-neon-high` → `{ base: 'gemini-4-neon', level: 'high' }`; null — no level in the id. */
export function splitAgyLevel(id: string): { base: string; level: AgyEffort } | null {
  const m = /^(.+)-(low|medium|high|xhigh|max)$/i.exec(id);
  return m ? { base: m[1], level: m[2].toLowerCase() as AgyEffort } : null;
}

/** «Gemini 4 Neon (High)» → «Gemini 4 Neon»; a word in brackets that is not a level stays («Orchestrator (Neon)»). */
function nameWithoutLevel(name: string): string {
  const m = /^(.*\S)\s*\(([^()]+)\)$/.exec(name.trim());
  return m && LEVEL_WORDS[m[2].trim().toLowerCase()] ? m[1] : name.trim();
}

/** The quota group of agy a model counts against (helpers/agy.ts `modelGroups`); undefined — none known. */
export function agyModelGroup(id: string): string | undefined {
  return /gemini/i.test(id) ? GEMINI_GROUP : /claude|gpt/i.test(id) ? CLAUDE_GPT_GROUP : undefined;
}

/** What `agy models` printed, read: the ids in its order, the families, agy's own default. */
export interface AgyModelList {
  /** every id as agy lists it (`gemini-4-neon-high`…): what `--model` takes whole */
  ids: string[];
  /** the families in the board's order (`orderAgyModels`) */
  models: AgyModel[];
  /** the first line: what a conversation without a chosen model gets */
  default?: { model: string; effort: AgyEffort };
}

/** One line of `agy models` → id and name; null — a header, an empty line, an error. */
function parseLine(raw: string): { id: string; name: string } | null {
  const line = raw.replace(/^[\s*\-•>·|]+/, '').replace(/^\d+[.)]\s+/, '');
  const m = /^(\S+)(?:\t+|\s{2,}|\s+(?=\S))?(.*)$/.exec(line);
  if (!m) return null;
  const id = m[1].replace(/[,()[\]|]+$/, '');
  if (!/^[A-Za-z][A-Za-z0-9]*(?:[-.][A-Za-z0-9]+)+$/.test(id) || !isModelValue(id)) return null;
  const name = m[2].replace(/\((?:default|current)\)/i, '').trim();
  return { id, name: name || id };
}

/**
 * The board's order (the criterion «Neon and the new families seen and in a sensible order»): Gemini first, the
 * others («Claude и GPT» through agy) after them; within each the order of `rankModels` (class, version, agy's own
 * order of the lines — Neon, Carbon, Argon, Hydrogen as agy lists them; orchestrators after the plain models).
 */
export function orderAgyModels(models: readonly AgyModel[]): AgyModel[] {
  const key = (m: AgyModel) => (m.efforts.length ? `${m.id}-${m.default_effort ?? m.efforts[m.efforts.length - 1]}` : m.id);
  const ranked = rankModels(models.map(key));
  return [...models].sort((a, b) => ranked.indexOf(key(a)) - ranked.indexOf(key(b)));
}

/** `agy models` → ids, families and the default; nothing readable — empty lists. */
export function parseAgyModelList(out: string): AgyModelList {
  const lines: Array<{ id: string; name: string }> = [];
  for (const raw of out.replace(ANSI_RE, '').split(/\r?\n/)) {
    const l = parseLine(raw);
    if (l && !lines.some((x) => x.id === l.id)) lines.push(l);
  }
  // families: the lines with a level, by the id without it, in the order of their first line
  const byBase = new Map<string, Array<{ id: string; name: string; level: AgyEffort }>>();
  const order: Array<{ base: string } | { single: { id: string; name: string } }> = [];
  for (const l of lines) {
    const s = splitAgyLevel(l.id);
    if (!s) {
      order.push({ single: l });
      continue;
    }
    let g = byBase.get(s.base);
    if (!g) {
      byBase.set(s.base, (g = []));
      order.push({ base: s.base });
    }
    g.push({ ...l, level: s.level });
  }
  const models: AgyModel[] = [];
  for (const o of order) {
    if ('single' in o) {
      models.push(withGroup({ id: o.single.id, name: o.single.name, efforts: [] }));
      continue;
    }
    const g = byBase.get(o.base)!;
    if (g.length === 1) {
      // one level only: the whole id, as ACP lists it (`gpt-oss-120b-medium`) — nothing to choose
      models.push(withGroup({ id: g[0].id, name: g[0].name, efforts: [] }));
      continue;
    }
    const efforts = AGY_EFFORTS.filter((e) => g.some((x) => x.level === e));
    // a line without agy's name (ids alone: a session's `availableModels`) — the family by its id, not by its first line's
    models.push(withGroup({ id: o.base, name: g[0].name === g[0].id ? o.base : nameWithoutLevel(g[0].name) || o.base, efforts, default_effort: g[0].level }));
  }
  const out_: AgyModelList = { ids: lines.map((l) => l.id), models: orderAgyModels(models) };
  const first = lines[0] && splitAgyLevel(lines[0].id);
  if (first && byBase.get(first.base)!.length > 1) out_.default = { model: first.base, effort: first.level };
  return out_;
}

function withGroup(m: AgyModel): AgyModel {
  const group = agyModelGroup(m.id);
  return group ? { ...m, group } : m;
}

/** The family `model` names (a family id, or a whole id of the list `gemini-4-neon-high`); undefined — not in the list. */
export function agyModelOf(model: string, models: readonly AgyModel[], provider: string | null = null): AgyModel | undefined {
  const same = (m: AgyModel) => (m.provider ?? null) === (provider ?? null);
  const own = models.find((m) => m.id === model && same(m));
  if (own) return own;
  if (provider) return undefined;
  const s = splitAgyLevel(model);
  return s ? models.find((m) => !m.provider && m.id === s.base && m.efforts.includes(s.level)) : undefined;
}

/**
 * The level a turn of `m` takes for the choice `effort`: itself when the family has it; one it lacks — the deepest of
 * the family's below it, else its own (Flash has no xhigh: «очень высокая» → «высокая»); null — the family has no
 * levels, or nothing chosen.
 */
export function agyEffortFor(m: AgyModel | undefined, effort: AgyEffort | null | undefined): AgyEffort | null {
  if (!effort) return null;
  if (!m) return effort; // a model the list does not hold: as chosen, agy says the rest
  if (!m.efforts.length) return null;
  if (m.efforts.includes(effort)) return effort;
  const below = m.efforts.filter((e) => AGY_EFFORTS.indexOf(e) < AGY_EFFORTS.indexOf(effort));
  return below.length ? below[below.length - 1] : (m.default_effort ?? m.efforts[0]);
}

/**
 * A choice of a model and a level (the settings, a session, the second opinion) against the list: why it is refused —
 * one line «что не так → что сделать»; null — taken. No list yet — any model name is taken (agy says the rest).
 */
export function agyChoiceProblem(req: SessionAgyRequest, list: readonly AgyModel[] | null): string | null {
  const { model, effort, provider } = req;
  if (model !== undefined && model !== null && !isModelValue(model)) return `модель ${JSON.stringify(model)} — нужно имя модели одним словом, как в списке Antigravity (null — его модель)`;
  if (effort !== undefined && effort !== null && !isAgyEffort(effort)) return `глубина ${JSON.stringify(effort)} — нужна одна из: ${AGY_EFFORTS.join(', ')} (null — как у модели)`;
  if (provider !== undefined && provider !== null && (typeof provider !== 'string' || !PROFILE_ID_RE.test(provider))) return `провайдер ${JSON.stringify(provider)} — нужен номер провайдера QED (null — модель Antigravity)`;
  if (typeof provider === 'string' && !model) return 'провайдер — только вместе с его моделью';
  if (provider || !list?.length || !model) return null;
  const own = list.filter((x) => !x.provider);
  if (!own.length) return null;
  const m = agyModelOf(model, own, null);
  if (!m) return `модели ${model} нет в списке Antigravity → выбери из списка`;
  if (effort && m.efforts.length && !m.efforts.includes(effort)) return `у модели ${m.name} нет глубины «${AGY_EFFORT_LABEL[effort]}» → выбери одну из: ${m.efforts.map((e) => AGY_EFFORT_LABEL[e]).join(', ')}`;
  return null;
}

/**
 * The family and the level of a choice whose model may be a whole id of the list (`gemini-4-neon-high` — an older
 * setting of the second opinion): the family's id and the id's level unless a level is chosen apart.
 */
export function agySplitChoice(model: string | null, effort: AgyEffort | null, list: readonly AgyModel[]): { model: string | null; effort: AgyEffort | null } {
  if (!model) return { model: null, effort };
  const m = agyModelOf(model, list);
  if (!m || m.id === model) return { model, effort };
  return { model: m.id, effort: effort ?? splitAgyLevel(model)?.level ?? null };
}

/**
 * The id the second opinion runs (`--model`, T-251): the family at the chosen level as agy lists it
 * (`gemini-4-neon-xhigh` ≡ `--model gemini-4-neon --effort xhigh`: agy takes both, checked 22.11) — the same choice without a flag that
 * conflicts with a level in the id («conflicts with --effort»), and the fallback and the quota groups keep working on
 * the ids of the list. Nothing chosen — the family's own level; a level the family lacks — `agyEffortFor`. A family or
 * a level the list does not hold — the choice as it is (an older agy, a list not read).
 */
export function agyRunModel(ids: readonly string[], list: readonly AgyModel[], model: string, effort: AgyEffort | null): string {
  const m = agyModelOf(model, list);
  if (!m) return model;
  if (!m.efforts.length) return m.id;
  const split = agySplitChoice(model, effort, list);
  const level = agyEffortFor(m, split.effort ?? m.default_effort ?? null) ?? m.default_effort ?? m.efforts[m.efforts.length - 1];
  const id = `${m.id}-${level}`;
  return ids.includes(id) ? id : model;
}

/**
 * `/model [модель] [глубина]` typed in a chat on Antigravity → the change of the session; the model by its id, a whole
 * id of the list or its name («neon», «Gemini 4 Neon»); a level word alone changes the level only. Throws the reason.
 */
export function agyModelCommand(arg: string, list: readonly AgyModel[]): SessionAgyRequest {
  const words = arg.trim().split(/\s+/).filter(Boolean);
  if (!words.length) throw new Error('модель не названа → /model <модель> [глубина] — или выбери её в меню модели над полем ввода');
  const level = (w: string | undefined): AgyEffort | undefined => (w ? LEVEL_WORDS[w.toLowerCase()] : undefined);
  const last = level(words[words.length - 1]);
  const named = (last ? words.slice(0, -1) : words).join(' ');
  if (!named) return { effort: last! };
  const lower = named.toLowerCase();
  const m =
    agyModelOf(named, list, null) ??
    list.find((x) => x.id === named) ??
    agyModelOf(lower.replace(/\s+/g, '-'), list, null) ??
    list.find((x) => x.name.toLowerCase() === lower) ??
    list.find((x) => x.id.toLowerCase().split(/[-/:]/).includes(lower) || x.name.toLowerCase().split(/\s+/).includes(lower));
  if (!m) {
    if (list.length) throw new Error(`модели «${named}» нет в списке Antigravity → назови одну из: ${list.map((x) => x.id).join(', ')}`);
    if (!isModelValue(named)) throw new Error(`модель «${named}» — нужно имя модели одним словом`);
    return last ? { model: named, provider: null, effort: last } : { model: named, provider: null };
  }
  const split = !m.provider ? splitAgyLevel(named) : null;
  const effort = last ?? (split && m.id !== named ? split.level : undefined);
  const req: SessionAgyRequest = { model: m.id, provider: m.provider ?? null };
  if (effort) {
    if (m.efforts.length && !m.efforts.includes(effort)) throw new Error(`у модели ${m.name} нет глубины «${AGY_EFFORT_LABEL[effort]}» → выбери одну из: ${m.efforts.map((e) => AGY_EFFORT_LABEL[e]).join(', ')}`);
    if (m.efforts.length) req.effort = effort;
  }
  return req;
}

/**
 * The body of POST /api/sessions/:id/agy (`SessionAgyRequest`) checked against the list and made the session's own
 * fields: a whole id of agy (`gemini-4-neon-high`) — its family and its level, unless a level comes with it; unknown
 * keys refused. Throws the reason («что не так → что сделать»).
 */
export function agySessionChange(body: unknown, list: readonly AgyModel[] | null): SessionAgyRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('тело должно быть JSON-объектом');
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== 'model' && k !== 'effort' && k !== 'provider' && k !== 'profile') throw new Error(`неизвестное поле ${k}`);
  const model = b.model as string | null | undefined;
  const effort = b.effort as AgyEffort | null | undefined;
  const provider = b.provider as string | null | undefined;
  const profile = b.profile;
  if (profile !== undefined && profile !== null && (typeof profile !== 'string' || !PROFILE_ID_RE.test(profile))) {
    throw new Error('профиль: нужен номер профиля строкой или null');
  }
  const why = agyChoiceProblem({ model, effort, provider }, list);
  if (why) throw new Error(why);
  const out: SessionAgyRequest = {};
  if (model !== undefined) {
    out.model = model;
    // a model named carries its provider with it (absent/null — Antigravity's own); effort alone keeps the current provider
    out.provider = typeof provider === 'string' ? provider : null;
  } else if (provider !== undefined) {
    out.provider = provider;
  }
  if (effort !== undefined) out.effort = effort;
  if (profile !== undefined) out.profile = profile as string | null;
  if (model && !out.provider && list?.length) {
    const split = agySplitChoice(model, effort ?? null, list);
    out.model = split.model;
    if (split.effort !== (effort ?? null)) out.effort = split.effort;
  }
  return out;
}

/** The change on the session's fields (`agy_model`, `agy_effort`, `agy_provider`): absent — kept, null — agy's own. */
export function applyAgyChange(info: { agy_model?: string; agy_effort?: AgyEffort; agy_provider?: string }, req: SessionAgyRequest): void {
  const leavingProvider = req.provider === null && !!info.agy_provider && req.model === undefined;
  if (req.model !== undefined) {
    if (req.model) info.agy_model = req.model;
    else delete info.agy_model;
  } else if (leavingProvider) {
    delete info.agy_model;
  }
  if (req.provider !== undefined) {
    if (req.provider) info.agy_provider = req.provider;
    else delete info.agy_provider;
  }
  if (req.effort !== undefined) {
    if (req.effort) info.agy_effort = req.effort;
    else delete info.agy_effort;
  }
}

/**
 * What a live session of Antigravity sets before its turn (ACP `session/set_config_option`, src/server/agy): the family
 * chosen and the level it takes for the chosen one (`agyEffortFor`: Flash has no xhigh); null — agy's own, left as it is.
 */
export function agyTurnConfig(model: string | null | undefined, effort: AgyEffort | null | undefined, list: readonly AgyModel[] | null): { model: string | null; effort: AgyEffort | null } {
  const m = model && list?.length ? agyModelOf(model, list) : undefined;
  const family = m ? m.id : (model ?? null);
  const level = m ? agyEffortFor(m, effort ?? (model && m.id !== model ? splitAgyLevel(model)?.level : undefined)) : (effort ?? null);
  return { model: family, effort: level };
}

// ---------- the list, kept --------------------------------------------------------------------------

export type AgyModelsOutcome = { list: AgyModelList } | { problem: AgyModelsProblem; detail?: string };

/** A run of `agy models` → the list or why not; `noLogin` — agy has no login (the Credential Manager says so). */
export function agyModelsOutcome(r: HelperRun, noLogin: () => Promise<boolean>): Promise<AgyModelsOutcome> {
  const list = r.code === 0 ? parseAgyModelList(r.stdout) : null;
  if (list?.models.length) return Promise.resolve({ list });
  const detail = r.failed ?? (firstLine(r.stderr, r.stdout) || `код ${r.code}`);
  if (r.timedOut) return Promise.resolve({ problem: 'timeout' });
  if (/not (?:logged|signed) in|log ?in required|please (?:log|sign) ?in|unauthenticated|no credentials/i.test(`${r.stderr}\n${r.stdout}`)) return Promise.resolve({ problem: 'no-login', detail });
  return noLogin()
    .catch(() => false)
    .then((none) => (none ? { problem: 'no-login' as const, detail } : { problem: 'failed' as const, detail }));
}

export interface AgyModelsOptions {
  /** the read itself (tests: a fake); default — `agy models` with QED's profile folder of agy, `locateHelper` first */
  read?: () => Promise<AgyModelsOutcome>;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
  /** Called whenever the snapshot changes after a read or `offer` (T-363). */
  onChange?: (res: AgyModelsResponse, list: AgyModelList) => void;
}

export class AgyModelsService {
  private readonly read: () => Promise<AgyModelsOutcome>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly log: (line: string) => void;
  private readonly listeners = new Set<(res: AgyModelsResponse, list: AgyModelList) => void>();
  private list: AgyModelList = { ids: [], models: [] };
  private fetchedAt: number | null = null;
  private problem: AgyModelsProblem | undefined;
  private triedAt: number | null = null;
  private inflight: Promise<AgyModelsResponse> | null = null;
  private version = 0;
  private inflightVersion = 0;
  private lastJson = '';

  constructor(opts: AgyModelsOptions = {}) {
    this.log = opts.log ?? (() => {});
    if (opts.onChange) this.listeners.add(opts.onChange);
    this.read =
      opts.read ??
      (async () => {
        if (!(await locateHelper('antigravity'))) return { problem: 'no-agy' };
        const r = await runHelper('antigravity', ['models'], { timeoutMs: AGY_MODELS_TIMEOUT_MS, env: agyModelsEnv() });
        return agyModelsOutcome(r, async () => process.platform === 'win32' && (await readAgyCredential()) === null);
      });
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? MODELS_TTL_MS;
    this.retryMs = opts.retryMs ?? MODELS_RETRY_MS;
  }

  /** Subscribes to changes of the list or problem state; returns the unsubscribe callback (T-363). */
  onUpdate(fn: (res: AgyModelsResponse, list: AgyModelList) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The families read last; null — none yet. */
  known(): AgyModel[] | null {
    return this.fetchedAt == null ? null : this.list.models;
  }

  /** The ids read last (whole, as agy lists them); null — none yet. */
  knownIds(): string[] | null {
    return this.fetchedAt == null ? null : this.list.ids;
  }

  get(): Promise<AgyModelsResponse> {
    const age = this.triedAt == null ? Infinity : this.now() - this.triedAt;
    const due = age < 0 || age >= (this.problem ? this.retryMs : this.ttlMs);
    if (due && !this.inflight) this.start();
    if (this.fetchedAt == null && this.inflight) return this.inflight;
    return Promise.resolve(this.snapshot());
  }

  /** Marks the cached copy stale so the next read fetches fresh models (T-363: plan change / failed refresh). */
  invalidate(): void {
    this.version++;
    this.triedAt = null;
  }

  /**
   * Forces a fresh read past the TTL (T-363). Concurrent callers share a single flight; if `invalidate()` bumped the
   * version while an older read was running, waits for it and performs at most one follow-up read for the latest version.
   */
  async refresh(opts?: { minIntervalMs?: number }): Promise<AgyModelsResponse> {
    if (this.inflight) {
      const seenVersion = this.inflightVersion;
      const first = await this.inflight;
      if (seenVersion >= this.version) return first;
      // Another caller may already have started the follow-up read for the latest version.
      if (this.inflight) return this.inflight;
      return this.start();
    }
    if (opts?.minIntervalMs && this.triedAt != null) {
      const age = this.now() - this.triedAt;
      if (age >= 0 && age < opts.minIntervalMs) return this.snapshot();
    }
    return this.start();
  }

  /** The output of an `agy models` run elsewhere (the helper registry): taken when it holds a list — no run of its own. */
  offer(stdout: string): void {
    const list = parseAgyModelList(stdout);
    if (!list.models.length) return;
    this.triedAt = this.now();
    this.apply({ list });
  }

  snapshot(): AgyModelsResponse {
    const r: AgyModelsResponse = { models: this.list.models, fetched_at: this.fetchedAt == null ? null : new Date(this.fetchedAt).toISOString() };
    if (this.list.default) r.default = this.list.default;
    if (this.problem) r.problem = this.problem;
    return r;
  }

  private start(): Promise<AgyModelsResponse> {
    this.triedAt = this.now();
    const ver = this.version;
    this.inflightVersion = ver;
    const p = this.read()
      .catch((e: unknown): AgyModelsOutcome => ({ problem: 'failed', detail: (e as Error)?.message ?? String(e) }))
      .then((o) => this.apply(o))
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  private apply(o: AgyModelsOutcome): AgyModelsResponse {
    if ('list' in o) {
      if (this.problem || this.fetchedAt == null || JSON.stringify(o.list.ids) !== JSON.stringify(this.list.ids)) this.log(`модели Antigravity: в списке ${o.list.models.length} (${o.list.ids.length} с уровнями)`);
      this.list = o.list;
      this.fetchedAt = this.now();
      this.problem = undefined;
    } else {
      if (this.problem !== o.problem) this.log(`модели Antigravity: список не получен (${o.problem}${o.detail ? `: ${o.detail}` : ''})`);
      this.problem = o.problem;
    }
    const snap = this.snapshot();
    const json = JSON.stringify({ models: snap.models, default: snap.default, problem: snap.problem, fetched: this.fetchedAt !== null });
    if (json !== this.lastJson) {
      this.lastJson = json;
      for (const fn of this.listeners) {
        try {
          fn(snap, this.list);
        } catch (e) {
          this.log(`модели Antigravity: обработчик обновления: ${(e as Error).message}`);
        }
      }
    }
    return snap;
  }
}
