/**
 * Agent roles (T-293, api.ts `AgentRole`, SPEC §«HTTP/WS API» «Роли агентов»): `roles` of `~/.qed/settings.json`. The
 * reading side is shared (src/shared/settings.ts `readRoles`, src/shared/roles.ts); only the server writes them, one
 * change at a time (each is synchronous). A session reads them when it starts (its hook, its thread's instructions): a
 * change applies to the next start, `/clear` or compaction of a session.
 */
import { randomBytes } from 'node:crypto';
import {
  AGENT_KINDS,
  PROFILE_ID_RE,
  ROLE_ACCESS,
  ROLE_CALLS,
  ROLE_NAME_MAX,
  ROLE_QUOTA_MAX,
  ROLE_QUOTA_MIN,
  ROLE_RULE_MAX,
  ROLE_TRIGGERS,
  ROLES_OWN_MAX,
  isAgentKind,
  isAgyEffort,
  isCodexEffort,
  isEffortLevel,
  isModelValue,
  isProfileLevel,
  isRoleAccess,
  isRoleCall,
  isRoleTrigger,
  isThinkLevel,
  profileAgent,
  type AgentRole,
  type ModelProfile,
  type Provider,
  type RoleSave,
  type RolesResponse,
} from '../shared/api.js';
import { AGENT_LABEL, profileLevelLabel } from '../shared/labels.js';
import { roleLogNextTo } from '../shared/rolelog.js';
import { presetRole, roleEntry, rolesFromRaw } from '../shared/roles.js';
import { readProfiles, readSettingsFile } from '../shared/settings.js';
import { writeFileAtomic } from '../shared/store.js';

/** A role operation refused by the rules: the HTTP status and the words for the person. */
export class RoleRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface RoleSaveContext {
  profiles?: readonly ModelProfile[];
  providers?: readonly Provider[];
}

/**
 * A body of POST / PUT → the role to keep, or what is wrong with it in words («что не так → что сделать»). The model is
 * any well-formed name of the agent's list (the subagent's start checks it against the list); a profile must exist and
 * gives its own agent; a provider must exist; a level must be one the agent knows.
 */
export function parseRoleSave(body: unknown, ctx: RoleSaveContext = {}): RoleSave | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'тело должно быть JSON-объектом';
  const b = body as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name) return 'нужно название роли';
  if (name.length > ROLE_NAME_MAX) return `название длиннее ${ROLE_NAME_MAX} знаков → сократи его`;
  if (typeof b.enabled !== 'boolean') return 'включена ли роль — true или false';
  if (!isAgentKind(b.agent)) return `агент ${JSON.stringify(b.agent ?? null)} — нужен один из: ${AGENT_KINDS.join(', ')}`;
  let agent = b.agent;
  const opt = (v: unknown) => (v === undefined || v === null || v === '' ? null : v);
  const profile = opt(b.profile);
  if (profile !== null && (typeof profile !== 'string' || !PROFILE_ID_RE.test(profile))) return `профиль ${JSON.stringify(profile)} — нужен номер профиля или null`;
  const model = opt(b.model);
  if (model !== null && !isModelValue(model)) return `модель ${JSON.stringify(model)} — нужно имя модели одним словом или null`;
  const provider = opt(b.provider);
  if (provider !== null && (typeof provider !== 'string' || !PROFILE_ID_RE.test(provider))) return `провайдер ${JSON.stringify(provider)} — нужен номер провайдера или null`;
  if (profile && (model || provider)) return 'профиль или модель — что-то одно';
  if (profile && ctx.profiles) {
    const p = ctx.profiles.find((x) => x.id === profile);
    if (!p) return 'профиля нет — его удалили, обнови окно настроек';
    agent = profileAgent(p);
  }
  if (provider) {
    if (!model) return 'провайдер — только вместе с моделью';
    if (ctx.providers && !ctx.providers.some((p) => p.id === provider)) return 'провайдера нет — его удалили, обнови окно настроек';
  }
  const effort = opt(b.effort);
  if (effort !== null && !isProfileLevel(effort)) return `уровень размышлений ${JSON.stringify(effort)} — нужен один из уровней модели или null`;
  if (effort !== null) {
    const effectiveProvider = profile && ctx.profiles ? (ctx.profiles.find((x) => x.id === profile)?.provider ?? null) : provider;
    const fits =
      agent === 'codex'
        ? effectiveProvider
          ? isThinkLevel(effort) || effort === 'none'
          : isCodexEffort(effort) || effort === 'off'
        : agent === 'antigravity'
          ? isAgyEffort(effort)
          : effectiveProvider
            ? isThinkLevel(effort)
            : isEffortLevel(effort);
    if (!fits) return `уровень «${profileLevelLabel(effort)}» (${effort}) ${effectiveProvider ? 'у провайдера в ' : ''}${AGENT_LABEL[agent]} не знает → выбери другой`;
  }
  if (!isRoleTrigger(b.trigger)) return `когда звать ${JSON.stringify(b.trigger ?? null)} — нужен один из: ${ROLE_TRIGGERS.join(', ')}`;
  if (!isRoleCall(b.call)) return `как звать ${JSON.stringify(b.call ?? null)} — нужен один из: ${ROLE_CALLS.join(', ')}`;
  if (!isRoleAccess(b.access)) return `права ${JSON.stringify(b.access ?? null)} — нужен один из: ${ROLE_ACCESS.join(', ')}`;
  const quota = opt(b.quota);
  if (quota !== null && (typeof quota !== 'number' || !Number.isInteger(quota) || quota < ROLE_QUOTA_MIN || quota > ROLE_QUOTA_MAX))
    return `порог лимита — целое от ${ROLE_QUOTA_MIN} до ${ROLE_QUOTA_MAX} % или null`;
  const rule = (k: 'when' | 'not' | 'handoff', title: string): string | { error: string } => {
    const v = b[k] ?? '';
    if (typeof v !== 'string') return { error: `«${title}» — текстом` };
    const t = v.replace(/\r\n?/g, '\n').trim();
    if (t.length > ROLE_RULE_MAX) return { error: `«${title}» длиннее ${ROLE_RULE_MAX} знаков → сократи` };
    return t;
  };
  const when = rule('when', 'Когда звать');
  const not = rule('not', 'Когда НЕ звать');
  const handoff = rule('handoff', 'Что передать роли');
  for (const r of [when, not, handoff]) if (typeof r !== 'string') return r.error;
  if (b.enabled === true && !(when as string)) return 'включённой роли нужно «Когда звать» → напиши его или сгенерируй';
  return {
    enabled: b.enabled,
    name,
    agent,
    profile: profile as string | null,
    model: profile ? null : (model as string | null),
    provider: profile ? null : (provider as string | null),
    effort: effort as RoleSave['effort'],
    trigger: b.trigger,
    call: b.call,
    access: b.access,
    quota: quota as number | null,
    when: when as string,
    not: not as string,
    handoff: handoff as string,
  };
}

export function rolesResponse(file: string): RolesResponse {
  return { roles: rolesFromRaw(readSettingsFile(file)), log: roleLogNextTo(file) };
}

/** The roles of the file, whole; every other key of the file is kept, the write is atomic. */
function writeRoles(raw: Record<string, unknown>, roles: readonly AgentRole[], file: string): void {
  raw.roles = roles.map(roleEntry);
  writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
}

/** A role of the person's own: at the end of the list. */
export function createRole(save: RoleSave, file: string): AgentRole {
  const raw = readSettingsFile(file);
  const roles = rolesFromRaw(raw);
  if (roles.filter((r) => !r.preset).length >= ROLES_OWN_MAX) throw new RoleRefusal(409, `своих ролей уже ${ROLES_OWN_MAX} → удали ненужную`);
  if (roles.some((r) => r.name.toLowerCase() === save.name.toLowerCase())) throw new RoleRefusal(409, `роль «${save.name}» уже есть → назови новую иначе`);
  const taken = new Set(roles.map((r) => r.id));
  let id = newId();
  while (taken.has(id)) id = newId();
  const role: AgentRole = { id, ...save };
  writeRoles(raw, [...roles, role], file);
  return role;
}

/** The whole role replaced; its id, its preset and its place stay. */
export function updateRole(id: string, save: RoleSave, file: string): AgentRole {
  const raw = readSettingsFile(file);
  const roles = rolesFromRaw(raw);
  const at = roles.findIndex((r) => r.id === id);
  if (at < 0) throw new RoleRefusal(404, 'роли нет — её удалили, обнови окно настроек');
  if (roles.some((r, i) => i !== at && r.name.toLowerCase() === save.name.toLowerCase())) throw new RoleRefusal(409, `роль «${save.name}» уже есть → назови эту иначе`);
  const role: AgentRole = { id, ...(roles[at].preset ? { preset: roles[at].preset } : {}), ...save };
  roles[at] = role;
  writeRoles(raw, roles, file);
  return role;
}

/** A role of the person's own leaves the list; a ready-made one comes back as it came (off). */
export function deleteRole(id: string, file: string): { role: AgentRole; reset: boolean } {
  const raw = readSettingsFile(file);
  const roles = rolesFromRaw(raw);
  const gone = roles.find((r) => r.id === id);
  if (!gone) throw new RoleRefusal(404, 'роли нет — её уже удалили');
  if (gone.preset) {
    const fresh = presetRole(gone.preset);
    writeRoles(
      raw,
      roles.map((r) => (r.id === id ? fresh : r)),
      file,
    );
    return { role: fresh, reset: true };
  }
  writeRoles(
    raw,
    roles.filter((r) => r.id !== id),
    file,
  );
  return { role: gone, reset: false };
}

/** The profiles a save is checked against (all three agents'). */
export function roleProfiles(file: string): ModelProfile[] {
  return readProfiles(file);
}

function newId(): string {
  return randomBytes(4).toString('hex');
}
