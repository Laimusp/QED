/**
 * `qed agent` (T-163, SPEC §«Команды CLI» `agent`): a subagent on another model or another provider than the session's —
 * a session on Opus by the subscription asks DeepSeek of OpenRouter, a session on DeepSeek asks Opus. Its own Claude Code
 * (`claude -p`) in the caller's folder: the subagents of the Agent tool cannot do it — they run in the session's process,
 * and a process has one address and one key (`ANTHROPIC_BASE_URL`, the key command), D-2026-11-01-T153.
 *
 * The choices are the chat's model menu (`agentChoices`): the person's profiles (a model and maybe instructions), the
 * models of the providers (each one a choice by itself, D-2026-10-31-T141), Claude Code's own models. A profile's
 * instructions go as the session's do (`--append-system-prompt-file`); `--no-prompt` — its model alone; a model of a
 * provider or of Claude Code — Claude Code's own system prompt.
 *
 * The environment: the caller's (the Bash of its session), minus the caller's provider (`callerBase`) — else an agent on
 * a Claude model would take the session's `ANTHROPIC_BASE_URL` without its key command, and the subscription's token
 * would go to the provider; then as a board's session gets it (`sessionEnv`: the board's effort, the subagents of the
 * agent on its model) with the provider of the choice (`launchForProfile`, the key by `qed provider-key` in `--settings`
 * — never in the environment). QED's hooks are off (`QED_HOOK_SKIP`): the agent is no session of the task.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../cli.js';
import {
  DEFAULT_PORT,
  EFFORT_LEVELS,
  ROUTES,
  SUBAGENT_READONLY_WARNING,
  isAgyEffort,
  isEffortLevel,
  isModelValue,
  mcpDenyRules,
  isProfileLevel,
  isSubagentProgram,
  profileAgent,
  profileUsesBackgroundPrompt,
  providerModelProfileId,
  providerModelProfiles,
  subagentAccessFromMode,
  usageMoney,
  type AgentKind,
  type AgyModel,
  type AgyModelsResponse,
  type ChatUsage,
  type CodexModel,
  type CodexModelsResponse,
  type CreateSubagentRequest,
  type EffortLevel,
  type ModelOption,
  type ModelProfile,
  type PriceCurrency,
  type ProfileLevel,
  type Provider,
  type ProviderModel,
  type SubagentProgram,
  type SubagentStartResponse,
  type SubagentWaitResponse,
} from '../shared/api.js';
import { ownKey, withoutCallerProvider } from '../shared/callerenv.js';
import {
  AGENT_LABEL,
  LIST_AGENTS_EFFORT_LEGEND,
  ROLE_ACCESS_LABEL,
  ROLE_CALL_LABEL,
  ROLE_TRIGGER_LABEL,
  formatEffortCodesWithLabels,
  formatModelEffortsText,
  formatProfileLevelText,
  modelLabel,
  moneyLabel,
  profileLevelLabel,
  toolLabel,
  unknownEffortError,
  unsupportedModelEffortError,
} from '../shared/labels.js';
import { appendRoleCall, roleLogNextTo } from '../shared/rolelog.js';
import { findRole, roleTarget, roleWhere } from '../shared/roles.js';
import { profileFile, profilesDir, providerNameOf, readProfiles, readRoles, settingsPath } from '../shared/settings.js';
import { agyModelOf, splitAgyLevel } from './agy/models.js';
import { readClaudeModels } from './models.js';
import { claudeLaunch, killChild } from './proc.js';
import { agyEffortsOf, agyTarget, providerAgyModels } from './providers/agy.js';
import { codexEffortOf, codexTarget, providerCodexModels } from './providers/codex.js';
import { bridgeBase, launchForProfile, profileTarget, providerEffortProblem } from './providers/launch.js';
import { serviceById } from './providers/services.js';
import { readProviders } from './providers/store.js';
import { networkForLaunch, type AgentNetwork } from './providers/agent-network.js';
import { argsWithKeyHelper, sessionEnv, type ProfileEnv } from './sessionenv.js';
import { CLAUDE_OFFLINE_READONLY_DENY_TOOLS, CLAUDE_READONLY_DENY_TOOLS, CLAUDE_SUBAGENT_DENY_TOOLS } from './readonly-policy.js';
import { chatEffortEnv, readSettings } from './settings.js';

/** An agent runs this long at most unless `--timeout` says otherwise. */
export const AGENT_TIMEOUT_MIN = 60;
export const AGENT_TIMEOUT_MAX_MIN = 24 * 60;
/**
 * Permission modes accepted by `qed agent --mode` and MCP `call_agent`/`start_agent` (T-393):
 * - `'full'` (or omitted): Level 1 — board settings (`agent_permissions`) without extra restriction;
 * - `'read-only'`: Level 2 — no file-writing/editing/deleting tools, external reads (except secrets) and Python/analysis scripts allowed with warning;
 * - `'sandbox'`: Level 3 — strict `cwd` isolation + allowlisted simple read-only shell commands without Python;
 * - `'plan'`: backwards-compatible alias for `'sandbox'`;
 * - `'default'`, `'acceptEdits'`, `'bypassPermissions'`, `'dontAsk'`: legacy Claude Code `--permission-mode` pass-throughs.
 */
export const AGENT_MODES = ['full', 'read-only', 'sandbox', 'plan', 'default', 'acceptEdits', 'bypassPermissions', 'dontAsk'] as const;
/** A model-provided --mode can restrict permissions but cannot opt the owner into full access. */
export function childPermissionMode(full: boolean, readOnly: boolean, mode?: string): string {
  if (readOnly || mode === 'default') return 'default';
  if (mode === 'dontAsk' || mode === 'acceptEdits') return mode;
  return full ? 'bypassPermissions' : 'default';
}

/** The caller's session variables: the agent is not that session (its `qed` commands must not speak for it). */
const CALLER_SESSION_KEYS = ['QED_SESSION', 'QED_PORT', 'QED_TASK', 'QED_REPO', 'QED_CWD', 'QED_READ_AUTO_EXEC', 'QED_SUBAGENT_ACCESS'] as const;

export type ChoiceKind = 'profile' | 'provider' | 'claude';

/** One choice of the chat's model menu, as `qed agent` takes it. */
export interface AgentChoice {
  /** what `--model` takes: the profile's id, the provider model's `m-…`, the Claude Code model's value */
  id: string;
  /** the menu's name */
  name: string;
  kind: ChoiceKind;
  /** `--model` of Claude Code */
  model: string;
  /** resolved underlying Claude model id when different from `model` (e.g. `fable` -> `claude-fable-5-1`) */
  resolvedModel?: string;
  /** the provider's name; null — native subscription model */
  provider: string | null;
  /** QED provider id; null — native subscription model */
  providerId?: string | null;
  /**
   * Allowed reasoning levels of the underlying model:
   * - non-empty array: supported levels;
   * - empty array: model has no effort regulation;
   * - undefined: catalog not loaded / model absent from loaded catalog.
   */
  efforts?: readonly ProfileLevel[];
  /** default reasoning level of the underlying model when known */
  defaultEffort?: ProfileLevel | null;
  /** level saved on the profile itself (separate from the underlying model's allowed levels) */
  profileLevel?: ProfileLevel;
  /** the choice brings instructions of its own (a profile with a prompt) */
  instructions: boolean;
  /** why the agent cannot start on it now («что не так → что сделать») */
  problem?: string;
  /** a profile or a provider's model: what the launch takes */
  profile?: ModelProfile;
}

const KIND_TITLE: Record<ChoiceKind, string> = {
  profile: 'Профили (модель и, если есть, свои инструкции)',
  provider: 'Модели провайдеров (без инструкций)',
  claude: 'Модели Claude Code по подписке (без инструкций)',
};

/** Looks up a Claude Code model entry by its `value` or concrete `resolved` model id (preferring non-`default`). */
export function findClaudeModelOption(value: string, models: readonly ModelOption[] | null | undefined): ModelOption | undefined {
  if (!value || !models?.length) return undefined;
  const low = value.toLowerCase();
  const byValue = models.find((m) => m.value.toLowerCase() === low);
  if (byValue) return byValue;
  const nonDefault = models.find((m) => m.value !== 'default' && m.resolved && m.resolved.toLowerCase() === low);
  if (nonDefault) return nonDefault;
  return models.find((m) => m.resolved && m.resolved.toLowerCase() === low);
}

const NATIVE_MODEL_ALIASES = new Set(['default', 'opus', 'sonnet', 'haiku', 'fable']);

/**
 * True when `raw` looks like a concrete model identifier (a Claude alias, or a single model token with version/vendor
 * punctuation such as `-`, `/`, `:`, `.` or digits — e.g. `claude-opus-4-8`, `gpt-6.3-astra`, `gemini-4-neon`,
 * `deepseek/deepseek-v4.1-flash`). Prevents a cold/empty catalog from fuzzy-hijacking an exact model request into a profile.
 */
export function looksLikeModelId(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (NATIVE_MODEL_ALIASES.has(s.toLowerCase())) return true;
  return isModelValue(s) && /[-/:.\d]/.test(s);
}

/**
 * Resolves a user-supplied QED provider hint (exact provider id or unique display name) to its provider id.
 * Returns `{ error }` when unknown or ambiguous so callers never silently fall back to another provider.
 */
export function resolveProviderId(hint: string, providers: readonly Provider[]): string | { error: string } {
  const raw = hint.trim();
  const q = norm(raw);
  if (!q) return { error: 'провайдер не указан → укажи номер или название провайдера из списка (list_agents / qed agent --list)' };
  const byId = providers.find((p) => p.id.toLowerCase() === q);
  if (byId) return byId.id;
  const byName = providers.filter((p) => norm(p.name) === q);
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) {
    return {
      error: `провайдер «${raw}» подходит к нескольким провайдерам (${byName.map((p) => `${p.id} «${p.name}»`).join(', ')}) → укажи точный номер провайдера`,
    };
  }
  return { error: `провайдер «${raw}» не найден в настройках доски → список провайдеров и моделей: list_agents / qed agent --list` };
}

/**
 * Strict validation of an explicitly requested effort level for Claude Code (subscription model or QED provider model).
 * Never downgrades or falls back silently; returns null when valid.
 */
export function validateClaudeEffort(
  effort: ProfileLevel,
  opts: {
    isProvider: boolean;
    providerModel?: Pick<ProviderModel, 'id' | 'name' | 'levels'> | null;
    providerName?: string;
    modelId?: string;
    claudeModels?: readonly ModelOption[] | null;
    claudeOption?: ModelOption | null;
  },
): string | null {
  if (opts.isProvider) {
    return providerEffortProblem(effort, opts.providerModel ?? null, opts.providerName, opts.modelId);
  }
  const opt = opts.claudeOption ?? (opts.modelId ? findClaudeModelOption(opts.modelId, opts.claudeModels) : undefined);
  if (opt && !opt.efforts.length) {
    return unsupportedModelEffortError(opt.name || opt.value, effort, []);
  }
  if (!isEffortLevel(effort)) {
    return `уровень «${profileLevelLabel(effort)}» (${effort}) Claude Code не знает → допустимы: ${formatEffortCodesWithLabels(opt?.efforts ?? EFFORT_LEVELS)}`;
  }
  if (opt && !opt.efforts.includes(effort)) {
    return unsupportedModelEffortError(opt.name || opt.value, effort, opt.efforts);
  }
  return null;
}

/**
 * The chat's model menu for Claude Code (`settingsFile` — `~/.qed/settings.json`): Claude profiles, the models of the
 * providers a session can start on, Claude Code's models (`claude` — its list; null — not read).
 */
export function agentChoices(settingsFile: string, claude: readonly ModelOption[] | null, env: NodeJS.ProcessEnv = process.env): AgentChoice[] {
  const providers = readProviders(settingsFile);
  const providerById = (id: string | undefined) => (id ? providers.find((p) => p.id === id) : undefined);
  const nameOf = (id: string | undefined) => (id ? (providerById(id)?.name ?? id) : null);
  const out: AgentChoice[] = [];
  for (const p of readProfiles(settingsFile)) {
    if (profileAgent(p) !== 'claude') continue;
    const t = p.provider ? profileTarget(p, providers, (sid) => serviceById(sid, env)) : null;
    const prov = providerById(p.provider);
    const pm = prov?.models.find((m) => m.id === p.model);
    const opt = !p.provider ? findClaudeModelOption(p.model, claude) : undefined;
    const efforts: readonly ProfileLevel[] | undefined = p.provider ? pm?.levels : opt?.efforts;
    const defaultEffort: ProfileLevel | null | undefined = p.provider ? (pm ? pm.default_level : undefined) : undefined;
    out.push({
      id: p.id,
      name: p.name,
      kind: 'profile',
      model: p.model,
      ...(opt?.resolved ? { resolvedModel: opt.resolved } : {}),
      provider: nameOf(p.provider),
      providerId: p.provider ?? null,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(p.level ? { profileLevel: p.level } : {}),
      instructions: profileUsesBackgroundPrompt(p),
      ...(t && 'problem' in t ? { problem: t.problem } : {}),
      profile: p,
    });
  }
  for (const p of providerModelProfiles(providers)) {
    const pm = providerById(p.provider)?.models.find((m) => m.id === p.model);
    out.push({
      id: p.id,
      name: p.name,
      model: p.model,
      kind: 'provider',
      provider: nameOf(p.provider),
      providerId: p.provider ?? null,
      ...(pm ? { efforts: pm.levels, defaultEffort: pm.default_level } : {}),
      instructions: false,
      profile: p,
    });
  }
  for (const m of claude ?? []) {
    out.push({
      id: m.value,
      name: modelLabel(m.value, claude ?? []),
      kind: 'claude',
      model: m.value,
      ...(m.resolved ? { resolvedModel: m.resolved } : {}),
      provider: null,
      providerId: null,
      efforts: m.efforts,
      instructions: false,
    });
  }
  return out;
}

/** Profiles created for Codex or Antigravity (T-283, T-303), shaped as `AgentChoice` for `--list` and `--model` matching. */
export function agentProfileChoices(
  settingsFile: string,
  agent: Exclude<AgentKind, 'claude'>,
  env: NodeJS.ProcessEnv = process.env,
  catalog?: readonly CodexModel[] | readonly AgyModel[] | null,
): AgentChoice[] {
  const providers = readProviders(settingsFile);
  const providerById = (id: string | undefined) => (id ? providers.find((p) => p.id === id) : undefined);
  const nameOf = (id: string | undefined) => (id ? (providerById(id)?.name ?? id) : null);
  const out: AgentChoice[] = [];
  for (const p of readProfiles(settingsFile)) {
    if (profileAgent(p) !== agent) continue;
    const t =
      p.provider
        ? agent === 'codex'
          ? codexTarget(p.provider, p.model, providers, (sid) => serviceById(sid, env))
          : agyTarget(p.provider, p.model, providers)
        : null;
    const problem = t && 'problem' in t ? t.problem : t && !t.model ? `модели ${p.model} нет у провайдера ${t.provider.name}` : undefined;
    let efforts: readonly ProfileLevel[] | undefined;
    let defaultEffort: ProfileLevel | null | undefined;
    let profileLevel: ProfileLevel | undefined = p.level;
    if (p.provider) {
      const pm = providerById(p.provider)?.models.find((m) => m.id === p.model);
      if (pm) {
        if (agent === 'codex') {
          efforts = pm.levels.map(codexEffortOf);
          defaultEffort = pm.default_level ? codexEffortOf(pm.default_level) : null;
        } else {
          const agyEff = agyEffortsOf(pm.levels);
          efforts = agyEff;
          defaultEffort = pm.default_level && isAgyEffort(pm.default_level) && agyEff.includes(pm.default_level) ? pm.default_level : null;
        }
      }
    } else if (agent === 'codex') {
      const cm = (catalog as readonly CodexModel[] | null | undefined)?.find((m) => !m.provider && m.value === p.model);
      if (cm) {
        efforts = cm.efforts;
        defaultEffort = cm.default_effort;
      }
    } else {
      if (!profileLevel) profileLevel = splitAgyLevel(p.model)?.level;
      const am = catalog?.length ? agyModelOf(p.model, catalog as readonly AgyModel[], null) : undefined;
      if (am) {
        efforts = am.efforts;
        defaultEffort = am.default_effort ?? null;
      }
    }
    out.push({
      id: p.id,
      name: p.name,
      kind: 'profile',
      model: p.model,
      provider: nameOf(p.provider),
      providerId: p.provider ?? null,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      ...(profileLevel ? { profileLevel } : {}),
      instructions: profileUsesBackgroundPrompt(p),
      ...(problem ? { problem } : {}),
      profile: p,
    });
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const words = (s: string) => norm(s).split(/[^\p{L}\p{N}.]+/u).filter(Boolean);

/** A choice as one line with real per-model effort limits (and separate profile level for profiles). */
export function choiceLine(c: AgentChoice): string {
  if (c.kind === 'profile') {
    const where = c.provider ? `${c.provider}, ${c.model}` : c.model;
    const base = [where, c.instructions ? 'с инструкциями' : 'без инструкций'].filter(Boolean).join(', ');
    const meta = [
      formatProfileLevelText(c.profileLevel),
      formatModelEffortsText(c.efforts, { defaultEffort: c.defaultEffort, prefix: 'уровни модели' }),
    ].join(' · ');
    return `${c.id} «${c.name}»${base ? ` — ${base}` : ''} · ${meta}${c.problem ? ` — не запустить: ${c.problem}` : ''}`;
  }
  if (c.kind === 'provider') {
    const provText = c.provider ? `${c.provider}${c.providerId ? ` (provider: ${c.providerId})` : ''}, ${c.model}` : c.model;
    const levels = formatModelEffortsText(c.efforts, { defaultEffort: c.defaultEffort });
    return `${c.id} «${c.name}» — ${provText} · ${levels}${c.problem ? ` — не запустить: ${c.problem}` : ''}`;
  }
  const levels = formatModelEffortsText(c.efforts, { defaultEffort: c.defaultEffort });
  return `${c.id} «${c.name}» — ${levels}${c.problem ? ` — не запустить: ${c.problem}` : ''}`;
}

export interface PickChoiceOptions {
  /** Restrict selection strictly to non-profile provider models of this QED provider id. */
  providerId?: string | null;
  /** True when the native model catalog was not loaded / empty: blocks fuzzy profile hijack for model-like queries. */
  catalogEmpty?: boolean;
}

function ambiguousChoiceLines(raw: string, found: readonly AgentChoice[]): string[] {
  return [
    `«${raw}» подходит к нескольким пунктам:`,
    ...found.map((c) => `  ${choiceLine(c)}`),
    'укажи один (флаг --model <номер из начала строки> или укажи провайдера --provider / provider)',
  ];
}

/**
 * The choice `query` names, with strict anti-hijack tier ordering (T-402):
 * 1a) exact `provider:model` or exact choice `id`;
 * 1b) exact non-profile `model` / `resolvedModel` (never hijacks a profile);
 * 2) exact normalized `name` across all choices (models + profiles together; collisions ask to disambiguate);
 * 3) fuzzy word match (profiles are searched ONLY on `c.name`, never on `c.model`/`c.provider`, and blocked when the
 *    query is an exact model id or looks like a model id while the catalog is empty).
 * When `opts.providerId` is set, restricts strictly to non-profile provider choices of that provider.
 */
export function pickChoice(query: string, choices: readonly AgentChoice[], opts?: PickChoiceOptions): AgentChoice | string[] {
  const raw = query.trim();
  const q = norm(raw);
  if (!q) return ['модель не названа → укажи пункт выбора модели (флаг --model, список — qed agent --list)'];

  if (opts?.providerId) {
    const pool = choices.filter((c) => c.kind === 'provider' && c.providerId === opts.providerId);
    const byExact = pool.filter(
      (c) => c.id.toLowerCase() === q || c.model.toLowerCase() === q || `${opts.providerId}:${c.model}`.toLowerCase() === q,
    );
    if (byExact.length === 1) return byExact[0];
    if (byExact.length > 1) return ambiguousChoiceLines(raw, byExact);
    const byName = pool.filter((c) => norm(c.name) === q);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return ambiguousChoiceLines(raw, byName);
    const want = words(q);
    const fuzzy = pool.filter((c) => want.length > 0 && want.every((w) => norm(`${c.name} ${c.model}`).includes(w)));
    if (fuzzy.length === 1) return fuzzy[0];
    if (fuzzy.length > 1) return ambiguousChoiceLines(raw, fuzzy);
    return [`модели «${raw}» нет у указанного провайдера → выбери пункт из списка (list_agents / qed agent --list)`];
  }

  // Tier 1a: exact `provider:model` or exact choice id
  const byFull = choices.filter((c) => c.kind === 'provider' && c.providerId && `${c.providerId}:${c.model}`.toLowerCase() === q);
  if (byFull.length === 1) return byFull[0];
  if (byFull.length > 1) return ambiguousChoiceLines(raw, byFull);

  const byId = choices.filter((c) => c.id.toLowerCase() === q);
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) return ambiguousChoiceLines(raw, byId);

  // Tier 1b: exact non-profile model id or resolved Claude model id (never hijacks a profile)
  const nonProfiles = choices.filter((c) => c.kind !== 'profile');
  const byModel = nonProfiles.filter((c) => c.model.toLowerCase() === q);
  if (byModel.length === 1) return byModel[0];
  if (byModel.length > 1) return ambiguousChoiceLines(raw, byModel);

  const byResolved = nonProfiles.filter((c) => c.resolvedModel && c.resolvedModel.toLowerCase() === q);
  if (byResolved.length === 1) return byResolved[0];
  if (byResolved.length > 1) {
    const concrete = byResolved.filter((c) => !(c.kind === 'claude' && c.id === 'default'));
    if (concrete.length === 1) return concrete[0];
    return ambiguousChoiceLines(raw, concrete.length ? concrete : byResolved);
  }

  // Tier 2: exact normalized name across ALL choices (models + profiles together)
  const byName = choices.filter((c) => norm(c.name) === q);
  const blockedColdName =
    opts?.catalogEmpty === true &&
    byName.length === 1 &&
    byName[0].kind === 'profile' &&
    (norm(byName[0].model) === q || looksLikeModelId(raw));
  if (!blockedColdName) {
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) return ambiguousChoiceLines(raw, byName);
  }

  // Tier 3: fuzzy words (profiles searched ONLY on `c.name`, never on `c.model`/`c.provider`)
  const want = words(q);
  const allowProfilesFuzzy = !(opts?.catalogEmpty && looksLikeModelId(raw));
  const found = choices.filter((c) => {
    if (!want.length) return false;
    if (c.kind === 'profile') {
      if (!allowProfilesFuzzy) return false;
      if (norm(c.model) === q || (c.resolvedModel && norm(c.resolvedModel) === q)) return false;
      return want.every((w) => norm(c.name).includes(w));
    }
    return want.every((w) => norm(`${c.name} ${c.model} ${c.resolvedModel ?? ''} ${c.provider ?? ''}`).includes(w));
  });
  if (found.length === 1) return found[0];
  if (!found.length) return [`«${raw}» нет в выборе модели чата → выбери пункт из списка (qed agent --list)`];
  return ambiguousChoiceLines(raw, found);
}

/**
 * The caller's environment without its provider and without its session: a board's session on a provider has the mark
 * (`QED_PROVIDER`); one started before it, or any Claude Code with an address and no key of its own, is taken as one too —
 * its address must not reach an agent on the subscription.
 */
export function callerBase(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = withoutCallerProvider(env);
  for (const k of CALLER_SESSION_KEYS) delete out[k];
  return out;
}

export interface AgentLaunchOptions {
  settingsFile: string;
  network?: AgentNetwork;
  /** the caller's environment (`process.env` of `qed agent`) */
  env: NodeJS.ProcessEnv;
  /** the agent's conversation: a new one (`--session-id`) or one gone on with (`--resume`) */
  session: string;
  resume: boolean;
  /** the profile's model without its instructions */
  noPrompt?: boolean;
  /** the agent's thinking level over the profile's and the model's */
  effort?: ProfileLevel;
  /** loaded Claude Code model catalog for strict per-model effort validation */
  claudeModels?: readonly ModelOption[] | null;
  mode?: (typeof AGENT_MODES)[number];
  /** tests: the key command */
  keyCommand?: (id: string) => string;
}

export interface AgentLaunch {
  args: string[];
  env: NodeJS.ProcessEnv;
  /** the profile's instructions go with it */
  instructions: boolean;
}

/** The translator's address an agent hands on to its own agents (`QED_PORT` is not handed on: an agent is no session of the board). */
export const AGENT_BRIDGE_ENV = 'QED_BRIDGE';
const BRIDGE_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/llm$/;

/**
 * The translator an agent on a provider of the OpenAI formats goes through (T-139): the board's server of the session
 * that runs `qed agent` (env QED_PORT), the one an agent was given (`QED_BRIDGE` — an agent of an agent), else the
 * default port — the board on this PC.
 */
/** Explicit bridge URL when QED server is known to be running (`QED_PORT` / `QED_BRIDGE`); null in standalone CLI. */
export function liveAgentBridge(env: NodeJS.ProcessEnv): string | null {
  const port = Number(env.QED_PORT);
  if (Number.isInteger(port) && port > 0 && port < 65536) return bridgeBase(port);
  const given = env[AGENT_BRIDGE_ENV];
  if (given && BRIDGE_RE.test(given)) return given;
  return null;
}

export function agentBridge(env: NodeJS.ProcessEnv): string {
  return liveAgentBridge(env) ?? bridgeBase(DEFAULT_PORT);
}

/** The flags and the environment of an agent on `c`, or why it cannot start («что не так → что сделать»). */
export function agentLaunch(c: AgentChoice, o: AgentLaunchOptions): AgentLaunch | { problem: string } {
  if (c.problem) return { problem: c.problem };
  let prof: ProfileEnv | null = null;
  const p = c.profile ? { ...c.profile, ...(o.effort ? { level: o.effort } : {}) } : null;
  if (o.effort) {
    if (p?.provider) {
      const providers = readProviders(o.settingsFile);
      const prov = providers.find((x) => x.id === p.provider);
      const pm = prov?.models.find((m) => m.id === p.model) ?? null;
      const why = validateClaudeEffort(o.effort, { isProvider: true, providerModel: pm, providerName: prov?.name, modelId: p.model });
      if (why) return { problem: why };
    } else {
      const syntheticOpt: ModelOption | null =
        !o.claudeModels && c.efforts !== undefined
          ? { value: c.model, name: c.name, resolved: c.resolvedModel ?? '', efforts: c.efforts.filter(isEffortLevel) as EffortLevel[] }
          : null;
      const why = validateClaudeEffort(o.effort, {
        isProvider: false,
        modelId: c.model,
        claudeModels: o.claudeModels,
        claudeOption: syntheticOpt,
      });
      if (why) return { problem: why };
    }
  }
  if (p) {
    const launch = launchForProfile(p, o.session, {
      settingsFile: o.settingsFile,
      env: o.env,
      keyCommand: o.keyCommand,
      bridge: agentBridge(o.env),
      anthropicBridge: liveAgentBridge(o.env) !== null,
      strictEffort: Boolean(o.effort),
    });
    if (launch && 'problem' in launch) return launch;
    prof = launch ?? (p.level && isEffortLevel(p.level) ? { env: { CLAUDE_CODE_EFFORT_LEVEL: p.level }, unset: [] } : null);
  } else if (o.effort && isEffortLevel(o.effort)) prof = { env: { CLAUDE_CODE_EFFORT_LEVEL: o.effort }, unset: [] };
  const settings = readSettings(o.settingsFile);
  let env: NodeJS.ProcessEnv;
  try {
    env = sessionEnv(callerBase(o.env), {}, chatEffortEnv(settings), prof, o.network ?? o.settingsFile);
  } catch (e) {
    return { problem: (e as Error).message };
  }
  // the agent is no session of the task: QED's hooks would give it the task's context and hold its answer (Stop)
  env.QED_HOOK_SKIP = '1';
  // its own agents reach the same board's translator
  env[AGENT_BRIDGE_ENV] = agentBridge(o.env);
  // the invariant of every launch (launch.ts): an address of a provider only with its key command
  if (env.ANTHROPIC_BASE_URL && !prof?.keyHelper && !ownKey(env)) return { problem: 'адрес провайдера без ключа — токен подписки ушёл бы чужому серверу → проверь провайдера в настройках доски' };
  const args = ['-p', '--output-format', 'json', ...(o.resume ? ['--resume', o.session, '--system-prompt-snapshot', 'off'] : ['--session-id', o.session]), '--model', c.model];
  const file = p ? profileFile(profilesDir(o.settingsFile), p.id) : '';
  const instructions = !!p && !o.noPrompt && profileUsesBackgroundPrompt(p) && fs.existsSync(file);
  if (instructions) args.push('--append-system-prompt-file', file);
  const access = subagentAccessFromMode(o.mode);
  const readOnly = access !== 'full';
  const deny = [
    ...(access === 'sandbox'
      ? CLAUDE_OFFLINE_READONLY_DENY_TOOLS
      : access === 'read-only'
        ? [...CLAUDE_SUBAGENT_DENY_TOOLS, ...CLAUDE_READONLY_DENY_TOOLS]
        : CLAUDE_SUBAGENT_DENY_TOOLS),
    ...mcpDenyRules(settings.blocked_mcps),
  ];
  if (access === 'read-only') args.push('--append-system-prompt', SUBAGENT_READONLY_WARNING);
  if (readOnly) args.push('--strict-mcp-config');
  args.push('--permission-mode', childPermissionMode(settings.agent_permissions === 'full', readOnly, o.mode), '--settings', JSON.stringify({ permissions: { deny } }));
  return { args: prof?.keyHelper ? argsWithKeyHelper(args, prof.keyHelper) : args, env, instructions };
}

/** The end of an agent's run, as `claude -p --output-format json` tells it. */
export interface AgentResult {
  session_id: string;
  result: string;
  is_error: boolean;
  turns: number | null;
  duration_ms: number | null;
  /** the tokens per model of the answer (`modelUsage`, else `usage` under the choice's model) */
  usage: ChatUsage;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The last JSON object of `out` with `type: "result"`; null — none. */
export function parseAgentResult(out: string, model: string, session: string): AgentResult | null {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (const l of lines.reverse()) {
    let v: unknown;
    try {
      v = JSON.parse(l);
    } catch {
      continue;
    }
    if (!isObj(v) || v.type !== 'result') continue;
    const usage: ChatUsage = {};
    if (isObj(v.modelUsage)) {
      for (const [name, u] of Object.entries(v.modelUsage)) {
        if (!isObj(u)) continue;
        usage[name] = { input: num(u.inputTokens), output: num(u.outputTokens), cache_read: num(u.cacheReadInputTokens), cache_write: num(u.cacheCreationInputTokens), requests: 0 };
      }
    }
    if (!Object.keys(usage).length && isObj(v.usage)) {
      const u = v.usage;
      usage[model] = { input: num(u.input_tokens), output: num(u.output_tokens), cache_read: num(u.cache_read_input_tokens), cache_write: num(u.cache_creation_input_tokens), requests: 0 };
    }
    return {
      session_id: typeof v.session_id === 'string' && v.session_id ? v.session_id : session,
      result: typeof v.result === 'string' ? v.result : '',
      is_error: v.is_error === true,
      turns: typeof v.num_turns === 'number' ? v.num_turns : null,
      duration_ms: typeof v.duration_ms === 'number' ? v.duration_ms : null,
      usage,
    };
  }
  return null;
}

/** The money of an agent on a provider by its prices (Claude Code counts a model it does not know at Claude's, ~100× more); null — the subscription or no prices. */
export function agentMoney(c: AgentChoice, usage: ChatUsage, providers: readonly Provider[]): { amount: number; currency: PriceCurrency } | null {
  const pid = c.profile?.provider;
  const p = pid ? providers.find((x) => x.id === pid) : null;
  if (!p) return null;
  const m = usageMoney(usage, p.models, c.model);
  return m.amount == null ? null : { amount: m.amount, currency: p.currency };
}

/** «вход 12 400 (из кэша 80%), выход 800» of all the models of the run. */
export function tokensLine(usage: ChatUsage): string {
  let input = 0;
  let read = 0;
  let output = 0;
  for (const t of Object.values(usage)) {
    input += t.input + t.cache_read + t.cache_write;
    read += t.cache_read;
    output += t.output;
  }
  const n = (x: number) => x.toLocaleString('ru-RU');
  return `вход ${n(input)}${read ? ` (из кэша ${Math.round((read / input) * 100)}%)` : ''}, выход ${n(output)}`;
}

/** Runs Claude Code with `l` in `cwd`, the task on stdin; resolves with its stdout and stderr, never rejects. */
export function runClaude(l: AgentLaunch, cwd: string, task: string, timeoutMs: number): Promise<{ code: number | null; out: string; err: string; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const c = claudeLaunch(l.args, l.env);
      child = spawn(c.file, c.args, { cwd, env: l.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, out: '', err: '', timedOut: false, spawnError: (e as Error).message });
      return;
    }
    let out = '';
    let err = '';
    let timedOut = false;
    let settled = false;
    const kill = () => killChild(child);
    // the caller stopped (its Bash killed, Ctrl+C): the agent goes with it, not on in the background
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    for (const s of signals) process.on(s, kill);
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    timer.unref?.();
    const finish = (r: { code: number | null; spawnError?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of signals) process.off(s, kill);
      resolve({ ...r, out, err, timedOut });
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => (out += d));
    child.stderr?.on('data', (d: string) => (err += d));
    child.on('error', (e) => finish({ code: null, spawnError: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'Claude Code не найден → установи его' : e.message }));
    child.on('close', (code) => finish({ code }));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(task);
  });
}

export interface AgentCommandOptions {
  /** positional sub-action: `start` (async launch) or `wait` (wait for async child) */
  action?: string;
  /** positional target id for `qed agent wait <id>` */
  target?: string;
  /** subagent environment: `claude` | `codex` (default `claude`) */
  agent?: string;
  /** T-293: a role of the board's settings (`--role`): its agent, model, level and rights */
  role?: string;
  /** short description for the parent chat plaque (`--desc`) */
  desc?: string;
  /** start asynchronously and print session id (`--detach` / `start`) */
  detach?: boolean;
  model?: string;
  /** QED provider id or display name (`--provider`) */
  provider?: string;
  list?: boolean;
  stdin?: boolean;
  /** `--prompt-file <path>`: read UTF-8 prompt from file (T-306) */
  promptFile?: string;
  text?: string;
  /** commander's `--no-prompt`: false — without the profile's instructions */
  prompt?: boolean;
  effort?: string;
  mode?: string;
  resume?: string;
  timeout?: string;
  json?: boolean;
  /** the folder the agent works in (`--repo`, else the caller's) */
  cwd?: string;
  /** tests: override restart reconnect budget/delays in pollSubagent */
  retryBudgetMs?: number;
  retryDelayMs?: number;
  retry404GraceMs?: number;
  /** tests */
  settingsFile?: string;
  env?: NodeJS.ProcessEnv;
  readStdin?: () => string;
  keyCommand?: (id: string) => string;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAIT_SLICE_MS = 25_000;
/** How long `pollSubagent` retries transient connection drops / 502-504 during a QED server restart (T-306). */
const RESTART_RETRY_BUDGET_MS = 30_000;
/** Extra grace for a transient 404 right after a server restart disconnect before `adoptPtys()` finishes. */
const RESTART_404_GRACE_MS = 5_000;
const RESTART_RETRY_MAX_DELAY_MS = 1_500;

function serverPortOf(env: NodeJS.ProcessEnv): number | null {
  const port = Number(env.QED_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function parentSessionOf(env: NodeJS.ProcessEnv): string {
  return typeof env.QED_SESSION === 'string' ? env.QED_SESSION.trim() : '';
}

async function fetchCodexModels(port: number | null, settingsFile: string, env: NodeJS.ProcessEnv): Promise<{ models: CodexModel[]; problem?: string }> {
  if (port) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${ROUTES.codexModels}`, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const body = (await res.json()) as Partial<CodexModelsResponse>;
        if (Array.isArray(body.models)) return { models: body.models, ...(body.problem ? { problem: body.problem } : {}) };
      }
    } catch {
      /* fall through to provider models */
    }
  }
  const providers = readProviders(settingsFile);
  return { models: providerCodexModels(providers, (sid) => serviceById(sid, env)) };
}

/** One Codex model line for `list_agents` and `qed agent --list`, including provider id and real per-model efforts. */
export function codexChoiceLine(m: CodexModel): string {
  const where = m.provider ? `${m.provider_name ?? m.provider} (provider: ${m.provider}), ${m.value}` : m.value !== m.name ? m.value : '';
  const levels = formatModelEffortsText(m.efforts, { defaultEffort: m.default_effort });
  const tail = [where, levels].filter(Boolean).join(' · ');
  return `${m.value} «${m.name}»${tail ? ` — ${tail}` : ''}`;
}

const AGY_PROBLEM_TEXT: Record<string, string> = {
  'no-agy': 'Antigravity не найден',
  'no-login': 'не выполнен вход в Antigravity',
  timeout: 'Antigravity не ответил вовремя',
  failed: 'не удалось получить список',
};

async function fetchAgyModels(port: number | null, settingsFile: string): Promise<{ models: AgyModel[]; problem?: string }> {
  if (port) {
    try {
      // Cold `agy models` takes ~6 s on agy 1.5.14; cached answers return in milliseconds
      const res = await fetch(`http://127.0.0.1:${port}${ROUTES.agyModels}`, { signal: AbortSignal.timeout(20_000) });
      if (res.ok) {
        const body = (await res.json()) as Partial<AgyModelsResponse>;
        if (Array.isArray(body.models)) {
          const problem = body.problem ? (AGY_PROBLEM_TEXT[body.problem] ?? body.problem) : undefined;
          return { models: body.models, ...(problem ? { problem } : {}) };
        }
      }
    } catch {
      /* fall through to provider models */
    }
  }
  return { models: providerAgyModels(readProviders(settingsFile)), ...(!port ? { problem: 'список моделей Antigravity доступен из сессии доски QED (нет QED_PORT)' } : {}) };
}

/** One Antigravity model line for `list_agents` and `qed agent --list`, including provider id and real per-model efforts. */
export function agyChoiceLine(m: AgyModel): string {
  const where = m.provider ? `${m.provider_name ?? m.provider} (provider: ${m.provider}), ${m.id}` : '';
  const levels = formatModelEffortsText(m.efforts, { defaultEffort: m.default_effort });
  const tail = [where, levels].filter(Boolean).join(' · ');
  return `${m.id} «${m.name}»${tail ? ` — ${tail}` : ''}`;
}

async function parseErrorBody(res: Response): Promise<{ error: string; details?: string[] }> {
  try {
    const body = (await res.json()) as { error?: unknown; details?: unknown };
    const error = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : `ошибка сервера (HTTP ${res.status})`;
    const details = Array.isArray(body.details) ? body.details.filter((d): d is string => typeof d === 'string' && !!d.trim()) : undefined;
    return { error, ...(details?.length ? { details } : {}) };
  } catch {
    return { error: `ошибка сервера (HTTP ${res.status})` };
  }
}

async function cancelSubagentOnServer(port: number, sessionId: string): Promise<string | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${ROUTES.subagents}/${encodeURIComponent(sessionId)}?only_unstarted=1`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(2_000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { status?: unknown } | null;
      if (typeof body?.status === 'string') return body.status;
    }
  } catch {
    /* best effort when caller is shutting down */
  }
  return null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    // Between two HTTP requests this can be the standalone CLI's last live handle.
    // Unref would let Node exit successfully with an empty answer before reconnecting.
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** POST may already have launched the agent. Only retry a read, never the launch or a local fallback. */
async function recoverLaunch(port: number, parent: string, request: string, o: AgentCommandOptions): Promise<Omit<SubagentStartResponse, 'session'>> {
  const query = new URLSearchParams({ parent, request_id: request });
  const deadline = Date.now() + (o.retryBudgetMs ?? RESTART_RETRY_BUDGET_MS);
  let delay = o.retryDelayMs ?? 250;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${ROUTES.subagents}?${query}`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const found = (await response.json()) as SubagentStartResponse;
        if (SESSION_ID_RE.test(found.session_id) && isSubagentProgram(found.agent)) return found;
        break;
      }
      if (response.status < 500) break;
    } catch { /* listener not back yet */ }
    await sleepAbortable(Math.min(delay, Math.max(0, deadline - Date.now())));
    delay = Math.min(delay * 2, RESTART_RETRY_MAX_DELAY_MS);
  }
  throw new Error('Сервер QED не подтвердил запуск. Не повторяй поручение. Проверь номера субагентов через list_agents с children: true.');
}

async function pollSubagent(
  port: number,
  sessionId: string,
  timeoutMs: number,
  o: AgentCommandOptions,
  out: (s: string) => void,
  err: (s: string) => void,
  cancelOnSignal = false,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const retryBudgetMs = o.retryBudgetMs ?? RESTART_RETRY_BUDGET_MS;
  const retry404GraceMs = o.retry404GraceMs ?? RESTART_404_GRACE_MS;
  const baseRetryDelayMs = o.retryDelayMs ?? 250;
  const parent = parentSessionOf(o.env ?? process.env);
  const parentParam = parent ? `&parent=${encodeURIComponent(parent)}` : '';
  let last: SubagentWaitResponse | null = null;
  let cancelled = false;
  let activeAbort: AbortController | null = null;
  let outageSince: number | null = null;
  let reconnect404Since: number | null = null;
  let retryAttempt = 0;
  const sleepAc = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const onSignal = () => {
    if (cancelled) return;
    cancelled = true;
    activeAbort?.abort();
    sleepAc.abort();
  };
  if (cancelOnSignal) {
    for (const s of signals) process.on(s, onSignal);
  }
  const retryOrThrow = async (reason: string): Promise<void> => {
    const now = Date.now();
    outageSince ??= now;
    const elapsed = now - outageSince;
    const leftBudget = retryBudgetMs - elapsed;
    const leftDeadline = deadline - now;
    if (leftBudget <= 0 || leftDeadline <= 0) {
      throw new Error(`связь с сервером QED прервалась при ожидании субагента ${sessionId}: ${reason} (продолжить ожидание — qed agent wait ${sessionId})`);
    }
    const delay = Math.min(baseRetryDelayMs * Math.pow(2, Math.min(retryAttempt, 3)), RESTART_RETRY_MAX_DELAY_MS, leftBudget, leftDeadline);
    retryAttempt++;
    await sleepAbortable(delay, sleepAc.signal);
  };
  try {
    for (;;) {
      if (cancelled) break;
      const left = deadline - Date.now();
      if (left <= 0) {
        const mins = Math.max(1, Math.round(timeoutMs / 60_000));
        throw new Error(`субагент не ответил за ${mins} мин (разговор агента ${sessionId}; продолжить ожидание — qed agent wait ${sessionId} --timeout ${mins})`);
      }
      const slice = Math.min(WAIT_SLICE_MS, Math.max(100, left));
      const ac = new AbortController();
      activeAbort = ac;
      const timer = setTimeout(() => ac.abort(), slice + 15_000);
      timer.unref?.();
      let res: Response;
      try {
        const syncParam = cancelOnSignal ? '&sync=1' : '';
        res = await fetch(`http://127.0.0.1:${port}${ROUTES.subagents}/${encodeURIComponent(sessionId)}/wait?timeout=${slice}${syncParam}${parentParam}`, {
          signal: ac.signal,
        });
      } catch (e) {
        if (cancelled) break;
        await retryOrThrow((e as Error).message);
        continue;
      } finally {
        clearTimeout(timer);
        if (activeAbort === ac) activeAbort = null;
      }
      if (cancelled) break;
      if (!res.ok) {
        // Server restarting/reloading: retry transient 502/503/504 within budget
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          await retryOrThrow(`HTTP ${res.status}`);
          continue;
        }
        // Brief 404 grace ONLY immediately after a disconnect (e.g. older server still finishing adoptPtys)
        if (res.status === 404 && outageSince !== null) {
          reconnect404Since ??= Date.now();
          if (Date.now() - reconnect404Since < retry404GraceMs) {
            await retryOrThrow('HTTP 404');
            continue;
          }
        }
        const info = await parseErrorBody(res);
        if (res.status === 400 || res.status === 404 || res.status === 409) throw new ValidationFailure(info.details ?? [info.error]);
        throw new Error(info.error);
      }
      let parsed: SubagentWaitResponse;
      try {
        parsed = (await res.json()) as SubagentWaitResponse;
      } catch (e) {
        if (cancelled) break;
        await retryOrThrow((e as Error).message);
        continue;
      }
      outageSince = null;
      reconnect404Since = null;
      retryAttempt = 0;
      last = parsed;
      if (last.status !== 'running' || last.phase === 'waiting_parent') break;
    }
    if (cancelled) {
      const kept = await cancelSubagentOnServer(port, sessionId);
      if (kept === 'running' || kept === 'needs_input') {
        const why = kept === 'needs_input' ? 'ждёт подтверждения пользователя' : 'продолжает работу';
        throw new Error(`ожидание субагента прервано, но он ${why} (разговор агента ${sessionId}; дождаться — qed agent wait ${sessionId})`);
      }
      throw new Error(`вызов субагента отменён (разговор агента ${sessionId})`);
    }
  } finally {
    if (cancelOnSignal) {
      for (const s of signals) process.off(s, onSignal);
    }
  }
  if (!last) throw new Error(`субагент не дал ответа (разговор агента ${sessionId})`);

  if (last.phase === 'waiting_parent' && last.pending_question) {
    if (o.json) {
      out(JSON.stringify({ ...last, waiting_parent: true }) + '\n');
      return;
    }
    const kind = last.pending_question.kind === 'blocker' ? 'блокер' : 'вопрос';
    out(`Субагент (${AGENT_LABEL[last.agent]}) на паузе и ждёт ответа родителя (${kind}):\n${last.pending_question.message}\n`);
    err(`разговор агента ${last.session_id} (ответить — qed agent --resume ${last.session_id} --agent ${last.agent} --stdin)\n`);
    return;
  }
  if (last.status === 'needs_input') {
    if (o.json) {
      out(JSON.stringify({ ...last, needs_input: true }) + '\n');
      return;
    }
    const perm = last.permission;
    const what = perm
      ? `${toolLabel(perm.tool)}${perm.title ? `: ${perm.title}` : ''}`
      : last.needs_input_reason || 'подтверждение действия';
    const desc = last.description ? ` «${last.description}»` : '';
    const where =
      last.agent === 'claude'
        ? 'открой плашку субагента в чате (кнопки «Разрешить» / «Запретить» или вкладка «Терминал»)'
        : 'открой плашку субагента в чате и ответь на запрос';
    out(`Субагент${desc} (${AGENT_LABEL[last.agent]}) ждёт подтверждения пользователя: ${what}.\nГде подтвердить: ${where}.\n`);
    err(`разговор агента ${last.session_id} (после подтверждения продолжить ожидание — qed agent wait ${last.session_id})\n`);
    return;
  }
  if (last.status === 'interrupted') {
    if (o.json) {
      out(JSON.stringify({ ...last, interrupted: true }) + '\n');
      return;
    }
    out(`Субагент остановлен пользователем (разговор агента ${last.session_id}). Не перезапускай его без просьбы пользователя.\n`);
    err(`разговор агента ${last.session_id} (остановлен пользователем; продолжить — qed agent --resume ${last.session_id} --agent ${last.agent} --stdin)\n`);
    return;
  }
  if (last.status === 'failed' || last.status === 'stopped') {
    throw new Error(`субагент (${AGENT_LABEL[last.agent]}) не дал ответа: ${last.error || last.status} (разговор агента ${last.session_id})`);
  }
  if (o.json) {
    out(JSON.stringify(last) + '\n');
    return;
  }
  if (last.result) out(last.result.endsWith('\n') ? last.result : `${last.result}\n`);
  const secs = last.duration_ms != null ? `${Math.round(last.duration_ms / 1000)} с` : '';
  const tok = last.usage && Object.keys(last.usage).length ? tokensLine(last.usage) : '';
  const stats = [tok, secs].filter(Boolean).join('; ');
  if (stats) err(`итог агента: ${stats}\n`);
  const modelFlag = o.model ? ` --model ${o.model}` : '';
  err(`разговор агента ${last.session_id} (продолжить — qed agent --resume ${last.session_id} --agent ${last.agent}${modelFlag} --stdin)\n`);
}

/** Claude Code's models for the menu: the caller's provider off, so the list is the subscription's. */
async function claudeModels(env: NodeJS.ProcessEnv, cwd: string): Promise<{ models: ModelOption[] | null; problem?: string }> {
  const r = await readClaudeModels({ cwd, baseEnv: callerBase(env) });
  return 'models' in r ? { models: r.models } : { models: null, problem: r.detail };
}

/** `qed agent`: `--list` — the choices; else live subagent through board server (or standalone `claude -p` fallback). */
export async function agentCommand(o: AgentCommandOptions): Promise<void> {
  const env = o.env ?? process.env;
  const settingsFile = o.settingsFile ?? settingsPath(env);
  const cwd = o.cwd ?? process.cwd();
  const out = o.out ?? ((s: string) => void process.stdout.write(s));
  const err = o.err ?? ((s: string) => void process.stderr.write(s));
  const port = serverPortOf(env);
  const parentSession = parentSessionOf(env);

  if (o.agent !== undefined) {
    if (!isSubagentProgram(o.agent)) {
      throw new ValidationFailure([`среда субагента «${o.agent}» не поддерживается → укажи claude, codex или antigravity (флаг --agent)`]);
    }
  }
  const wantAgent: SubagentProgram | undefined = o.agent as SubagentProgram | undefined;

  if (o.action !== undefined && o.action !== 'start' && o.action !== 'wait') {
    throw new ValidationFailure([`неизвестное действие «${o.action}» → используй qed agent [start|wait <номер>]`]);
  }

  if (o.action === 'wait') {
    const id = (o.target ?? '').trim().toLowerCase();
    const problems: string[] = [];
    if (!SESSION_ID_RE.test(id)) problems.push('нужен номер разговора субагента → qed agent wait <номер из qed agent start>');
    const minutes = o.timeout === undefined ? AGENT_TIMEOUT_MIN : Number(o.timeout);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > AGENT_TIMEOUT_MAX_MIN) {
      problems.push(`сколько ждать — минуты числом от 1 до ${AGENT_TIMEOUT_MAX_MIN} (флаг --timeout)`);
    }
    if (!port) problems.push('ожидание субагента работает только из сессии доски QED (нет QED_PORT)');
    if (problems.length) throw new ValidationFailure(problems);
    await pollSubagent(port!, id, minutes * 60_000, o, out, err);
    return;
  }

  if (o.list) {
    const roles = readRoles(settingsFile);
    const profilesAll = readProfiles(settingsFile);
    const providerName = providerNameOf(settingsFile);
    const showClaude = !wantAgent || wantAgent === 'claude';
    const showCodex = wantAgent === 'codex' || (!wantAgent && port !== null);
    const showAgy = wantAgent === 'antigravity' || (!wantAgent && port !== null);
    const [claude, codex, agy] = await Promise.all([
      showClaude ? claudeModels(env, cwd) : Promise.resolve<{ models: ModelOption[] | null; problem?: string }>({ models: null }),
      showCodex ? fetchCodexModels(port, settingsFile, env) : Promise.resolve<{ models: CodexModel[]; problem?: string }>({ models: [] }),
      showAgy ? fetchAgyModels(port, settingsFile) : Promise.resolve<{ models: AgyModel[]; problem?: string }>({ models: [] }),
    ]);
    const choices = showClaude ? agentChoices(settingsFile, claude.models, env) : [];
    const codexProfiles = !wantAgent || wantAgent === 'codex' ? agentProfileChoices(settingsFile, 'codex', env, codex.models) : [];
    const agyProfiles = !wantAgent || wantAgent === 'antigravity' ? agentProfileChoices(settingsFile, 'antigravity', env, agy.models) : [];
    if (o.json) {
      out(
        JSON.stringify({
          roles: roles.map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, where: roleWhere(r, profilesAll, providerName), trigger: r.trigger, call: r.call, access: r.access })),
          ...(showClaude ? { choices: choices.map(({ profile: _p, ...c }) => c) } : {}),
          ...(showCodex || codexProfiles.length ? { codex_profiles: codexProfiles.map(({ profile: _p, ...c }) => c) } : {}),
          ...(showCodex ? { codex_models: codex.models } : {}),
          ...(showAgy || agyProfiles.length ? { agy_profiles: agyProfiles.map(({ profile: _p, ...c }) => c) } : {}),
          ...(showAgy ? { agy_models: agy.models } : {}),
          ...(claude.problem ? { claude_problem: claude.problem } : {}),
          ...(codex.problem ? { codex_problem: codex.problem } : {}),
          ...(showAgy && agy.problem ? { agy_problem: agy.problem } : {}),
        }) + '\n',
      );
      return;
    }
    const lines: string[] = [];
    const on = roles.filter((r) => r.enabled);
    if (on.length) {
      lines.push('Роли из настроек доски (--role):', ...on.map((r) => `  «${r.name}» — ${[ROLE_TRIGGER_LABEL[r.trigger], ROLE_CALL_LABEL[r.call], ROLE_ACCESS_LABEL[r.access], roleWhere(r, profilesAll, providerName)].join(' · ')}`));
    }
    if (showClaude) {
      for (const kind of ['profile', 'provider', 'claude'] as const) {
        const of = choices.filter((c) => c.kind === kind);
        if (!of.length) continue;
        lines.push(`${KIND_TITLE[kind]}:`, ...of.map((c) => `  ${choiceLine(c)}`));
      }
      if (claude.problem) lines.push(`модели Claude Code не прочитаны: ${claude.problem}`);
    }
    if (codexProfiles.length) {
      lines.push('Профили Codex (--agent codex):', ...codexProfiles.map((c) => `  ${choiceLine(c)}`));
    }
    if (showCodex) {
      if (codex.models.length) {
        lines.push('Модели Codex (--agent codex):', ...codex.models.map((m) => `  ${codexChoiceLine(m)}`));
      } else if (wantAgent === 'codex' && !codexProfiles.length) {
        lines.push(`модели Codex не прочитаны${codex.problem ? `: ${codex.problem}` : ''}`);
      }
    }
    if (agyProfiles.length) {
      lines.push('Профили Antigravity (--agent antigravity):', ...agyProfiles.map((c) => `  ${choiceLine(c)}`));
    }
    if (showAgy) {
      if (agy.models.length) {
        lines.push('Модели Antigravity (--agent antigravity):', ...agy.models.map((m) => `  ${agyChoiceLine(m)}`));
      } else if (wantAgent === 'antigravity' && !agyProfiles.length) {
        lines.push(`модели Antigravity не прочитаны${agy.problem ? `: ${agy.problem}` : ''}`);
      }
    }
    if (!lines.length) lines.push('выбирать не из чего: нет ни профилей, ни провайдеров, ни списка моделей');
    else lines.push(LIST_AGENTS_EFFORT_LEGEND);
    out(lines.join('\n') + '\n');
    return;
  }

  const detach = o.detach === true || o.action === 'start';
  const agent: SubagentProgram = wantAgent ?? 'claude';
  const canUseServer = port !== null && parentSession !== '';

  const problems: string[] = [];
  if (o.role !== undefined && (o.agent !== undefined || o.model !== undefined || o.provider !== undefined)) {
    problems.push('роль сама выбирает среду и модель → укажи одно: --role или --agent/--model');
  }
  if (o.provider !== undefined && !o.model) {
    problems.push('провайдер (--provider) указывается только вместе с моделью (--model)');
  }
  if (!canUseServer && (agent === 'codex' || agent === 'antigravity')) {
    problems.push(`живые субагенты ${AGENT_LABEL[agent]} работают только из сессии доски QED (нужны QED_PORT и QED_SESSION)`);
  }
  if (!canUseServer && detach) {
    problems.push('режим start/--detach работает только из сессии доски QED (нужны QED_PORT и QED_SESSION)');
  }
  if (!canUseServer && !o.model && !o.role) {
    problems.push('модель не названа → укажи пункт выбора модели (флаг --model, список — qed agent --list)');
  }
  const sources = Number(Boolean(o.stdin)) + Number(o.text !== undefined) + Number(o.promptFile !== undefined);
  if (sources > 1) problems.push('укажи одно: задачу --text, --stdin или --prompt-file');
  if (sources === 0) problems.push('задачи нет → передай её через stdin (--stdin), файл (--prompt-file) или текстом (--text)');
  if (o.promptFile !== undefined && !o.promptFile.trim()) problems.push('путь к файлу задачи пустой (флаг --prompt-file)');
  if (o.effort !== undefined && !isProfileLevel(o.effort)) problems.push(unknownEffortError(o.effort));
  if (o.mode !== undefined && !(AGENT_MODES as readonly string[]).includes(o.mode)) problems.push(`режим разрешений «${o.mode}» не знаю → один из: ${AGENT_MODES.join(', ')}`);
  if (o.resume !== undefined && !SESSION_ID_RE.test(o.resume)) problems.push('номер разговора агента не похож на номер сессии → возьми его из строки «разговор агента …» прошлого запуска');
  const minutes = o.timeout === undefined ? AGENT_TIMEOUT_MIN : Number(o.timeout);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > AGENT_TIMEOUT_MAX_MIN) problems.push(`сколько ждать — минуты числом от 1 до ${AGENT_TIMEOUT_MAX_MIN} (флаг --timeout)`);
  if (problems.length) throw new ValidationFailure(problems);
  let rawTask: string;
  if (o.promptFile !== undefined) {
    const filePath = path.resolve(cwd, o.promptFile.trim());
    try {
      rawTask = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new ValidationFailure([`файл задачи не найден: ${filePath}`]);
      throw new ValidationFailure([`файл задачи не прочитан (${filePath}): ${(e as Error).message}`]);
    }
  } else {
    rawTask = o.stdin ? (o.readStdin ?? readStdinUtf8)() : (o.text ?? '');
  }
  const task = rawTask.trim();
  if (!task) throw new ValidationFailure(['задача пустая → опиши агенту, что сделать']);

  if (canUseServer) {
    const requestId = randomUUID();
    const reqBody: CreateSubagentRequest = {
      parent_session: parentSession,
      request_id: requestId,
      ...(wantAgent ? { agent: wantAgent } : {}),
      prompt: task,
      ...(o.model ? { model: o.model } : {}),
      ...(o.provider ? { provider: o.provider } : {}),
      ...(o.role ? { role: o.role } : {}),
      ...(o.desc ? { desc: o.desc } : {}),
      ...(o.resume ? { resume: o.resume } : {}),
      ...(o.prompt === false ? { no_prompt: true } : {}),
      ...(o.effort ? { effort: o.effort as ProfileLevel } : {}),
      ...(o.mode ? { mode: o.mode } : {}),
      ...(cwd ? { cwd } : {}),
      ...(detach ? { detach: true } : {}),
    };
    let res: Response | null = null;
    try {
      res = await fetch(`http://127.0.0.1:${port}${ROUTES.subagents}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(45_000),
      });
    } catch { /* lost response: recover the original launch below */ }

    // Only an older server without the route is safe for the legacy standalone fallback.
    const legacy = res?.status === 404 && !o.resume && agent === 'claude' && !detach && (o.model || o.role)
      && /^(no route|not found|маршрут POST \S+ не найден)$/i.test((await parseErrorBody(res.clone())).error);
    if (!legacy) {
      if (res && !res.ok) {
        const info = await parseErrorBody(res);
        if (res.status === 400 || res.status === 404 || res.status === 409) throw new ValidationFailure(info.details ?? [info.error]);
        throw new Error(info.error);
      }
      const started: Omit<SubagentStartResponse, 'session'> = await res?.json().catch(() => null)
        ?? await recoverLaunch(port!, parentSession, requestId, o);
      if (detach) {
        if (o.json) {
          out(JSON.stringify(started) + '\n');
        } else {
          out(`${started.session_id}\n`);
          const label = started.choice_name || started.model || AGENT_LABEL[started.agent];
          err(`субагент «${label}» (${AGENT_LABEL[started.agent]}) запущен · ждать: qed agent wait ${started.session_id}\n`);
        }
        return;
      }
      if (!o.json) {
        const label = started.choice_name || started.model || AGENT_LABEL[started.agent];
        err(`${started.role ? `роль «${started.role}»: ` : ''}субагент «${label}» (${AGENT_LABEL[started.agent]}): разговор ${started.session_id}\n`);
      }
      await pollSubagent(port!, started.session_id, minutes * 60_000, o, out, err, true);
      return;
    }
  }

  // Standalone offline fallback (`claude -p`, T-163); a role (T-293) — of Claude Code only, its model, level and rights
  const role = o.role !== undefined ? standaloneRole(o.role, settingsFile) : null;
  const query = role?.query ?? o.model ?? '';
  if (role?.effort && o.effort === undefined) o = { ...o, effort: role.effort };
  if (role?.plan) {
    if (o.mode !== undefined && subagentAccessFromMode(o.mode) === 'full') {
      throw new ValidationFailure([`роль «${role.name}» только советует → без --mode или --mode read-only / sandbox`]);
    }
    o = { ...o, mode: subagentAccessFromMode(o.mode) === 'sandbox' ? 'sandbox' : 'read-only' };
  }
  let providerId: string | null = null;
  if (o.provider !== undefined) {
    const resolved = resolveProviderId(o.provider, readProviders(settingsFile));
    if (typeof resolved !== 'string') throw new ValidationFailure([resolved.error]);
    providerId = resolved;
  }
  const q = norm(query);
  const coldChoices = agentChoices(settingsFile, null, env);
  // Check exact profile/synthetic ID first (never needs Claude catalog unless validating explicit native effort)
  const exactColdId = !providerId ? coldChoices.filter((c) => c.id.toLowerCase() === q) : [];
  let loadedClaude: ModelOption[] | null = null;
  let picked: AgentChoice | string[];
  if (exactColdId.length === 1) {
    picked = exactColdId[0];
    if (!picked.profile?.provider && o.effort !== undefined) {
      loadedClaude = (await claudeModels(env, cwd)).models;
    }
  } else {
    // Check Codex/Antigravity profiles before spawning `claude` when query clearly targets an offline non-Claude profile
    if (!providerId && !coldChoices.some((c) => norm(c.name) === q || (c.kind !== 'profile' && c.model.toLowerCase() === q))) {
      const other = pickChoice(query, [...agentProfileChoices(settingsFile, 'codex', env), ...agentProfileChoices(settingsFile, 'antigravity', env)], { catalogEmpty: true });
      if (!Array.isArray(other) && other.profile) {
        const a = profileAgent(other.profile);
        throw new ValidationFailure([`профиль «${other.name}» создан для ${AGENT_LABEL[a]} — живые субагенты ${AGENT_LABEL[a]} работают только из сессии доски QED (нужны QED_PORT и QED_SESSION)`]);
      }
    }
    const claude = await claudeModels(env, cwd);
    loadedClaude = claude.models;
    const choices = agentChoices(settingsFile, claude.models, env);
    picked = pickChoice(query, choices, { providerId, catalogEmpty: !claude.models?.length });
    if (Array.isArray(picked) && !providerId) {
      const other = pickChoice(query, [...agentProfileChoices(settingsFile, 'codex', env), ...agentProfileChoices(settingsFile, 'antigravity', env)], { catalogEmpty: true });
      if (!Array.isArray(other) && other.profile) {
        const a = profileAgent(other.profile);
        throw new ValidationFailure([`профиль «${other.name}» создан для ${AGENT_LABEL[a]} — живые субагенты ${AGENT_LABEL[a]} работают только из сессии доски QED (нужны QED_PORT и QED_SESSION)`]);
      }
      // no list of Claude Code: a concrete model id goes as it is without hijacking profiles
      if (!claude.models?.length && isModelValue(query.trim())) {
        picked = { id: query.trim(), name: query.trim(), kind: 'claude', model: query.trim(), provider: null, providerId: null, instructions: false };
      }
    }
  }
  if (Array.isArray(picked)) throw new ValidationFailure(picked);
  const c = picked;
  const session = o.resume ?? randomUUID();
  const l = agentLaunch(c, {
    settingsFile,
    network: c.profile?.provider ? undefined : await networkForLaunch(settingsFile, 'claude'),
    env,
    session,
    resume: o.resume !== undefined,
    noPrompt: o.prompt === false,
    effort: o.effort as ProfileLevel | undefined,
    claudeModels: loadedClaude,
    mode: o.mode as (typeof AGENT_MODES)[number] | undefined,
    keyCommand: o.keyCommand,
  });
  if ('problem' in l) throw new ValidationFailure([`агент «${c.name}» не запустить: ${l.problem}`]);
  const where = c.provider ? `${c.provider}, ${c.model}` : `Claude Code по подписке, ${c.model}`;
  if (!o.json) err(`агент «${c.name}»: ${where}, ${l.instructions ? 'с инструкциями профиля' : 'без инструкций'}\n`);

  const startedAt = Date.now();
  const run = await runClaude(l, cwd, task, minutes * 60_000);
  const r = parseAgentResult(run.out, c.model, session);
  if (role) {
    const status = run.spawnError || run.timedOut || !r || r.is_error ? 'failed' : 'done';
    appendRoleCall(
      {
        at: new Date(startedAt).toISOString(),
        project: cwd,
        task: env.QED_TASK?.trim() || null,
        session: env.QED_SESSION?.trim() || env.CLAUDE_CODE_SESSION_ID?.trim() || '',
        child: r?.session_id ?? session,
        role: role.id,
        role_name: role.name,
        agent: 'claude',
        model: c.name,
        mode: role.plan ? 'plan' : 'edit',
        reason: o.desc?.trim() || task.split(/\r?\n/)[0].slice(0, 160),
        status,
        duration_ms: Date.now() - startedAt,
        result: r?.result || run.spawnError || (run.timedOut ? 'не ответил вовремя' : ''),
      },
      roleLogNextTo(settingsFile),
    );
  }
  if (run.spawnError) throw new Error(`агент «${c.name}» не запустился: ${run.spawnError}`);
  const why = (s: string) => s.trim().split(/\r?\n/).find(Boolean)?.slice(0, 300) ?? '';
  if (run.timedOut) throw new Error(`агент «${c.name}» не ответил за ${minutes} мин — остановлен (разговор агента ${r?.session_id ?? session}; ждать дольше — флаг --timeout)`);
  if (!r) throw new Error(`агент «${c.name}» не дал ответа (код ${run.code ?? '—'})${why(run.err) ? `: ${why(run.err)}` : ''}`);
  if (r.is_error) throw new Error(`агент «${c.name}» ответил ошибкой: ${why(r.result) || why(run.err) || 'без слов'} (разговор агента ${r.session_id})`);
  const money = agentMoney(c, r.usage, readProviders(settingsFile));
  if (o.json) {
    const { profile: _p, ...choice } = c;
    out(JSON.stringify({ choice, instructions: l.instructions, session_id: r.session_id, result: r.result, turns: r.turns, duration_ms: r.duration_ms, usage: r.usage, money }) + '\n');
    return;
  }
  out(r.result.endsWith('\n') ? r.result : `${r.result}\n`);
  const secs = r.duration_ms != null ? `; ${Math.round(r.duration_ms / 1000)} с` : '';
  err(`токены агента: ${tokensLine(r.usage)}${money ? `; ≈ ${moneyLabel(money.amount, money.currency)}` : ''}${secs}\n`);
  err(`разговор агента ${r.session_id} (продолжить — qed agent --resume ${r.session_id} --model ${c.id} --stdin)\n`);
}

/**
 * A role for the run without the board (T-293): off — refused; a role of Codex or Antigravity — refused (their live
 * subagents need the board); no model chosen — refused (`claude -p` needs one). `query` — what `--model` would take.
 */
function standaloneRole(name: string, settingsFile: string): { id: string; name: string; query: string; effort: string | null; plan: boolean } {
  const roles = readRoles(settingsFile);
  const r = findRole(name, roles);
  if (!r) throw new ValidationFailure([`роли «${name}» нет в настройках доски → список: qed agent --list`]);
  if (!r.enabled) throw new ValidationFailure([`роль «${r.name}» выключена в настройках → сделай работу сам`]);
  const t = roleTarget(r, readProfiles(settingsFile));
  if (t.missing) throw new ValidationFailure([`у роли «${r.name}» удалён профиль → выбери её модель в настройках доски`]);
  if (t.agent !== 'claude') throw new ValidationFailure([`роль «${r.name}» работает в ${AGENT_LABEL[t.agent]} — живые субагенты ${AGENT_LABEL[t.agent]} работают только из сессии доски QED (нужны QED_PORT и QED_SESSION)`]);
  const query = r.profile ?? (r.provider && r.model ? providerModelProfileId(r.provider, r.model) : r.model);
  if (!query) throw new ValidationFailure([`у роли «${r.name}» не выбрана модель → выбери её в настройках доски или зови роль из сессии доски`]);
  return { id: r.id, name: r.name, query, effort: r.effort, plan: r.access === 'advice' };
}

function readStdinUtf8(): string {
  if (process.stdin.isTTY) throw new ValidationFailure(['--stdin: данных нет (stdin — терминал) → передай задачу конвейером или heredoc']);
  return fs.readFileSync(0, 'utf8');
}
