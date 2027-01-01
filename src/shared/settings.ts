/**
 * The board settings file `~/.qed/settings.json` (SPEC §«Раскладка», §«Интерфейс»; api.ts `BoardSettings`) — one for every project and
 * every board. Read by the server (the settings window, the model and effort of new sessions) and by `qed link` (its
 * model, profile and effort), written by the server and `qed setup`. A missing, broken or hand-edited file never stops a
 * session or a linking: a value this version does not know reads as «not chosen».
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_AGENT, DEFAULT_ANSWER_STYLE, DEFAULT_LONG_PASTE_FILE, DEFAULT_LONG_PASTE_MODE, DEFAULT_LONG_PASTE_THRESHOLD, DEFAULT_PROFILE_SEND_MODE, DEFAULT_SUBAGENT_DELIVERY, DISCORD_APP_ID_RE, DISCORD_LIST_MAX, IDLE_SLEEP_MINUTES_DEFAULT, IDLE_SLEEP_MINUTES_MAX, IDLE_SLEEP_MINUTES_MIN, LIMIT_WINDOWS_PER_AGENT_MAX, LONG_PASTE_THRESHOLD_MAX, LONG_PASTE_THRESHOLD_MIN, SUBAGENT_MAX_PER_PARENT_MAX, SUBAGENT_MAX_PER_PARENT_MIN, SUBAGENT_PER_PARENT_MAX, isAgentKind, isAgyEffort, isAnswerStyle, isCodexEffort, isEffortLevel, isLongPasteMode, isModelValue, isOptionalSkill, isProfileLevel, isProfilePromptMode, isProfileSendMode, isSubagentDeliveryMode, isValidLimitWindowKey, normalizeDiscordGameEntry, normalizeDiscordProjectEntry, PROFILE_ID_RE, PROFILE_NAME_MAX, PROFILES_MAX, providerModelProfileId, type AgentKind, type AgentRole, type AgyEffort, type BoardSettings, type CodexEffort, type EffortLevel, type LimitsWindowMap, type ModelProfile } from './api.js';
import { rolesFromRaw } from './roles.js';
import { validStorageDirInput } from './homeguard.js';
import { setStartAtTimeZoneReader, validTimeZone } from './startat.js';

// Keep the calendar browser-safe. CLI commands and the server use the local board's current preference.
setStartAtTimeZoneReader(() => readSettings().time_zone);

/** `~/.qed`; env QED_HOME overrides it (tests, a second setup). */
export function qedHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.QED_HOME || path.join(os.homedir(), '.qed');
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'settings.json');
}

/**
 * `~/.qed/server.log` — the server's journal when it runs without a console (`qed serve --log`: QED.exe, the shortcut
 * through conhost). QED.exe computes the same path itself (QED_HOME, else %USERPROFILE%\.qed).
 */
export function serverLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'server.log');
}

/** Only a missing file is a new installation. Mutations must never replace unreadable settings with defaults. */
export function readSettingsFile(file: string = settingsPath()): Record<string, unknown> {
  try {
    // TextDecoder accepts a Windows UTF-8 BOM, and fails on damaged text instead of silently replacing invalid bytes.
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
  }
  throw new Error('Настройки не прочитаны → проверь доступ к settings.json и формат JSON');
}

/** For display and existing consumers that tolerate missing preferences. Do not write this fallback to disk. */
export function readSettingsRaw(file: string): Record<string, unknown> {
  try { return readSettingsFile(file); } catch { return {}; }
}

function idleSleepMinutesOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= IDLE_SLEEP_MINUTES_MIN && v <= IDLE_SLEEP_MINUTES_MAX ? v : IDLE_SLEEP_MINUTES_DEFAULT;
}

function longPasteThresholdOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= LONG_PASTE_THRESHOLD_MIN && v <= LONG_PASTE_THRESHOLD_MAX
    ? v
    : DEFAULT_LONG_PASTE_THRESHOLD;
}

function subagentMaxPerParentOf(v: unknown): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= SUBAGENT_MAX_PER_PARENT_MIN && v <= SUBAGENT_MAX_PER_PARENT_MAX
    ? v
    : SUBAGENT_PER_PARENT_MAX;
}

function stringListOf(v: unknown, normalize: (item: unknown) => string | null): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (out.length >= DISCORD_LIST_MAX) break;
    const norm = normalize(item);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

function limitAgentsListOf(v: unknown): AgentKind[] {
  if (!Array.isArray(v)) return [];
  const out: AgentKind[] = [];
  for (const item of v) {
    if (isAgentKind(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeLimitWindowKey(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  const sep = trimmed.indexOf(':');
  const norm = sep < 0 ? trimmed : `${trimmed.slice(0, sep).trim()}:${trimmed.slice(sep + 1).trim()}`;
  return isValidLimitWindowKey(norm) ? norm : null;
}

function limitWindowMapOf(v: unknown): LimitsWindowMap {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: LimitsWindowMap = {};
  for (const [k, list] of Object.entries(v as Record<string, unknown>)) {
    if (!isAgentKind(k) || !Array.isArray(list)) continue;
    const keys: string[] = [];
    for (const item of list) {
      if (keys.length >= LIMIT_WINDOWS_PER_AGENT_MAX) break;
      const norm = normalizeLimitWindowKey(item);
      if (norm && !keys.includes(norm)) keys.push(norm);
    }
    if (keys.length) out[k] = keys;
  }
  return out;
}

export { validTimeZone };

export function validMcpName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) && value.toLowerCase() !== 'qed';
}

export function validUpdateSource(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(value);
}

export function validBridgeFamily(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

export function settingsFromRaw(raw: Record<string, unknown>): BoardSettings {
  const profileOf = (v: unknown): string | null => (typeof v === 'string' && PROFILE_ID_RE.test(v) ? v : null);
  // a profile and a model at once (a hand edit): the profile wins, the model reads as not chosen (T-211)
  const linkProfile = profileOf(raw.link_profile);
  const chatProfile = profileOf(raw.chat_profile);
  const codexProfile = profileOf(raw.codex_profile);
  const linkCodexProfile = profileOf(raw.link_codex_profile);
  const agyProfile = profileOf(raw.agy_profile);
  const linkAgyProfile = profileOf(raw.link_agy_profile);
  return {
    agent_permissions: raw.agent_permissions === 'full' ? 'full' : 'safe',
    blocked_mcps: Array.isArray(raw.blocked_mcps) ? [...new Set(raw.blocked_mcps.filter(validMcpName))].slice(0, 100) : [],
    disabled_skills: Array.isArray(raw.disabled_skills) ? [...new Set(raw.disabled_skills.filter(isOptionalSkill))] : [],
    // on unless switched off (T-373): ordinary subagents across Claude Code, Codex and Antigravity route to live QED board subagents
    board_subagents: raw.board_subagents !== false,
    // events unless switched to wait (T-391): non-blocking subagent delivery for Antigravity and Codex
    subagent_delivery: isSubagentDeliveryMode(raw.subagent_delivery) ? raw.subagent_delivery : DEFAULT_SUBAGENT_DELIVERY,
    // default 6 (T-409): maximum concurrent active child subagents per parent session
    subagent_max_per_parent: subagentMaxPerParentOf(raw.subagent_max_per_parent),
    // on unless switched off (T-376): protect home root (~) and OS system folders from stray writes across all 3 engines
    protect_home_root: raw.protect_home_root !== false,
    projects_dir: validStorageDirInput(raw.projects_dir) ? raw.projects_dir.trim() : null,
    artifacts_dir: validStorageDirInput(raw.artifacts_dir) ? raw.artifacts_dir.trim() : null,
    git_skip_hooks: raw.git_skip_hooks === true,
    git_trust_directories: raw.git_trust_directories === true,
    updates_enabled: raw.updates_enabled !== false,
    update_source: validUpdateSource(raw.update_source) ? raw.update_source : null,
    auto_restart: raw.auto_restart !== false,
    time_zone: validTimeZone(raw.time_zone) ? raw.time_zone : null,
    agy_bridge_family: validBridgeFamily(raw.agy_bridge_family) ? raw.agy_bridge_family : null,
    chat_effort: isEffortLevel(raw.chat_effort) ? raw.chat_effort : null,
    link_model: !linkProfile && isModelValue(raw.link_model) ? raw.link_model : null,
    link_effort: isEffortLevel(raw.link_effort) ? raw.link_effort : null,
    link_profile: linkProfile,
    chat_model: !chatProfile && isModelValue(raw.chat_model) ? raw.chat_model : null,
    chat_profile: chatProfile,
    // off unless switched on: anything but `true` (missing, hand-edited) keeps the sessions working at the limit
    limit_sleep: raw.limit_sleep === true,
    // on unless switched off (T-312): only `false` disables idle sleep; invalid minutes fall back to default (4 h)
    idle_sleep: raw.idle_sleep !== false,
    idle_sleep_minutes: idleSleepMinutesOf(raw.idle_sleep_minutes),
    // off unless switched on (T-148): the drafts stay on their own board
    draft_sync: raw.draft_sync === true,
    // on unless switched off (T-406): long pasted text in chat turns into a TXT attachment with an indivisible placeholder
    long_paste_file: raw.long_paste_file !== false,
    long_paste_threshold: longPasteThresholdOf(raw.long_paste_threshold),
    long_paste_mode: isLongPasteMode(raw.long_paste_mode) ? raw.long_paste_mode : DEFAULT_LONG_PASTE_MODE,
    // off unless switched on (T-200): a new chat opens in the open project, as before
    chat_loose: raw.chat_loose === true,
    // on unless switched off (T-201): only `false` stops Claude's messages to the phone
    claude_notify: raw.claude_notify !== false,
    // New conversations inherit the ordinary style unless explicitly configured.
    answer_style: isAnswerStyle(raw.answer_style) ? raw.answer_style : DEFAULT_ANSWER_STYLE,
    // Claude Code unless Codex is chosen (T-229): what every session ran before the choice
    chat_agent: isAgentKind(raw.chat_agent) ? raw.chat_agent : DEFAULT_AGENT,
    task_agent: isAgentKind(raw.task_agent) ? raw.task_agent : null,
    analysis_agent: isAgentKind(raw.analysis_agent) ? raw.analysis_agent : null,
    project_chat_agent: isAgentKind(raw.project_chat_agent) ? raw.project_chat_agent : null,
    loose_chat_agent: isAgentKind(raw.loose_chat_agent) ? raw.loose_chat_agent : null,
    codex_model: !codexProfile && isModelValue(raw.codex_model) ? raw.codex_model : null,
    codex_effort: isCodexEffort(raw.codex_effort) ? raw.codex_effort : null,
    // a model of a QED provider (T-231): its provider's id (the same shape as a profile's); absent — a model of Codex's own list
    codex_provider: !codexProfile && typeof raw.codex_provider === 'string' && PROFILE_ID_RE.test(raw.codex_provider) && isModelValue(raw.codex_model) ? raw.codex_provider : null,
    codex_profile: codexProfile,
    // the main agent unless one is chosen (T-243): what ran before the choice — Claude, then the main agent
    link_agent: isAgentKind(raw.link_agent) ? raw.link_agent : null,
    link_codex_model: !linkCodexProfile && isModelValue(raw.link_codex_model) ? raw.link_codex_model : null,
    link_codex_profile: linkCodexProfile,
    link_codex_effort: isCodexEffort(raw.link_codex_effort) ? raw.link_codex_effort : null,
    // Antigravity (T-249, T-303): a model family (or a QED provider's model) and its level; null — agy decides
    agy_model: !agyProfile && isModelValue(raw.agy_model) ? raw.agy_model : null,
    agy_provider: !agyProfile && typeof raw.agy_provider === 'string' && PROFILE_ID_RE.test(raw.agy_provider) && isModelValue(raw.agy_model) ? raw.agy_provider : null,
    agy_profile: agyProfile,
    agy_effort: isAgyEffort(raw.agy_effort) ? raw.agy_effort : null,
    link_agy_model: !linkAgyProfile && isModelValue(raw.link_agy_model) ? raw.link_agy_model : null,
    link_agy_profile: linkAgyProfile,
    link_agy_effort: isAgyEffort(raw.link_agy_effort) ? raw.link_agy_effort : null,
    // on unless switched off (T-261): the header limits follow the open chat or task
    limits_dynamic: raw.limits_dynamic !== false,
    limits_agent: isAgentKind(raw.limits_agent) ? raw.limits_agent : null,
    // display-only visibility and header pinning (T-364): empty = all agents and windows visible, smart header selection
    limits_hidden_agents: limitAgentsListOf(raw.limits_hidden_agents),
    limits_hidden_windows: limitWindowMapOf(raw.limits_hidden_windows),
    limits_header_windows: limitWindowMapOf(raw.limits_header_windows),
    // off unless switched on (T-316): Discord Rich Presence and OS window/game polling stay completely inactive
    discord_presence: raw.discord_presence === true,
    discord_app_id: typeof raw.discord_app_id === 'string' && DISCORD_APP_ID_RE.test(raw.discord_app_id.trim()) ? raw.discord_app_id.trim() : null,
    discord_project_whitelist: stringListOf(raw.discord_project_whitelist, normalizeDiscordProjectEntry),
    discord_games_extra: stringListOf(raw.discord_games_extra, normalizeDiscordGameEntry),
    discord_games_ignore: stringListOf(raw.discord_games_ignore, normalizeDiscordGameEntry),
  };
}

export function readSettings(file: string = settingsPath()): BoardSettings {
  return settingsFromRaw(readSettingsRaw(file));
}

/**
 * Review settings for Codex, Antigravity and Claude Code (T-072, T-395): `helpers.<id>` of `~/.qed/settings.json` —
 * `enabled` (participates in review by default), `model`, and `effort`. Legacy keys (such as `full_access`) are safely
 * ignored on read so older settings files continue to load cleanly.
 */
export interface HelperSettings {
  /** T-243: `model` — of Codex's own list, null — its config.toml's; `effort` — its level, null — the model's own */
  codex: { enabled: boolean; model: string | null; effort: CodexEffort | null };
  /**
   * T-251: `model` — a family of agy's list (`gemini-4-neon`) or a whole id of it (`gemini-4-neon-high`, an older choice);
   * null — the strongest; `effort` — its level, null — the model's own (the level of a whole id)
   */
  antigravity: { enabled: boolean; model: string | null; effort: AgyEffort | null };
  /**
   * Claude Code for review (T-241): `model` — of Claude Code's list; null — its default; `effort`
   * (T-243) — its `--effort`, null — Claude Code's own
   */
  claude: { enabled: boolean; model: string | null; effort: EffortLevel | null };
}

export function helperSettingsFromRaw(raw: Record<string, unknown>): HelperSettings {
  const h = raw.helpers && typeof raw.helpers === 'object' && !Array.isArray(raw.helpers) ? (raw.helpers as Record<string, unknown>) : {};
  const of = (k: string): Record<string, unknown> => (h[k] && typeof h[k] === 'object' && !Array.isArray(h[k]) ? (h[k] as Record<string, unknown>) : {});
  const cx = of('codex');
  const ag = of('antigravity');
  const cl = of('claude');
  return {
    codex: { enabled: cx.enabled === true, model: isModelValue(cx.model) ? cx.model : null, effort: isCodexEffort(cx.effort) ? cx.effort : null },
    antigravity: { enabled: ag.enabled === true, model: isModelValue(ag.model) ? ag.model : null, effort: isAgyEffort(ag.effort) ? ag.effort : null },
    claude: { enabled: cl.enabled === true, model: isModelValue(cl.model) ? cl.model : null, effort: isEffortLevel(cl.effort) ? cl.effort : null },
  };
}

export function readHelperSettings(file: string = settingsPath()): HelperSettings {
  return helperSettingsFromRaw(readSettingsRaw(file));
}

/**
 * Model profiles (T-081, api.ts `ModelProfile`): `profiles` of the same file — id, name, model, and since T-134 the
 * provider and the thinking level — and the prompt of each in `profiles/<id>.md` next to the file. Written by the
 * server only (src/server/profiles.ts). An entry that is malformed or repeats an id is skipped; a provider or a level
 * that is malformed reads as none; a prompt file missing or unreadable reads as ''.
 */
export function profilesDir(file: string = settingsPath()): string {
  return path.join(path.dirname(file), 'profiles');
}

export function profileFile(dir: string, id: string): string {
  return path.join(dir, `${id}.md`);
}

export type ProfileEntry = Omit<ModelProfile, 'prompt'>;

/** The entries of the file, without their prompts, in its order. */
export function profileEntriesFromRaw(raw: Record<string, unknown>): ProfileEntry[] {
  const out: ProfileEntry[] = [];
  const seen = new Set<string>();
  for (const e of Array.isArray(raw.profiles) ? raw.profiles : []) {
    if (out.length >= PROFILES_MAX) break;
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const { id, name, model, agent, provider, level, prompt_mode, layout_switch, send_mode } = e as Record<string, unknown>;
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id) || seen.has(id)) continue;
    const shown = typeof name === 'string' ? name.trim().slice(0, PROFILE_NAME_MAX) : '';
    if (!shown || !isModelValue(model)) continue;
    seen.add(id);
    const entry: ProfileEntry = { id, name: shown, model };
    if (isProfilePromptMode(prompt_mode) && prompt_mode !== 'background') entry.prompt_mode = prompt_mode;
    if (layout_switch === true) entry.layout_switch = true;
    if (isProfileSendMode(send_mode) && send_mode !== DEFAULT_PROFILE_SEND_MODE) entry.send_mode = send_mode;
    if (isAgentKind(agent) && agent !== 'claude') entry.agent = agent;
    if (typeof provider === 'string' && PROFILE_ID_RE.test(provider)) entry.provider = provider;
    if (isProfileLevel(level)) entry.level = level;
    out.push(entry);
  }
  return out;
}

/**
 * The agent roles (T-293, api.ts `AgentRole`, src/shared/roles.ts): `roles` of the same file — the ready-made ones as the
 * person changed them (or as they come), then the person's own. Written by the server only (src/server/roles.ts).
 */
export function readRoles(file: string = settingsPath()): AgentRole[] {
  return rolesFromRaw(readSettingsRaw(file));
}

/** A provider's name by its id from the same file (`providers`, T-134); the id itself when it is not there. */
export function providerNameOf(file: string = settingsPath()): (id: string) => string {
  const list = readSettingsRaw(file).providers;
  const names = new Map<string, string>();
  for (const p of Array.isArray(list) ? list : []) {
    if (p && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string' && typeof (p as { name?: unknown }).name === 'string') names.set((p as { id: string }).id, (p as { name: string }).name);
  }
  return (id) => names.get(id) ?? id;
}

/** Provider models shaped as `ModelProfile` (`m-…`, T-141) from the same file, for role/session model matching without importing `src/server`. */
export function readProviderModelProfiles(file: string = settingsPath()): ModelProfile[] {
  const list = readSettingsRaw(file).providers;
  const out: ModelProfile[] = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const pid = (p as { id?: unknown }).id;
    const models = (p as { models?: unknown }).models;
    if (typeof pid !== 'string' || !PROFILE_ID_RE.test(pid) || !Array.isArray(models)) continue;
    for (const m of models) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
      const mid = (m as { id?: unknown }).id;
      const mname = (m as { name?: unknown }).name;
      if (typeof mid !== 'string' || !mid) continue;
      const id = providerModelProfileId(pid, mid);
      if (PROFILE_ID_RE.test(id)) out.push({ id, name: typeof mname === 'string' && mname.trim() ? mname.trim() : mid, model: mid, prompt: '', provider: pid });
    }
  }
  return out;
}

export function readProfiles(file: string = settingsPath()): ModelProfile[] {
  const dir = profilesDir(file);
  return profileEntriesFromRaw(readSettingsRaw(file)).map((p) => ({ ...p, prompt: readPrompt(profileFile(dir, p.id)) }));
}

function readPrompt(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch {
    return '';
  }
}
