/**
 * The caller's provider (T-224). A `claude` QED starts in the background — `qed link`, `qed chat-notes`, `qed recover`
 * (`childEnv`, context), the reading of a provider's documentation, `qed agent`, `qed model-launch` (server) — inherits
 * the environment of whoever ran it, and the Bash of a board's session on a provider (T-134, `providerEnv`) carries that
 * provider's address, an empty `ANTHROPIC_API_KEY` and its model in every slot. A run that inherits them goes to the
 * provider without its key command: «Failed to authenticate», 401 — a new task got no title and no links (14.11). With
 * `--model opus` the slot variables would send it to the provider's model even with a key.
 * So such a run drops the caller's provider and goes to Claude by the person's own login, unless a provider is chosen
 * for it (`link_profile`): that one comes back as its own variables and its key command (`qed model-launch`).
 * Shared since T-224: the context module cannot load the server's providers (CLAUDE.md «Границы»).
 */

/**
 * Every variable a provider's launch may set (`providerEnv` with a level of `levelSend`), `QED_PROVIDER` — the mark of a
 * session on a provider. A run on a Claude model started from such a session drops them all: its Bash has the
 * session's environment, and `ANTHROPIC_BASE_URL` left without the key command would send the subscription's token to
 * the provider. `HTTPS_PROXY` / `HTTP_PROXY` stay: they may be the server's own, and a proxy does not see the token (TLS);
 * `NO_PROXY` of a session on the translator stays too — it only adds this machine to the server's own.
 */
export const PROVIDER_SET = [
  'QED_PROVIDER',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
  'ENABLE_TOOL_SEARCH',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDE_CODE_EXTRA_BODY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_EFFORT_LEVEL',
] as const;

/** The caller has a key of its own for its address: an address with it is the person's own gateway, not a provider of QED. */
export const ownKey = (env: NodeJS.ProcessEnv): boolean => !!env.ANTHROPIC_API_KEY?.trim() || !!env.ANTHROPIC_AUTH_TOKEN?.trim();

/**
 * The caller runs on a provider of QED (the mark `QED_PROVIDER`), or on an address without a key of its own — a session
 * started before the mark, any Claude Code whose address would get the subscription's token: taken as one.
 */
export function callerProvider(env: NodeJS.ProcessEnv): boolean {
  return !!env.QED_PROVIDER || (!!env.ANTHROPIC_BASE_URL && !ownKey(env));
}

/** A copy of `env` without the caller's provider (`PROVIDER_SET`); not on one (the person's own gateway with its key too) — as is. */
export function withoutCallerProvider(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  if (callerProvider(env)) for (const k of PROVIDER_SET) delete out[k];
  return out;
}
