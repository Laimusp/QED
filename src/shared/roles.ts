/**
 * Agent roles (T-293, api.ts `AgentRole`, SPEC §«HTTP/WS API» «Роли агентов»): the ready-made roles, the reading of the
 * `roles` of `~/.qed/settings.json`, and the registry the sessions get — the start hook of a Claude Code session, the
 * instructions of a Codex or Antigravity thread. No files here: the board's window draws the same registry («Что
 * попадёт в контекст сессии»), the reading of the file is src/shared/settings.ts `readRoles`.
 */
import {
  ROLE_NAME_MAX,
  ROLE_PRESETS,
  ROLE_QUOTA_MAX,
  ROLE_QUOTA_MIN,
  ROLE_RULE_MAX,
  ROLES_OWN_MAX,
  PROFILE_ID_RE,
  isAgentKind,
  isModelValue,
  isProfileLevel,
  isRoleAccess,
  isRoleCall,
  isRolePreset,
  isRoleTrigger,
  profileAgent,
  type AgentKind,
  type AgentRole,
  type BoardSettings,
  type ModelProfile,
  type RolePreset,
  type RoleRulesRequest,
  type RoleSave,
} from './api.js';
import { AGENT_LABEL, ROLE_ACCESS_LABEL, ROLE_CALL_LABEL, ROLE_TRIGGER_LABEL, profileLevelLabel } from './labels.js';

/** The ready-made roles as they come (off: the person picks the model and switches one on). */
const PRESETS: Record<RolePreset, RoleSave> = {
  designer: {
    enabled: false,
    name: 'Дизайнер (UI/UX)',
    agent: 'claude',
    profile: null,
    model: null,
    provider: null,
    effort: 'high',
    trigger: 'topic',
    call: 'ask',
    access: 'edit',
    quota: null,
    when: 'Большая работа по интерфейсу: новый экран или окно, перекладка раскладки, вёрстка по образцу или по дизайн-системе проекта, состояния и поведение на телефоне.',
    not: 'Правка одной надписи, цвета или отступа по принятому правилу; работа без интерфейса — сервер, данные, логика.',
    handoff: 'Какой экран и зачем, правила дизайна проекта (файлы), что уже есть в коде, какие файлы интерфейса можно править. Перед ответом проверь экран на узком и широком окне, читаемость текста и доступность управления с клавиатуры. Данные и логику основной агент делает сам, после работы роли принимает результат и проверяет, что всё работает.',
  },
  architect: {
    enabled: false,
    name: 'Архитектор',
    agent: 'claude',
    profile: null,
    model: null,
    provider: null,
    effort: 'high',
    trigger: 'architecture',
    call: 'ask',
    access: 'advice',
    quota: null,
    when: 'Задача пересматривает прошлое решение QED, меняет несущую стену (общий формат данных, протокол, контракт между модулями) или вводит новый слой или подсистему с нуля.',
    not: 'Дописывание и переделка внутри старых правил проекта, даже на много файлов; выбор, который легко отменить.',
    handoff: 'Что требуется, какое прошлое решение задето и чем, 2–3 варианта с ценой каждого, какие части системы затронет.',
  },
  oracle: {
    enabled: false,
    name: 'Оракул',
    agent: 'claude',
    profile: null,
    model: null,
    provider: null,
    effort: 'high',
    trigger: 'stuck',
    call: 'ask',
    access: 'advice',
    quota: null,
    when: 'Основной агент сам глубоко прокопал проблему, а проверенные гипотезы не объясняют поведение; правка чинит одно и ломает другое; человек просит копать глубже.',
    not: 'Ошибка с понятным местом в коде, упавшие типы или сборка, первые минуты разбора.',
    handoff: 'Симптом и как его повторить, проверенные гипотезы с доказательствами, что опровергнуто и чем, логи и затронутые места.',
  },
  researcher: {
    enabled: false,
    name: 'Исследователь',
    agent: 'claude',
    profile: null,
    model: null,
    provider: null,
    effort: 'medium',
    trigger: 'topic',
    call: 'auto',
    access: 'advice',
    quota: null,
    when: 'Нужно обойти больше 15 файлов: найти все места использования, собрать карту незнакомого модуля или чужой библиотеки.',
    not: 'Нужные 2–3 файла уже известны; вопрос решается одним поиском.',
    handoff: 'Конкретный вопрос, в каких папках искать, в каком виде вернуть ответ: файл:строка и одна строка на находку.',
  },
  tester: {
    enabled: false,
    name: 'Тестировщик',
    agent: 'claude',
    profile: null,
    model: null,
    provider: null,
    effort: 'high',
    trigger: 'topic',
    call: 'ask',
    access: 'edit',
    quota: null,
    when: 'Закончена важная логика (деньги, права, откаты, гонки), и нужны тесты на крайние случаи и сценарии сбоев.',
    not: 'Один простой тест рядом с функцией; правка текста или вида.',
    handoff: 'Какое поведение ожидается, крайние условия, изменённые файлы, как запускать тесты проекта.',
  },
};

/** A ready-made role as it came (DELETE of one puts it back so). */
export function presetRole(p: RolePreset): AgentRole {
  return { id: p, preset: p, ...PRESETS[p] };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');

/**
 * One entry of the file → the role, or null when it is not one (no id, no name). A field malformed reads as its
 * default (the ready-made role's own, else the first value): a hand edit never stops a session.
 */
export function roleFromRaw(e: unknown): AgentRole | null {
  if (!isObj(e)) return null;
  const preset = isRolePreset(e.preset) ? e.preset : isRolePreset(e.id) ? e.id : undefined;
  const id = preset ?? (typeof e.id === 'string' && PROFILE_ID_RE.test(e.id) ? e.id : '');
  if (!id) return null;
  const base: RoleSave | null = preset ? PRESETS[preset] : null;
  const name = text(e.name, ROLE_NAME_MAX) || base?.name || '';
  if (!name) return null;
  const quota = typeof e.quota === 'number' && Number.isInteger(e.quota) && e.quota >= ROLE_QUOTA_MIN && e.quota <= ROLE_QUOTA_MAX ? e.quota : null;
  return {
    id,
    ...(preset ? { preset } : {}),
    enabled: e.enabled === true,
    name,
    agent: isAgentKind(e.agent) ? e.agent : (base?.agent ?? 'claude'),
    profile: typeof e.profile === 'string' && PROFILE_ID_RE.test(e.profile) ? e.profile : null,
    model: isModelValue(e.model) ? e.model : null,
    provider: typeof e.provider === 'string' && PROFILE_ID_RE.test(e.provider) ? e.provider : null,
    effort: e.effort === null ? null : isProfileLevel(e.effort) ? e.effort : (base?.effort ?? null),
    trigger: isRoleTrigger(e.trigger) ? e.trigger : (base?.trigger ?? 'topic'),
    call: isRoleCall(e.call) ? e.call : (base?.call ?? 'ask'),
    access: isRoleAccess(e.access) ? e.access : (base?.access ?? 'advice'),
    quota,
    when: typeof e.when === 'string' ? text(e.when, ROLE_RULE_MAX) : (base?.when ?? ''),
    not: typeof e.not === 'string' ? text(e.not, ROLE_RULE_MAX) : (base?.not ?? ''),
    handoff: typeof e.handoff === 'string' ? text(e.handoff, ROLE_RULE_MAX) : (base?.handoff ?? ''),
  };
}

/**
 * `roles` of the file → every role: the ready-made ones first in `ROLE_PRESETS` order (kept as the person changed them,
 * as they come when not in the file), then the person's own in the file's order, at most ROLES_OWN_MAX. A repeated id
 * keeps its first entry.
 */
export function rolesFromRaw(raw: Record<string, unknown>): AgentRole[] {
  const presets = new Map<RolePreset, AgentRole>();
  const own: AgentRole[] = [];
  const seen = new Set<string>();
  for (const e of Array.isArray(raw.roles) ? raw.roles : []) {
    const r = roleFromRaw(e);
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    if (r.preset) presets.set(r.preset, r);
    else if (own.length < ROLES_OWN_MAX) own.push(r);
  }
  return [...ROLE_PRESETS.map((p) => presets.get(p) ?? presetRole(p)), ...own];
}

/** The entry the file keeps (the API's role without nothing to add). */
export function roleEntry(r: AgentRole): Record<string, unknown> {
  return {
    id: r.id,
    ...(r.preset ? { preset: r.preset } : {}),
    enabled: r.enabled,
    name: r.name,
    agent: r.agent,
    profile: r.profile,
    model: r.model,
    provider: r.provider,
    effort: r.effort,
    trigger: r.trigger,
    call: r.call,
    access: r.access,
    quota: r.quota,
    when: r.when,
    not: r.not,
    handoff: r.handoff,
  };
}

/** The role named by `query`: its id, else its whole name (case and spaces aside), else the one whose name holds every word. */
export function findRole(query: string, roles: readonly AgentRole[]): AgentRole | null {
  const norm = (s: string) => s.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const q = norm(query);
  if (!q) return null;
  const byId = roles.find((r) => r.id === q);
  if (byId) return byId;
  const byName = roles.filter((r) => norm(r.name) === q);
  if (byName.length === 1) return byName[0];
  const words = q.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const found = roles.filter((r) => words.length > 0 && words.every((w) => norm(r.name).includes(w)));
  return found.length === 1 ? found[0] : null;
}

/** What a session runs on, as the same-model check of the roles takes it. */
export interface SessionChoice {
  agent: AgentKind;
  /** its profile (`ModelProfile.id`); null — none */
  profile?: string | null;
  /** its model (Claude Code's value, Codex's, an Antigravity family); null — the agent's default */
  model?: string | null;
  /** the QED provider of its model; null — the agent's own list */
  provider?: string | null;
}

/**
 * Default profile/model per agent from board settings (`BoardSettings`), so `model: null` («модель по умолчанию»)
 * resolves to the actual profile or model a session/role launches on (T-302).
 */
export type AgentDefaults = Partial<
  Pick<BoardSettings, 'chat_profile' | 'chat_model' | 'codex_profile' | 'codex_model' | 'codex_provider' | 'agy_profile' | 'agy_model' | 'agy_provider'>
>;

/** What a new session (or a role with `model: null`) of `agent` actually launches on given the board's `defaults`. */
export function defaultSessionChoice(agent: AgentKind, profiles: readonly ModelProfile[], defaults?: AgentDefaults): SessionChoice {
  if (!defaults) return { agent, profile: null, model: null, provider: null };
  if (agent === 'codex') {
    if (defaults.codex_profile) {
      const p = profiles.find((x) => x.id === defaults.codex_profile && profileAgent(x) === 'codex');
      if (p) return { agent: 'codex', profile: p.id, model: p.model, provider: p.provider ?? null };
      return { agent: 'codex', profile: defaults.codex_profile, model: null, provider: null };
    }
    return { agent: 'codex', profile: null, model: defaults.codex_model ?? null, provider: defaults.codex_provider ?? null };
  }
  if (agent === 'antigravity') {
    if (defaults.agy_profile) {
      const p = profiles.find((x) => x.id === defaults.agy_profile && profileAgent(x) === 'antigravity');
      if (p) return { agent: 'antigravity', profile: p.id, model: p.model, provider: p.provider ?? null };
      return { agent: 'antigravity', profile: defaults.agy_profile, model: null, provider: null };
    }
    return { agent: 'antigravity', profile: null, model: defaults.agy_model ?? null, provider: defaults.agy_provider ?? null };
  }
  if (defaults.chat_profile) {
    const p = profiles.find((x) => x.id === defaults.chat_profile && profileAgent(x) === 'claude');
    if (p) return { agent: 'claude', profile: p.id, model: p.model, provider: p.provider ?? null };
    return { agent: 'claude', profile: defaults.chat_profile, model: null, provider: null };
  }
  return { agent: 'claude', profile: null, model: defaults.chat_model ?? null, provider: null };
}

/** Where a role runs: its profile's agent and model, else its own, else the agent's board default (`defaults`). `missing` — its profile is gone. */
export function roleTarget(
  r: AgentRole,
  profiles: readonly ModelProfile[],
  defaults?: AgentDefaults,
): { agent: AgentKind; model: string | null; provider: string | null; profile: ModelProfile | null; profileId: string | null; missing: boolean } {
  if (r.profile) {
    const p = profiles.find((x) => x.id === r.profile) ?? null;
    if (!p) return { agent: r.agent, model: null, provider: null, profile: null, profileId: null, missing: true };
    return { agent: profileAgent(p), model: p.model, provider: p.provider ?? null, profile: p, profileId: p.id, missing: false };
  }
  if (r.model) {
    return { agent: r.agent, model: r.model, provider: r.provider, profile: null, profileId: null, missing: false };
  }
  const def = defaultSessionChoice(r.agent, profiles, defaults);
  const p = def.profile ? (profiles.find((x) => x.id === def.profile) ?? null) : null;
  return { agent: def.agent, model: def.model ?? null, provider: def.provider ?? null, profile: p, profileId: def.profile ?? null, missing: false };
}

/** A model of Claude Code's family word (`opus`) and a whole id of it (`claude-opus-5-5`) are the same model for a role. */
function sameModel(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (v: string | null | undefined) => (v && v.toLowerCase() !== 'default' ? v.toLowerCase().replace(/\[1m\]$/, '') : null);
  const x = n(a);
  const y = n(b);
  if (!x || !y) return !x && !y;
  if (x === y) return true;
  const family = (short: string, whole: string) => /^[a-z]+$/.test(short) && whole.split(/[-_./:]/).includes(short);
  return family(x, y) || family(y, x);
}

/**
 * The session already runs on the role's model or profile (T-293, T-302): the role is left out — a subagent on the same
 * model adds nothing but a second conversation. When `defaults` is passed, `model: null` («по умолчанию») on either
 * side expands through `chat_profile`/`chat_model` (and Codex/Antigravity equivalents).
 */
export function roleSameAsSession(r: AgentRole, s: SessionChoice, profiles: readonly ModelProfile[], defaults?: AgentDefaults): boolean {
  if (r.profile && s.profile && r.profile === s.profile) return true;
  const t = roleTarget(r, profiles, defaults);
  if (t.missing) return false;
  let sAgent = s.agent;
  let sProfileId: string | null = s.profile ?? null;
  let sModel: string | null = s.model ?? null;
  let sProvider: string | null = s.provider ?? null;
  const modelIsDefault = !sModel || sModel.toLowerCase() === 'default';
  if (sProfileId) {
    const sp = profiles.find((p) => p.id === sProfileId) ?? null;
    if (sp) {
      sAgent = profileAgent(sp);
      sModel = sp.model;
      sProvider = sp.provider ?? null;
    }
  } else if (modelIsDefault && !sProvider) {
    const def = defaultSessionChoice(s.agent, profiles, defaults);
    sAgent = def.agent;
    sProfileId = def.profile ?? null;
    sModel = def.model ?? null;
    sProvider = def.provider ?? null;
  }
  if (t.profileId && sProfileId && t.profileId === sProfileId) return true;
  return t.agent === sAgent && (t.provider ?? null) === (sProvider ?? null) && sameModel(t.model, sModel);
}

/** «Claude Code · opus · высокая» / «профиль «Opus high» (Claude Code)» — where a role runs, for the registry and the window. */
export function roleWhere(r: AgentRole, profiles: readonly ModelProfile[], nameOfProvider: (id: string) => string = (id) => id): string {
  const t = roleTarget(r, profiles);
  const level = r.effort ? profileLevelLabel(r.effort) : '';
  if (r.profile) {
    if (t.missing) return 'профиль удалён';
    return [`профиль «${t.profile!.name}»`, AGENT_LABEL[t.agent], level].filter(Boolean).join(' · ');
  }
  return [AGENT_LABEL[r.agent], r.model ?? 'модель по умолчанию', r.provider ? nameOfProvider(r.provider) : '', level].filter(Boolean).join(' · ');
}

/** The registry of the roles at most this long: the context of a session start has 10 000 characters for everything. */
export const ROLES_CONTEXT_MAX = 3500;

export const ROLES_HEADER = '# Роли агентов (настройки доски QED)';

/** The rules every role goes by, whatever it is. */
const ROLES_RULES = [
  'Роль — живой субагент на своей модели для своей части работы: MCP-мост `qed` (`call_agent` / `start_agent` с полем `role`) или `qed agent --role "<название>" --desc "<что делает>" --stdin` (навык qed-agent).',
  'Роли работают по ходу задачи; итоговый разбор всей правки — у «Второго мнения», не повторяй его ролью.',
  'Попадание под «Звать» активной роли главнее «тихого старта» СДВГ, совета «реализация — сам» и правила автостарта «по умолчанию без обычных субагентов»: не пропускай роль молча.',
  'Правила ролей едины для всех задач, включая автостарт (--now и по времени): автовызов — согласие уже дано в настройках, зови без вопроса (перед вызовом одна строка «Зову роль «…»: зачем»); по согласию — до её части работы спроси одной строкой «Тебе: …».',
  'Отказ команды (роль выключена, лимит у порога, программы нет) — работу делай сам. Роль «правит файлы» — после её работы прими результат и сам проверь, что всё работает; «только совет» ничего не пишет, правки за тобой.',
];

/** The rule of a trigger: said once, for the triggers the shown roles have. */
const TRIGGER_RULES: Partial<Record<AgentRole['trigger'], string>> = {
  architecture:
    'Перепись архитектуры — только по одному из трёх признаков: задача пересматривает прошлое решение QED (спорит с прошлым решением); меняет несущую стену — общий формат данных, протокол, контракт между модулями; вводит новый слой или подсистему с нуля. Дописывание и переделка внутри старых правил — сам.',
  stuck:
    'Глухой тупик — только после того, как сам глубоко прокопал проблему: отдать её роли через пять минут — халтура. При вызове передай доказательный список: проверенные и опровергнутые гипотезы, факты.',
};

/** The lines of one role: its head, then «Звать», «Не звать», «Передать» (`short` — «Звать» alone). */
function roleLines(r: AgentRole, profiles: readonly ModelProfile[], short: boolean, nameOfProvider?: (id: string) => string): string[] {
  const head = `- «${r.name}» — ${[ROLE_TRIGGER_LABEL[r.trigger], ROLE_CALL_LABEL[r.call], ROLE_ACCESS_LABEL[r.access], roleWhere(r, profiles, nameOfProvider)].join(' · ')}`;
  const rules = short ? [['Звать', r.when]] : [['Звать', r.when], ['Не звать', r.not], ['Передать', r.handoff]];
  return [head, ...rules.filter(([, v]) => v.trim()).map(([k, v]) => `  ${k}: ${v.replace(/\s*\n\s*/g, ' ')}`)];
}

export interface RolesContext {
  /** the block for the session; '' — no role is shown */
  text: string;
  /** the roles shown */
  shown: AgentRole[];
  /** the enabled roles left out: the session runs on their model or profile, or the profile is gone */
  skipped: { role: AgentRole; why: 'same' | 'missing' }[];
}

/**
 * The registry of the enabled roles for a session on `session` (T-293): the rules, then a line and its rules per
 * role — within ROLES_CONTEXT_MAX (the long form, else «Звать» alone, else as many roles as fit and the count of the
 * rest). A role on the session's own model or profile, and one whose profile is gone, are left out with a line of why.
 */
export function rolesContext(
  roles: readonly AgentRole[],
  session: SessionChoice,
  profiles: readonly ModelProfile[],
  nameOfProvider?: (id: string) => string,
  defaults?: AgentDefaults,
): RolesContext {
  const shown: AgentRole[] = [];
  const skipped: RolesContext['skipped'] = [];
  for (const r of roles) {
    if (!r.enabled) continue;
    if (roleTarget(r, profiles, defaults).missing) skipped.push({ role: r, why: 'missing' });
    else if (roleSameAsSession(r, session, profiles, defaults)) skipped.push({ role: r, why: 'same' });
    else shown.push(r);
  }
  if (!shown.length) return { text: '', shown, skipped };
  const triggers = [...new Set(shown.map((r) => r.trigger))].flatMap((t) => (TRIGGER_RULES[t] ? [TRIGGER_RULES[t]!] : []));
  const left = skipped.length
    ? [`Пропущены: ${skipped.map((s) => `«${s.role.name}» — ${s.why === 'same' ? 'сессия уже на её модели' : 'её профиль удалён'}`).join('; ')}.`]
    : [];
  const head = [ROLES_HEADER, ...ROLES_RULES, ...triggers];
  const build = (short: boolean, n: number) => {
    const body = shown.slice(0, n).flatMap((r) => roleLines(r, profiles, short, nameOfProvider));
    const more = n < shown.length ? [`… и ещё ${shown.length - n} — список: qed agent --list`] : [];
    return [...head, ...body, ...more, ...left].join('\n');
  };
  for (const short of [false, true]) {
    const t = build(short, shown.length);
    if (t.length <= ROLES_CONTEXT_MAX) return { text: t, shown, skipped };
  }
  for (let n = shown.length - 1; n >= 1; n--) {
    const t = build(true, n);
    if (t.length <= ROLES_CONTEXT_MAX) return { text: t, shown: shown.slice(0, n), skipped };
  }
  return { text: build(true, 1).slice(0, ROLES_CONTEXT_MAX), shown: shown.slice(0, 1), skipped };
}

/**
 * What a board's Claude Code session runs on, for its start hook (`qed hook session-start` reads its own environment):
 * the server puts the session's choice there when it starts it (src/server/sessions.ts `spawnPty`).
 */
export const SESSION_CHOICE_ENV = { agent: 'QED_SESSION_AGENT', profile: 'QED_SESSION_PROFILE', model: 'QED_SESSION_MODEL', provider: 'QED_SESSION_PROVIDER' } as const;

/** The session's choice from its environment; Claude Code with its default model when the server put nothing there. */
export function sessionChoiceFromEnv(env: Record<string, string | undefined>): SessionChoice {
  const v = (k: string) => (env[k]?.trim() ? env[k]!.trim() : null);
  const agent = v(SESSION_CHOICE_ENV.agent);
  return {
    agent: isAgentKind(agent) ? agent : 'claude',
    profile: v(SESSION_CHOICE_ENV.profile),
    model: v(SESSION_CHOICE_ENV.model),
    provider: v(SESSION_CHOICE_ENV.provider),
  };
}

/** The environment that tells the start hook what the session runs on (`sessionChoiceFromEnv` reads it back). */
export function sessionChoiceEnv(s: SessionChoice): Record<string, string> {
  return {
    [SESSION_CHOICE_ENV.agent]: s.agent,
    ...(s.profile ? { [SESSION_CHOICE_ENV.profile]: s.profile } : {}),
    ...(s.model ? { [SESSION_CHOICE_ENV.model]: s.model } : {}),
    ...(s.provider ? { [SESSION_CHOICE_ENV.provider]: s.provider } : {}),
  };
}

/**
 * A request of «Сгенерировать условия» (POST /api/roles/rules, the stdin of `qed role-rules`) → the request, or why it
 * is not one. The description and the examples are cut to what the model needs; one of them is enough.
 */
export function parseRoleRulesRequest(text: string): RoleRulesRequest | string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return 'запрос не JSON';
  }
  if (!isObj(v)) return 'запрос — JSON-объект';
  const str = (x: unknown, max: number) => (typeof x === 'string' ? x.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
  const name = str(v.name, 80);
  const about = str(v.about, ROLE_RULE_MAX * 2);
  const examples = (Array.isArray(v.examples) ? v.examples : []).map((e) => str(e, ROLE_RULE_MAX)).filter(Boolean).slice(0, 3);
  if (!about && !examples.length) return 'опиши роль или дай пример задачи';
  return { name, about, examples, trigger: isRoleTrigger(v.trigger) ? v.trigger : 'topic' };
}
