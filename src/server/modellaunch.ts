/**
 * `qed model-launch <id>` (T-211, hidden; api.ts `ModelLaunch`): how a one-answer `claude -p` of `qed link` and
 * `qed chat-notes` goes to a profile or a model of a provider chosen in the board's settings (`link_profile`). Those
 * commands live in the context module, which cannot load the server's providers (CLAUDE.md «Границы»), so they ask the
 * CLI; the build is the one a board's session and `qed agent` get (`launchForProfile`): the provider's variables, its key
 * by `qed provider-key` in `apiKeyHelper` — never in the environment —, the profile's instructions as a file.
 *
 * The caller's own provider goes (`callerProvider`): `qed new` run from the Bash of a session on a provider must not hand
 * that session's address to a run on the subscription. A level: the one chosen for the run (`effort`) over the
 * profile's, else `fallback`; a provider's model takes it only if it has it (`sessionLevel`), a model with no levels — none,
 * and the caller's `CLAUDE_CODE_EFFORT_LEVEL` is removed then.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { ValidationFailure } from '../cli.js';
import { isEffortLevel, profileThinkLevel, profileUsesBackgroundPrompt, type EffortLevel, type ModelLaunch, type ThinkLevel } from '../shared/api.js';
import { profileFile, profilesDir, settingsPath } from '../shared/settings.js';
import { callerProvider, PROVIDER_SET } from '../shared/callerenv.js';
import { agentBridge, agentChoices, liveAgentBridge } from './agentrun.js';
import { launchForProfile, profileTarget } from './providers/launch.js';
import { serviceById } from './providers/services.js';
import { readProviders } from './providers/store.js';

export interface ModelLaunchOptions {
  /** `~/.qed/settings.json` */
  settingsFile: string;
  /** the caller's environment */
  env: NodeJS.ProcessEnv;
  /** the level chosen for this run (`link_effort`): over the profile's */
  effort?: EffortLevel | null;
  /** the level when neither the run nor the profile has one (`ai.link_effort` of config.yaml) */
  fallback?: EffortLevel | null;
  /** tests: the key command */
  keyCommand?: (id: string) => string;
}

/** The launch on profile or provider model `id`, or why it cannot go there («что не так → что сделать»). */
export function modelLaunch(id: string, o: ModelLaunchOptions): ModelLaunch | { problem: string } {
  const c = agentChoices(o.settingsFile, null, o.env).find((x) => x.id === id && x.kind !== 'claude');
  if (!c?.profile) return { problem: `профиля или модели провайдера «${id}» больше нет в настройках → выбери другую модель` };
  if (c.problem) return { problem: c.problem };
  const p = c.profile;
  const strip: string[] = callerProvider(o.env) ? [...PROVIDER_SET] : [];
  const file = profileFile(profilesDir(o.settingsFile), p.id);
  const base = { id: c.id, name: c.name, model: p.model, provider: c.provider, prompt_file: profileUsesBackgroundPrompt(p) && fs.existsSync(file) ? file : null };
  if (!p.provider) {
    const own = p.level && isEffortLevel(p.level) ? p.level : null;
    return { ...base, effort: o.effort ?? own ?? o.fallback ?? null, env: {}, unset: strip, key_helper: null };
  }
  const t = profileTarget(p, readProviders(o.settingsFile), (sid) => serviceById(sid, o.env));
  // a model known to have no levels: no level of the board goes to it
  const none = !!t && !('problem' in t) && !!t.model && !t.model.levels.length;
  const ownLevel = p.level ? profileThinkLevel(p.level) : undefined;
  const level: ThinkLevel | undefined = none ? ownLevel : (o.effort ?? ownLevel ?? o.fallback ?? undefined);
  const l = launchForProfile({ ...p, level }, randomUUID(), {
    settingsFile: o.settingsFile,
    env: o.env,
    keyCommand: o.keyCommand,
    bridge: agentBridge(o.env),
    anthropicBridge: liveAgentBridge(o.env) !== null,
  });
  if (!l) return { problem: `у «${c.name}» нет провайдера → выбери другую модель` };
  if ('problem' in l) return l;
  const unset = new Set([...strip, ...l.unset]);
  // no level of its own: the caller's (the owner's Windows pins max) must not reach the provider instead
  if (!('CLAUDE_CODE_EFFORT_LEVEL' in l.env)) unset.add('CLAUDE_CODE_EFFORT_LEVEL');
  return { ...base, effort: null, env: l.env, unset: [...unset], key_helper: l.keyHelper };
}

/** `qed model-launch <id> [--effort <уровень>] [--fallback <уровень>]`: the launch as one JSON line on stdout. */
export async function modelLaunchCommand(id: string, opts: { effort?: string; fallback?: string }, o: Partial<Pick<ModelLaunchOptions, 'settingsFile' | 'env' | 'keyCommand'>> & { out?: (s: string) => void } = {}): Promise<void> {
  const problems: string[] = [];
  for (const [flag, v] of [
    ['--effort', opts.effort],
    ['--fallback', opts.fallback],
  ] as const)
    if (v !== undefined && !isEffortLevel(v)) problems.push(`уровень «${v}» не знаю → один из: low, medium, high, xhigh, max (флаг ${flag})`);
  if (problems.length) throw new ValidationFailure(problems);
  const env = o.env ?? process.env;
  const r = modelLaunch(id, {
    settingsFile: o.settingsFile ?? settingsPath(env),
    env,
    effort: (opts.effort as EffortLevel | undefined) ?? null,
    fallback: (opts.fallback as EffortLevel | undefined) ?? null,
    keyCommand: o.keyCommand,
  });
  if ('problem' in r) throw new ValidationFailure([r.problem]);
  (o.out ?? ((s: string) => void process.stdout.write(s)))(JSON.stringify(r) + '\n');
}
