/**
 * The agent roles on the board's side (T-293, ui/design/roles.md): GET /api/roles when «Роли агентов» opens; each change
 * answers with the whole list, which lives in the store. «Сгенерировать условия» and the journal of the calls are asked
 * by the theme itself.
 */
import type { RoleCallEntry, RoleRulesRequest, RoleRulesResponse, RoleSave } from '@shared/api';
import { ApiError, rest } from './api';
import { setState } from './store';

let inflight: Promise<void> | null = null;

/** Reads the list once per call in flight; a server older than the roles (404) has none; down — the last list stays. */
export function loadRoles(): Promise<void> {
  inflight ??= rest
    .roles()
    .then((r) => setState({ roles: r }))
    .catch((e) => {
      if (e instanceof ApiError && e.status === 404) setState({ roles: { roles: [], log: '' } });
    })
    .finally(() => (inflight = null));
  return inflight;
}

/** The server's words; a board newer than its server (only dist/ui was swapped) says so. */
function why(e: unknown): string {
  if (e instanceof ApiError && e.status === 404 && /не найден|not found/i.test(e.message)) return 'Сервер старой версии не знает ролей → перезапусти QED.';
  return (e as Error).message;
}

/** Saves a new role (`id` null) or the change of one; '' — saved, otherwise why not. */
export async function saveRole(id: string | null, save: RoleSave): Promise<string> {
  try {
    setState({ roles: await (id ? rest.updateRole(id, save) : rest.createRole(save)) });
    return '';
  } catch (e) {
    return why(e);
  }
}

/** A role of the person's own goes; a ready-made one comes back as it came. */
export async function removeRole(id: string): Promise<string> {
  try {
    setState({ roles: await rest.deleteRole(id) });
    return '';
  } catch (e) {
    return why(e);
  }
}

/** «Сгенерировать условия»: the three fields, or why not. */
export async function generateRules(req: RoleRulesRequest): Promise<{ ok: true; rules: RoleRulesResponse } | { ok: false; error: string }> {
  try {
    return { ok: true, rules: await rest.roleRules(req) };
  } catch (e) {
    return { ok: false, error: why(e) };
  }
}

/** The latest calls of the roles, newest first; [] when the server has none or is older. */
export async function loadRoleLog(): Promise<{ entries: RoleCallEntry[]; file: string }> {
  try {
    return await rest.roleLog();
  } catch {
    return { entries: [], file: '' };
  }
}
