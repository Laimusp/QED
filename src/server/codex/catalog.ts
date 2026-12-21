/**
 * Per-session model catalog JSON for Codex threads running on a QED provider (T-323).
 *
 * Why `config.model_catalog_json` instead of `config.model_context_window` or `GET /models`:
 * - Verified live on codex-cli 0.177.3: `config.model_context_window` on unknown/fallback models is clamped to
 *   272 000 (effective 258 400), so it cannot raise the window for 1M-context provider models.
 * - Verified live on codex-cli 0.177.3: answering 200 to `GET /models` on a custom provider overwrites the shared
 *   `$CODEX_HOME/models_cache.json`, wiping built-in OpenAI models from the cache.
 * - Passing `config.model_catalog_json` on `thread/start` and `thread/resume` for provider threads gives every model
 *   of that provider its exact `context_window` (and `max_context_window`), supports mid-thread model switching and
 *   cold resume (T-312), and never touches `models_cache.json` or built-in OpenAI threads.
 *
 * Schema template: read once per `codex` binary via `codex debug models --bundled` (~70 ms) so future Codex fields and
 * Codex's own base instructions come straight from the installed CLI; falls back to a minimal verified 0.177 template
 * when `debug models --bundled` is unavailable.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isModelValue, type Provider } from '../../shared/api.js';
import { writeFileAtomic } from '../../shared/store.js';
import { codexEffortOf } from '../providers/codex.js';
import { codexCommand } from './bin.js';
import { codexSpawnSpec } from './host.js';
import { hostFiles } from './session.js';

export interface CodexCatalog {
  models: Array<Record<string, unknown>>;
}

/** Codex reserves 5% headroom for system prompt & overhead (`context_window * 0.95`), auto-compacting at 90%. */
export const CODEX_EFFECTIVE_CONTEXT_PERCENT = 95;

const BUNDLED_TIMEOUT_MS = 5_000;
const BUNDLED_MAX_BUFFER = 16 * 1024 * 1024;
const FALLBACK_BASE_INSTRUCTIONS = 'You are a coding agent running in the Codex CLI, a terminal-based coding assistant.';

const FALLBACK_MODEL_TEMPLATE: Record<string, unknown> = {
  slug: '',
  display_name: '',
  description: '',
  supported_reasoning_levels: [],
  shell_type: 'unified_exec',
  visibility: 'list',
  supported_in_api: true,
  priority: 1,
  base_instructions: FALLBACK_BASE_INSTRUCTIONS,
  include_skills_usage_instructions: false,
  include_plugin_usage_instructions: false,
  include_apps_usage_instructions: false,
  default_reasoning_summary: 'auto',
  support_verbosity: false,
  apply_patch_tool_type: null,
  web_search_tool_type: 'text_and_image',
  truncation_policy: { mode: 'tokens', limit: 10_000 },
  supports_image_detail_original: false,
  context_window: 272_000,
  max_context_window: 272_000,
  auto_compact_token_limit: null,
  effective_context_window_percent: CODEX_EFFECTIVE_CONTEXT_PERCENT,
  experimental_supported_tools: [],
  input_modalities: ['text', 'image'],
  supports_search_tool: false,
  supports_experimental_context: false,
  use_responses_lite: false,
  tool_mode: null,
};

const templateCache = new Map<string, Record<string, unknown> | null>();

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function instructionsOf(m: Record<string, unknown>): string | null {
  if (typeof m.base_instructions === 'string' && m.base_instructions.trim()) return m.base_instructions;
  if (isObj(m.model_messages) && typeof m.model_messages.instructions_template === 'string' && m.model_messages.instructions_template.trim()) {
    return m.model_messages.instructions_template;
  }
  return null;
}

/** Picks the best template model from `codex debug models --bundled` (preferring non-code_mode models with base instructions). */
export function pickBundledTemplate(parsed: unknown): Record<string, unknown> | null {
  if (!isObj(parsed) || !Array.isArray(parsed.models)) return null;
  const models = parsed.models.filter(isObj);
  if (!models.length) return null;
  const chosen = models.find((m) => !m.tool_mode && !!instructionsOf(m)) ?? models.find((m) => !!instructionsOf(m)) ?? models[0];
  const copy = structuredClone(chosen);
  const base = instructionsOf(copy);
  if (base) copy.base_instructions = base;
  return copy;
}

/** Reads and caches a schema-valid model template from the installed Codex CLI (`codex debug models --bundled`). */
export function codexCatalogTemplate(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  const cmd = codexCommand(env);
  const key = `${cmd.file}\0${cmd.pre.join('\0')}`;
  if (templateCache.has(key)) return templateCache.get(key) ?? null;
  let picked: Record<string, unknown> | null = null;
  try {
    const spec = codexSpawnSpec(['debug', 'models', '--bundled'], cmd);
    const res = spawnSync(spec.file, spec.args, {
      env,
      encoding: 'utf8',
      windowsHide: true,
      shell: spec.shell,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: BUNDLED_TIMEOUT_MS,
      maxBuffer: BUNDLED_MAX_BUFFER,
    });
    if (res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
      picked = pickBundledTemplate(JSON.parse(res.stdout));
    }
  } catch {
    picked = null;
  }
  templateCache.set(key, picked);
  return picked;
}

export function clearCatalogTemplateCache(): void {
  templateCache.clear();
}

/**
 * Builds a Codex `model_catalog_json` payload for all models of `provider` that declare a positive `context` window.
 * Returns null when none do (Codex then uses its built-in fallback metadata).
 */
export function buildProviderCatalog(provider: Pick<Provider, 'models'>, template?: Record<string, unknown> | null): CodexCatalog | null {
  const base = template && isObj(template) ? template : FALLBACK_MODEL_TEMPLATE;
  const baseInstructions = instructionsOf(base) ?? FALLBACK_BASE_INSTRUCTIONS;
  const seen = new Set<string>();
  const models: Array<Record<string, unknown>> = [];
  for (const m of provider.models) {
    if (!isModelValue(m.id) || seen.has(m.id)) continue;
    if (typeof m.context !== 'number' || !Number.isInteger(m.context) || m.context <= 0) continue;
    seen.add(m.id);
    const entry = structuredClone(base);
    entry.slug = m.id;
    entry.display_name = m.name || m.id;
    entry.description = '';
    entry.context_window = m.context;
    entry.max_context_window = m.context;
    entry.effective_context_window_percent = CODEX_EFFECTIVE_CONTEXT_PERCENT;
    entry.auto_compact_token_limit = null;
    entry.shell_type = 'unified_exec';
    entry.visibility = 'list';
    entry.supported_in_api = true;
    entry.priority = models.length + 1;
    entry.base_instructions = baseInstructions;
    // keep third-party Responses requests compatible with Codex's standard fallback tools & fields
    entry.apply_patch_tool_type = null;
    entry.support_verbosity = false;
    delete entry.default_verbosity;
    entry.supports_search_tool = false;
    entry.use_responses_lite = false;
    entry.tool_mode = null;
    entry.upgrade = null;
    entry.availability_nux = null;
    entry.additional_speed_tiers = [];
    entry.service_tiers = [];
    entry.experimental_supported_tools = [];
    entry.include_skills_usage_instructions = false;
    entry.include_plugin_usage_instructions = false;
    entry.include_apps_usage_instructions = false;
    entry.default_reasoning_summary = 'auto';
    entry.input_modalities = ['text', 'image'];
    entry.supported_reasoning_levels = m.levels.map((l) => ({ effort: codexEffortOf(l), description: '' }));
    if (m.default_level) entry.default_reasoning_level = codexEffortOf(m.default_level);
    else delete entry.default_reasoning_level;
    delete entry.model_messages;
    models.push(entry);
  }
  return models.length ? { models } : null;
}

/**
 * Writes the per-session catalog file for a QED provider and returns its path, or removes any stale catalog file and
 * returns null if the provider has no models with a known context window.
 */
export function writeProviderCatalog(
  sessionId: string,
  provider: Pick<Provider, 'models'>,
  opts: { dir?: string; template?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv } = {},
): string | null {
  const file = opts.dir ? path.join(opts.dir, `${sessionId}.catalog.json`) : hostFiles(sessionId).catalog;
  const template = opts.template !== undefined ? opts.template : codexCatalogTemplate(opts.env);
  const catalog = buildProviderCatalog(provider, template);
  if (!catalog) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* none */
    }
    return null;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(catalog));
  return file;
}
