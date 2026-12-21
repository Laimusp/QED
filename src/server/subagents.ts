/**
 * The subagents of a board's session go as the session does (T-153): the same model, the same provider, the same
 * instructions of its profile.
 *
 * The model and the provider — by the environment of the session's Claude Code (`SUBAGENT_ENV`, `sessionEnv`): the
 * subagents run in its process, so they already go to its address with its key; `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`
 * drops the model Claude passes to the Agent tool (the tool loses its `model` field) and the `model` of an agent's
 * definition, so every subagent, teammate and workflow agent takes the session's own model — the one `/model` set last.
 * Checked on 2.1.316: a session on Haiku, an agent whose definition says `sonnet` — without the variable the agent ran
 * on Sonnet, with it on Haiku.
 *
 * The instructions — by the SubagentStart hook (`ROUTES.hookSubagent`): Claude Code appends the session's own
 * `--append-system-prompt-file` to its main conversation only, and `--append-subagent-system-prompt-file` works with
 * `--print` alone (2.1.316: only the headless runner hands it to the subagents). The hook's `additionalContext` reaches
 * the subagent at its start, once per subagent (checked on 2.1.316: the subagent answered with a word only the hook gave).
 */
import { HOOK_CONTEXT_MAX, profileUsesBackgroundPrompt, type ModelProfile } from '../shared/api.js';
import type { HookAnswer } from './chat/asks.js';

/**
 * What every session's Claude Code gets (`sessionEnv`). `CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP` — the built-in
 * Explore otherwise runs on Opus under a session on a model above Opus, the variable above notwithstanding.
 */
export const SUBAGENT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
  CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP: '1',
};

/**
 * Variables of the server's environment a session must not inherit: another model for the subagents or the workflow
 * agents (the workflow one wins even over the force), a fixed effort of theirs instead of the session's. A provider's
 * session sets `CLAUDE_CODE_SUBAGENT_MODEL` again — its model (`providerEnv`).
 */
export const SUBAGENT_UNSET = ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL', 'CLAUDE_CODE_SUBAGENT_EFFORT'] as const;

/** A fork goes on with the session's own conversation and system prompt: its instructions are there already. */
const FORK_AGENT = 'fork';

/** The agent type of a SubagentStart input; null — not that event. */
export function subagentStartType(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  if (o.hook_event_name !== 'SubagentStart') return null;
  return typeof o.agent_type === 'string' ? o.agent_type : '';
}

/**
 * The answer to the SubagentStart hook of an agent of `agentType` in a session on profile `p` (null — none): its
 * instructions as the agent's context, `{}` without them or for a fork. Longer than Claude Code takes in one context
 * (HOOK_CONTEXT_MAX) — the words to read them from the profile's file `file`: else Claude Code itself would give the
 * agent a 2 000-character preview and no reason to read on.
 */
export function subagentAnswer(agentType: string, p: Pick<ModelProfile, 'name' | 'prompt' | 'prompt_mode'> | null, file: string): HookAnswer {
  const prompt = p && profileUsesBackgroundPrompt(p) ? p.prompt : '';
  if (!p || !prompt || agentType === FORK_AGENT) return {};
  const head = `Системные инструкции сессии, которая тебя запустила (профиль «${p.name}»). Ты её субагент — следуй им так же, как она:`;
  let text = `${head}\n\n${prompt}`;
  if (text.length > HOOK_CONTEXT_MAX)
    text = `Системные инструкции сессии, которая тебя запустила (профиль «${p.name}»), длиннее этого блока: ${prompt.length.toLocaleString('ru-RU')} знаков. Прочитай файл ${file} целиком до начала работы и следуй им так же, как она.`;
  return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } };
}
