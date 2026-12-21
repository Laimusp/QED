/**
 * The model of the one-answer runs `qed link` and `qed chat-notes` (T-211): the board's choice in `~/.qed/settings.json`
 * — a model of Claude Code (`link_model`) or a profile / a provider's model (`link_profile`) — else config.yaml (`own`).
 * A profile is built by the CLI (`qed model-launch`, api.ts `ModelLaunch`): the providers live in the server module,
 * which this one does not load (CLAUDE.md «Границы»). One that cannot run now (gone from the settings, no key, the board
 * down for a provider of the OpenAI formats) — the run goes on config.yaml's model and says why (`warning`): a new task
 * still gets its title and links, the subscription's token goes nowhere it should not.
 *
 * Who runs it (T-243): `link_agent`, else the main agent `chat_agent` — Claude Code (`claude -p`, as above) or Codex
 * (`codex exec`, codex.ts) on `link_codex_model` / `link_codex_effort`; nothing chosen for Codex — its own model and
 * config.yaml's effort when Codex has that level.
 * Antigravity (T-253) — `agy -p` (agy.ts) on `link_agy_model` / `link_agy_effort`, the same way: nothing chosen — agy's
 * own default model and config.yaml's effort when it is one of agy's levels; a level the model has not — once more on
 * the model's own.
 */
import { DEFAULT_AGENT, isAgyEffort, isCodexEffort, isEffortLevel, profileAgent, profileCodexEffort, profileUsesBackgroundPrompt, type AgentKind, type BoardSettings, type ModelLaunch, type ModelProfile } from '../shared/api.js';
import { readProfiles } from '../shared/settings.js';
import { runSelf } from '../shared/self.js';
import { type ClaudeRun, type ClaudeRunner, type HeadlessResult, headlessArgs, parseHeadless, runClaude } from './claude.js';
import { AGY_EFFORT_REFUSED_RE, type AgyAnswerRunner, parseAgyAnswer, runAgyAnswer } from './agy.js';
import { type CodexAnswerRunner, parseCodexAnswer, runCodexAnswer } from './codex.js';

/** Model, profile and effort chosen in the board's settings window; null = not chosen there. */
export type LinkChoice = Pick<BoardSettings, 'link_model' | 'link_effort'> &
  Partial<
    Pick<
      BoardSettings,
      'link_profile' | 'link_agent' | 'link_codex_model' | 'link_codex_profile' | 'link_codex_effort' | 'link_agy_model' | 'link_agy_profile' | 'link_agy_effort' | 'chat_agent'
    >
  >;

/** Who does the work (T-243): the agent chosen for it, else the main one, else Claude Code (an older settings file). */
export function boardAgent(board: LinkChoice): AgentKind {
  return board.link_agent ?? board.chat_agent ?? DEFAULT_AGENT;
}

/** The launch on profile `id`: `effort` — over the profile's level, `fallback` — when neither sets one. */
export type ModelLauncher = (id: string, effort: string | null, fallback: string) => ModelLaunch | { problem: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `ModelLaunch` from the JSON of `qed model-launch`; null — not one. */
export function parseModelLaunch(text: string): ModelLaunch | null {
  const line = text.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(v) || typeof v.model !== 'string' || !v.model || !isObj(v.env) || !Array.isArray(v.unset)) return null;
  const str = (x: unknown): string | null => (typeof x === 'string' && x ? x : null);
  const env: Record<string, string> = {};
  for (const [k, x] of Object.entries(v.env)) if (typeof x === 'string') env[k] = x;
  return {
    id: str(v.id) ?? '',
    name: str(v.name) ?? v.model,
    model: v.model,
    provider: str(v.provider),
    effort: isEffortLevel(v.effort) ? v.effort : null,
    env,
    unset: v.unset.filter((x): x is string => typeof x === 'string'),
    key_helper: str(v.key_helper),
    prompt_file: str(v.prompt_file),
  };
}

/** `qed model-launch` in a subprocess (the server module's command); its refusal — the first line of stderr. */
export const cliLauncher: ModelLauncher = (id, effort, fallback) => {
  const r = runSelf(['model-launch', id, ...(isEffortLevel(effort) ? ['--effort', effort] : []), ...(isEffortLevel(fallback) ? ['--fallback', fallback] : [])], { timeoutMs: 60_000 });
  if (r.code === 0) return parseModelLaunch(r.stdout) ?? { problem: 'qed model-launch ответил не по формату — обнови QED' };
  return { problem: r.stderr.trim().split(/\r?\n/).find(Boolean) ?? `qed model-launch вышел с кодом ${r.code}` };
};

export interface BoardRun {
  /** who runs it (T-243): Claude Code — `args`/`env`/`unset` of `claude -p`; Codex — `codex`; Antigravity — `agy` (T-253) */
  agent: AgentKind;
  /** Codex's run: its schema, instructions and level ('' — the model's own); absent for Claude Code */
  codex?: { schema: unknown; system: string; effort: string };
  /** Antigravity's run (T-253): the same */
  agy?: { schema: unknown; system: string; effort: string };
  args: string[];
  env: NodeJS.ProcessEnv;
  /** removed from the environment first (`ClaudeRunOptions.unset`) */
  unset: string[];
  /** `--model`; '' — none: Claude Code's own */
  model: string;
  /** what a refusal names: the profile's name or the model */
  name: string;
  /** the board's profile could not run: why and what went instead */
  warning?: string;
}

function withProfilePrompt(system: string, prompt: string): string {
  const extra = prompt.trim();
  return extra ? `${system}\n\nДополнительные инструкции профиля:\n${extra}` : system;
}

/** Flags and env of a one-answer run (`headlessArgs`) on the board's choice, else on `own` (config.yaml); on Codex/Antigravity — its model, profile and level. */
export function boardHeadless(o: {
  schema: unknown;
  system: string;
  own: { model: string; effort: string };
  board: LinkChoice;
  launcher?: ModelLauncher;
  profiles?: readonly ModelProfile[];
}): BoardRun {
  const agent = boardAgent(o.board);
  if (agent === 'antigravity') {
    if (o.board.link_agy_profile) {
      const list = o.profiles ?? readProfiles();
      const prof = list.find((p) => p.id === o.board.link_agy_profile && profileAgent(p) === 'antigravity');
      if (prof) {
        const ownLevel = prof.level && isAgyEffort(prof.level) ? prof.level : '';
        const effort = o.board.link_agy_effort ?? (ownLevel || (isAgyEffort(o.own.effort) ? o.own.effort : ''));
        return {
          agent: 'antigravity',
          agy: { schema: o.schema, system: withProfilePrompt(o.system, profileUsesBackgroundPrompt(prof) ? prof.prompt : ''), effort },
          args: [],
          env: {},
          unset: [],
          model: prof.model,
          name: prof.name,
        };
      }
      const model = o.board.link_agy_model ?? '';
      const effort = o.board.link_agy_effort ?? (isAgyEffort(o.own.effort) ? o.own.effort : '');
      return {
        agent: 'antigravity',
        agy: { schema: o.schema, system: o.system, effort },
        args: [],
        env: {},
        unset: [],
        model,
        name: model || 'модель Antigravity по умолчанию',
        warning: `профиля Antigravity «${o.board.link_agy_profile}» больше нет в настройках → взята модель Antigravity по умолчанию`,
      };
    }
    // a model family of agy's list (`gemini-3.8-flash`, its level apart); config.yaml's effort is Claude Code's word, but low…max are agy's too
    const model = o.board.link_agy_model ?? '';
    const effort = o.board.link_agy_effort ?? (isAgyEffort(o.own.effort) ? o.own.effort : '');
    return { agent: 'antigravity', agy: { schema: o.schema, system: o.system, effort }, args: [], env: {}, unset: [], model, name: model || 'модель Antigravity по умолчанию' };
  }
  if (agent === 'codex') {
    if (o.board.link_codex_profile) {
      const list = o.profiles ?? readProfiles();
      const prof = list.find((p) => p.id === o.board.link_codex_profile && profileAgent(p) === 'codex' && !p.provider);
      if (prof) {
        const ownLevel = prof.level ? profileCodexEffort(prof.level) : '';
        const effort = o.board.link_codex_effort ?? (ownLevel || (isCodexEffort(o.own.effort) ? o.own.effort : ''));
        return {
          agent: 'codex',
          codex: { schema: o.schema, system: withProfilePrompt(o.system, profileUsesBackgroundPrompt(prof) ? prof.prompt : ''), effort },
          args: [],
          env: {},
          unset: [],
          model: prof.model,
          name: prof.name,
        };
      }
      const model = o.board.link_codex_model ?? '';
      const effort = o.board.link_codex_effort ?? (isCodexEffort(o.own.effort) ? o.own.effort : '');
      return {
        agent: 'codex',
        codex: { schema: o.schema, system: o.system, effort },
        args: [],
        env: {},
        unset: [],
        model,
        name: model || 'модель Codex по умолчанию',
        warning: `профиля Codex «${o.board.link_codex_profile}» больше нет в настройках или он ходит через провайдера QED → взята модель Codex по умолчанию`,
      };
    }
    const model = o.board.link_codex_model ?? '';
    // config.yaml's effort is Claude Code's word, but low…max are Codex's too: «medium» by default for both
    const effort = o.board.link_codex_effort ?? (isCodexEffort(o.own.effort) ? o.own.effort : '');
    return { agent: 'codex', codex: { schema: o.schema, system: o.system, effort }, args: [], env: {}, unset: [], model, name: model || 'модель Codex по умолчанию' };
  }
  const plain = (warning?: string): BoardRun => {
    const model = o.board.link_model ?? o.own.model;
    const effort = o.board.link_effort ?? o.own.effort;
    return { agent: 'claude', ...headlessArgs({ schema: o.schema, system: o.system, model, effort }), unset: [], model, name: model, ...(warning ? { warning } : {}) };
  };
  const id = o.board.link_profile;
  if (!id) return plain();
  const l = (o.launcher ?? cliLauncher)(id, o.board.link_effort, o.own.effort);
  if ('problem' in l) return plain(`модель названий и связей из настроек доски не запустить: ${l.problem}; взята ${o.own.model || 'модель Claude Code'} из config.yaml`);
  const h = headlessArgs({ schema: o.schema, system: o.system, model: l.model, effort: l.effort ?? '', keyHelper: l.key_helper, promptFile: l.prompt_file });
  return { agent: 'claude', args: h.args, env: { ...h.env, ...l.env }, unset: l.unset, model: l.model, name: l.name };
}

/** The runs of a `BoardRun` (test seams): `claude -p`, `codex exec` and `agy -p`. */
export interface BoardRunners {
  runner?: ClaudeRunner;
  codexRunner?: CodexAnswerRunner;
  agyRunner?: AgyAnswerRunner;
}

/** Runs the one answer on its agent; `parsed` — its JSON as `parseHeadless` gives it, null — nothing to read. */
export function runBoard(b: BoardRun, o: { cwd: string; timeoutMs: number; prompt: string }, seams: BoardRunners = {}): { r: ClaudeRun; parsed: HeadlessResult | null } {
  if (b.agent === 'antigravity' && b.agy) {
    const agy = b.agy;
    const go = (effort: string) => {
      const r = (seams.agyRunner ?? runAgyAnswer)({ timeoutMs: o.timeoutMs, prompt: o.prompt, schema: agy.schema, system: agy.system, model: b.model, effort });
      return { r, parsed: parseAgyAnswer(r) };
    };
    const first = go(agy.effort);
    // a level the model has not (gemini-3.8-flash has no xhigh) or one its id already carries: the model's own level instead
    const refused = !!agy.effort && (first.r.code !== 0 || !!first.parsed?.isError) && AGY_EFFORT_REFUSED_RE.test(first.parsed?.text ?? first.r.stderr);
    return refused ? go('') : first;
  }
  if (b.agent === 'codex' && b.codex) {
    const r = (seams.codexRunner ?? runCodexAnswer)({ timeoutMs: o.timeoutMs, prompt: o.prompt, schema: b.codex.schema, system: b.codex.system, model: b.model, effort: b.codex.effort });
    return { r, parsed: parseCodexAnswer(r, b.codex.schema) };
  }
  const r = (seams.runner ?? runClaude)({ cwd: o.cwd, isolatedCwd: true, timeoutMs: o.timeoutMs, prompt: o.prompt, args: b.args, env: b.env, unset: b.unset });
  return { r, parsed: parseHeadless(r.stdout) };
}
