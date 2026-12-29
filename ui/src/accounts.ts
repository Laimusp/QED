/**
 * Client actions for official harness multi-account management and login wizards (T-418).
 * Optimistically updates the store from REST responses (the WS echo follows) and formats server refusals.
 */
import type {
  AccountImportLocalRequest,
  AccountLoginCommitRequest,
  AccountLoginResolveRequest,
  AccountLoginStartRequest,
  AccountLoginSubmitRequest,
  AccountLoginView,
  AccountPatchRequest,
  AccountView,
  AgentAccountsGroup,
  AgentKind,
} from '@shared/api';
import { AGENT_LABEL, plural } from '@shared/labels';
import { ApiError, rest } from './api';
import { refreshHelperLimits } from './helpers';
import { refreshLimits } from './limits';
import { addToast, setAccountLogin, setAccounts, upsertAccountGroup, upsertAccountView } from './store';

function errorText(e: unknown): string {
  return e instanceof ApiError ? (e.lines.length ? e.lines.join('\n') : e.message) : String((e as Error)?.message ?? e);
}

/** Loads the full multi-account snapshot (`GET /api/accounts`). Silent on older servers (404). */
export async function loadAccounts(): Promise<void> {
  try {
    setAccounts(await rest.accounts());
  } catch {
    /* server unreachable or older than T-418 */
  }
}

/** Switches the active account of `agent` for new launches; existing chats keep their bound account. */
export async function switchAccount(agent: AgentKind, id: string): Promise<string | null> {
  try {
    const res = await rest.switchAccount(agent, id);
    upsertAccountGroup(res.group);
    const chosen = res.group.accounts.find((a) => a.id === id);
    const who = chosen ? `«${chosen.label}»` : '';
    const tail =
      res.live_other_sessions > 0
        ? ` · ${res.live_other_sessions} ${plural(res.live_other_sessions, ['открытый чат остался', 'открытых чата остались', 'открытых чатов остались'])} на прежнем`
        : '';
    addToast('info', `${AGENT_LABEL[agent]}: для новых запусков ${who}${tail}`);
    if (agent === 'claude') void refreshLimits(false);
    else void refreshHelperLimits(false);
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: не удалось переключить аккаунт — ${msg}`);
    return msg;
  }
}

export async function patchAccount(agent: AgentKind, id: string, body: AccountPatchRequest): Promise<{ account?: AccountView; error?: string }> {
  try {
    const account = await rest.patchAccount(agent, id, body);
    upsertAccountView(account);
    return { account };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function setAccountAutoSwitch(agent: AgentKind, autoSwitch: boolean): Promise<string | null> {
  try {
    const group = await rest.setAccountPolicy(agent, autoSwitch);
    upsertAccountGroup(group);
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: ${msg}`);
    return msg;
  }
}

export async function removeAccount(agent: AgentKind, id: string, keepHistory = false): Promise<string | null> {
  try {
    const group = await rest.removeAccount(agent, id, keepHistory);
    upsertAccountGroup(group);
    addToast('info', `${AGENT_LABEL[agent]}: аккаунт удалён`);
    if (agent === 'claude') void refreshLimits(false);
    else void refreshHelperLimits(false);
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: не удалось удалить — ${msg}`);
    return msg;
  }
}

export async function importLocalAccount(
  agent: AgentKind,
  body: AccountImportLocalRequest = {},
): Promise<{ account?: AccountView; group?: AgentAccountsGroup; error?: string }> {
  try {
    const res = await rest.importLocalAccount(agent, body);
    upsertAccountGroup(res.group);
    addToast('info', `${AGENT_LABEL[agent]}: подхвачен вход «${res.account.label}»`);
    if (agent === 'claude') void refreshLimits(false);
    else void refreshHelperLimits(false);
    return res;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: ${msg}`);
    return { error: msg };
  }
}

export async function refreshAccount(agent: AgentKind, id: string): Promise<string | null> {
  try {
    const account = await rest.refreshAccount(agent, id);
    upsertAccountView(account);
    addToast('info', `${AGENT_LABEL[agent]}: статус обновлён (${account.email || account.label})`);
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: не удалось обновить — ${msg}`);
    return msg;
  }
}

export async function startAccountLogin(
  agent: AgentKind,
  body: AccountLoginStartRequest,
): Promise<{ login?: AccountLoginView; error?: string }> {
  try {
    const login = await rest.startAccountLogin(agent, body);
    setAccountLogin(agent, login);
    if (login.phase === 'done') void loadAccounts();
    return { login };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function submitAccountLogin(
  agent: AgentKind,
  body: AccountLoginSubmitRequest,
): Promise<{ login?: AccountLoginView; error?: string }> {
  try {
    const login = await rest.submitAccountLogin(agent, body);
    setAccountLogin(agent, login);
    if (login.phase === 'done') void loadAccounts();
    return { login };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function resolveAccountLogin(
  agent: AgentKind,
  body: AccountLoginResolveRequest,
): Promise<{ login?: AccountLoginView; error?: string }> {
  try {
    const login = await rest.resolveAccountLogin(agent, body);
    setAccountLogin(agent, login);
    if (login.phase === 'done') void loadAccounts();
    return { login };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function commitAccountLogin(
  agent: AgentKind,
  body: AccountLoginCommitRequest,
): Promise<{ group?: AgentAccountsGroup; error?: string }> {
  try {
    const res = await rest.commitAccountLogin(agent, body);
    upsertAccountGroup(res.group);
    if (agent === 'claude') void refreshLimits(false);
    else void refreshHelperLimits(false);
    return { group: res.group };
  } catch (e) {
    return { error: errorText(e) };
  }
}

export async function cancelAccountLogin(agent: AgentKind): Promise<string | null> {
  try {
    const group = await rest.cancelAccountLogin(agent);
    upsertAccountGroup(group);
    addToast('info', agent === 'antigravity' ? 'Вход отменён · прежний вход восстановлен' : 'Вход отменён');
    return null;
  } catch (e) {
    const msg = errorText(e);
    addToast('error', `${AGENT_LABEL[agent]}: ${msg}`);
    return msg;
  }
}
