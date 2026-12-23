/** UI actions that span store + REST + terminals. Components call these, not `rest` directly. */
import { SKILL_DONE, SKILL_REVIEW, agentOf, type AgentKind, type ProjectsUpdate, type SessionInfo, type SessionOrderUpdate, type TaskAction, type TaskKind } from '@shared/api';
import { agentProgram, agentWho, sessionCaps } from './lib/agent';
import { RELATION_LABEL, REVIEW_LABEL, TASK_ACTION_LABEL, TASK_KIND_LABEL, taskRef } from '@shared/labels';
import { ApiError, rest } from './api';
import {
  addTask,
  addToast,
  applyServer,
  applyState,
  beginBusy,
  beginSessionSwitch,
  clearSessionSwitch,
  closeTab,
  closingTabs,
  endBusy,
  flashTab,
  getState,
  isLive,
  linkResultCount,
  markLinking,
  markTabClosing,
  openTab,
  openTabs,
  revealSessions,
  selectTask,
  sessionsById,
  sessionsByTask,
  setDoneErrors,
  setPickerOpen,
  setState,
  setTaskImages,
  tabDropped,
  tabsToOpen,
  tasksById,
  upsertSession,
  waitForRepo,
} from './store';
import { profileDrafts } from './chat/profileDraft';
import { drafts, viewOf } from './chat/store';
import { refusedLines } from './lib/edit';
import { atWork } from '@shared/asks';
import { queuedLocal, startingReview, usableHelpers } from './lib/helpers';
import { applyPrefs, sameRoot } from './lib/projects';
import { applyOrderUpdate, orderTabs, sessionOrderOf } from './lib/sessionorder';
import { share } from './lib/share';
import { refusalText } from './lib/text';
import { note } from './lib/trail';
import { terminals } from './terminals';

/** The server's lines of a failure (lists stay lists), else its message. */
function errorText(e: unknown): string {
  return e instanceof ApiError ? (e.lines.length ? e.lines.join('\n') : e.message) : String((e as Error)?.message ?? e);
}

/** An error toast: one line per server line (lists stay lists), kept until closed. */
function fail(e: unknown, prefix?: string): void {
  const msg = errorText(e);
  addToast('error', prefix ? `${prefix}: ${msg}` : msg);
}

/** «T-002 «Кэш ответов API»» for toasts: the number alone says nothing. */
function ref(id: string): string {
  return taskRef(id, tasksById(getState().tasks).get(id)?.title, 30);
}

/** A refused action on a task: «T-003 «…» · <action>: …», unless the server's text already starts with the task. */
function failTask(e: unknown, taskId: string, action: TaskAction): void {
  addToast('error', refusalText(errorText(e), taskId, `${ref(taskId)} · ${TASK_ACTION_LABEL[action]}`));
}

/** The same for a decision record. */
function recordRef(id: string): string {
  return taskRef(id, getState().records.find((r) => r.id === id)?.title, 30);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Runs `fn` as the task's one action in flight (store.busy); while it runs, a second action for the same task is
 * dropped. Entry points use it (double click, dock buttons, card menu, panel, drops) — never the actions inside each other.
 */
export async function exclusive(taskId: string, fn: () => Promise<unknown>): Promise<void> {
  if (!beginBusy(taskId)) return;
  try {
    await fn();
  } finally {
    endBusy(taskId);
  }
}

/**
 * Creates a task from the text (its first line is the title) and its pictures (base64, T-094): the new task's id.
 * Refused — null: a notice says why, and `refused` (the phone's sheet, which covers the notices) gets the server's
 * lines too. The card made but its pictures not kept — the task stays, a notice says what became of them.
 */
export async function createTask(text: string, refused?: (lines: string[]) => void, images?: string[]): Promise<string | null> {
  try {
    const r = await rest.createTask(text, undefined, images);
    const { task } = r;
    addTask(task, !task.linked);
    if (r.images) setTaskImages(task.id, r.images);
    if (r.images_error) addToast('warn', `${taskRef(task.id, task.title)}: ${r.images_error}`);
    return task.id;
  } catch (e) {
    fail(e, 'задача не создана');
    refused?.(errorText(e).split('\n'));
    return null;
  }
}

/**
 * «В работу» of a new task (T-107), once `createTask` made its card: the task is started and its terminal opened — what a
 * drag to «В работе» does. With an explicit `agent` (right-click on «В работу», T-289), the server receives the chosen
 * agent and starts the card itself (`openSession`, as in the queued card's right-click menu), so an unavailable agent
 * leaves the card in the queue. The session opens while the links are searched: its first prompt waits for them (the hook,
 * SPEC §«Сессии, обработчики, живое состояние»). The start refused — the card stays in the queue, a notice says why.
 */
export function startNewTask(id: string, agent?: AgentKind): Promise<void> {
  return exclusive(id, () => (agent ? openSession(id, false, agent) : startTask(id)));
}

export async function retryLink(id: string): Promise<void> {
  markLinking(id);
  try {
    await rest.link(id);
  } catch (e) {
    setState((s) => {
      const linking = new Set(s.linking);
      linking.delete(id);
      const linkErrors = new Map(s.linkErrors);
      linkErrors.set(id, e instanceof ApiError ? e.message : 'связи не определены');
      return { linking, linkErrors };
    });
    fail(e, ref(id));
  }
}

/**
 * Show the tab of a session: its chat (T-053), or its terminal when the tab shows the terminal (creates xterm +
 * attaches on first use; the dock focuses it). `reveal` — the person asked to see it: with the panel «Только вкладка»
 * «Сессии» opens (T-108); a start from the board (a card dropped into «В работе», «В работу») stays on the board.
 */
export function showSession(sessionId: string, reveal = true): void {
  openTab(sessionId);
  if (reveal) revealSessions();
  // the chat sends no size: the pty keeps whose it was
  if (viewOf(getState().dock.views, sessionId) !== 'term') return;
  terminals.open(sessionId);
  // the person chose it (a card, the panel, «Ждут тебя», a notice), as with a tab: the pty takes this board's size
  // (ui/design/phone.md §«Размер pty»); a terminal not drawn yet sends its size with its first fit
  terminals.claimFor(sessionId);
}

/**
 * The terminal of any session the board counts — a row of «Ждут тебя», a click on a notification (T-030): of the open
 * project at once; of another project (`away`) once the board has gone to that project — the task is chosen only then:
 * before the switch its number would be the open project's task. `select` — its task's panel too. false — not shown
 * (the session is gone, the switch failed, or another project was opened meanwhile).
 */
export async function goToSession(sessionId: string, select = false): Promise<boolean> {
  const here = (): boolean => {
    const s = getState();
    const session = sessionsById(s.sessions).get(sessionId);
    if (!session || tabDropped(session)) return false;
    if (select && session.task && tasksById(s.tasks).has(session.task)) selectTask(session.task);
    showSession(sessionId);
    return true;
  };
  if (here()) return true;
  const away = getState().away.find((a) => a.session_id === sessionId);
  if (!away) {
    addToast('info', 'Эта сессия уже закрыта.');
    return false;
  }
  const token = beginSessionSwitch(away.repo, sessionId, select);
  try {
    if ((await openRepo(away.repo)) !== 'ok') return false;
    if (!sameRoot(getState().repo?.root, away.repo)) return false;
    if (here()) return true;
    addToast('info', `${away.repo_name}: эта сессия уже закрыта.`);
    return false;
  } finally {
    clearSessionSwitch(token);
  }
}

/**
 * «Сессии» of the phone's header (T-135, ui/design/phone-sessions.md): the session shown last, at once — the active tab
 * stays active while the session is folded away; no open tab — the list of sessions rises from under the board.
 */
export function openLastSession(): void {
  const { dock } = getState();
  const id = dock.active && dock.tabs.includes(dock.active) ? dock.active : (dock.tabs[dock.tabs.length - 1] ?? null);
  if (!id) return setPickerOpen(true);
  setPickerOpen(false);
  showSession(id);
}

/**
 * `repo` of a spawn: the project the person acted in (T-167). Another board may switch the server's project while the
 * request is on its way — without it the same number would start the other project's task.
 */
const inProject = (root: string | undefined): { repo?: string } => (root ? { repo: root } : {});

/**
 * Open the task's terminal: focus the live session, or a new one — the server starts a queued task itself. `reveal` — as
 * `showSession`.
 */
export async function openSession(taskId: string, reveal = true, agent?: AgentKind): Promise<void> {
  const s = getState();
  // the task's number is this project's: the session opens in it, whatever project the server has open by then (T-167)
  const root = s.repo?.root;
  const live = sessionsByTask(s.sessions).get(taskId);
  if (live && isLive(live) && !agent) {
    showSession(live.session_id, reveal);
    return;
  }
  const task = tasksById(s.tasks).get(taskId);
  if (!task) return;
  if (task.status === 'done' || task.status === 'dropped') {
    addToast('info', `${ref(taskId)}: задача ${task.status === 'done' ? 'закрыта' : 'отменена'} — сессию открыть нельзя`);
    return;
  }
  const dims = terminals.dims(s.dock.active) ?? { cols: 120, rows: 30 };
  try {
    // the tab at once (T-213): the server answers with the session «запускается» and makes the worktree, runs `qed start`
    // (a queued task goes into work there — no start of its own before, it cost a second) and Claude Code in the
    // background; a start it can tell refused (open dependencies) is still its answer
    const { session } = await rest.spawn({ task: taskId, cols: dims.cols, rows: dims.rows, background: true, ...(agent && { agent }), ...inProject(root) });
    // the board went to another project meanwhile: the session runs in its own, its row is there (`away`)
    if (upsertSession(session, root)) showSession(session.session_id, reveal);
  } catch (e) {
    fail(e, `${ref(taskId)}: ${task.status === 'backlog' ? 'старт отклонён' : 'сессия не открылась'}`);
  }
}

/** `exclusive` key of «+» on the dock: a double click opens one chat, not two (never equal to a task id). */
export const CHAT_BUSY = 'chat';

/**
 * «+» on the dock: a new chat without a task — Claude Code in the project folder, no card, no `qed start` (SPEC §«Интерфейс»);
 * with «Ctrl+Q и «+» открывают чат» → «Без проекта» (T-200, T-214) the server opens it without a project. `prompt` — its first message («Изменить»
 * of the project's release in the settings: `/qed-release`): such a chat is about the project — always in it. `loose` —
 * where it opens whatever the setting says (Ctrl+W, `openOtherChat`); absent — by the setting, on the server. `agent` —
 * an explicit one-off agent choice from the right-click menu (T-304); absent — the server's chat launch rule.
 */
export async function openChat(prompt?: string, loose?: boolean, agent?: AgentKind): Promise<void> {
  const root = getState().repo?.root;
  const dims = terminals.dims(getState().dock.active) ?? { cols: 120, rows: 30 };
  const where = prompt ? { prompt, loose: false } : loose === undefined ? {} : { loose };
  try {
    const { session } = await rest.spawn({ task: null, cols: dims.cols, rows: dims.rows, ...where, ...(agent ? { agent } : {}), ...inProject(root) });
    if (prompt) profileDrafts.markStarted(session.session_id);
    if (upsertSession(session, root)) showSession(session.session_id);
  } catch (e) {
    fail(e, 'чат не открылся');
  }
}

/**
 * Ctrl+W (T-214, `newChatHint`): a new chat of the other kind than Ctrl+Q and «+» — in the open project while they open
 * chats without a project (`BoardSettings.chat_loose`), without a project otherwise. Settings not read yet count as
 * «в проекте», as the hint of «+» does.
 */
export function openOtherChat(): Promise<void> {
  return openChat(undefined, getState().settings?.settings.chat_loose !== true);
}

/** `exclusive` key of a chat being moved (T-200): one move at a time, however many drops. */
export const moveBusy = (sessionId: string): string => `move:${sessionId}`;

/**
 * A chat dropped on a project in «Сессии» (T-200): `to` — that project's root, null — «Без проекта». The server moves
 * its journal there and goes on with it (a live one — a new Claude Code with the same conversation); the row moves with
 * the state that follows. Refused — a notice says why (Claude works, waits for an answer…).
 */
export async function moveChat(sessionId: string, to: string | null, opts?: { index?: number; order?: string[] }): Promise<void> {
  try {
    await rest.moveChat(sessionId, to, opts);
  } catch (e) {
    fail(e, 'чат не перенесён');
  }
}

/** `exclusive` key of a past chat being continued: one Claude Code per chat, however many taps. */
export const resumeBusy = (sessionId: string): string => `chat:${sessionId}`;

/**
 * A past chat from «Прошлые чаты» (T-060): a live one — its tab; an ended one goes on where it stopped (`claude --resume`,
 * the same session and journal), its tab in front. Its old terminal, if the tab had one, attaches anew to the new pty.
 */
export async function resumeChat(sessionId: string, loose = false): Promise<void> {
  const s = getState();
  // a past chat is the open project's — its journal is in that project's folder — or one without a project (T-200)
  const root = s.repo?.root;
  const known = sessionsById(s.sessions).get(sessionId);
  if (known && isLive(known)) {
    showSession(sessionId);
    return;
  }
  if (terminals.has(sessionId)) terminals.close(sessionId);
  const dims = terminals.dims(s.dock.active) ?? { cols: 120, rows: 30 };
  try {
    const { session } = await rest.spawn({ task: null, resume: sessionId, cols: dims.cols, rows: dims.rows, ...(loose || known?.loose ? { loose: true } : inProject(root)) });
    if (upsertSession(session, root)) showSession(session.session_id);
  } catch (e) {
    fail(e, 'чат не открылся');
  }
}

/** Wakes an idle-asleep session in place via POST /api/sessions/:id/wake (T-312). */
export async function wakeSession(sessionId: string): Promise<void> {
  const s = getState();
  const root = s.repo?.root;
  const known = sessionsById(s.sessions).get(sessionId);
  if (known && isLive(known)) {
    showSession(sessionId);
    return;
  }
  if (terminals.has(sessionId)) terminals.close(sessionId);
  try {
    const { session } = await rest.wakeSession(sessionId);
    if (upsertSession(session, root)) showSession(session.session_id);
  } catch (e) {
    fail(e, 'сессия не проснулась');
  }
}

/** Every live session gets its tab back (`tabsToOpen`) — not in front: the dock keeps showing what it shows. */
export function restoreTabs(sessions: readonly SessionInfo[]): void {
  const st = getState();
  const ids = tabsToOpen(sessions, st.dock.tabs, closingTabs(), st.repo?.root, st.sessionOrder);
  if (!ids.length) return;
  openTabs(ids);
  const views = getState().dock.views;
  for (const id of ids) {
    // its chat opens with the tab (chat/store.ts); a terminal — only where the tab shows one
    if (viewOf(views, id) === 'term' && !terminals.has(id)) terminals.open(id);
  }
}

/**
 * Card dragged to «В работе»: the task becomes doing (backlog → doing, also when a paused task still has a live
 * session — `openSession` alone would only show that terminal) and its terminal opens — on the board: with the panel
 * «Только вкладка» the person stays there, the number on «Сессии» grows (T-108). false = the start was refused.
 */
export async function startTask(taskId: string): Promise<boolean> {
  const task = tasksById(getState().tasks).get(taskId);
  if (!task) return false;
  if (task.status === 'backlog') {
    try {
      const r = await rest.patchTask(taskId, { action: 'start' });
      applyServer({ type: 'task', task: r.task });
    } catch (e) {
      fail(e, `${ref(taskId)}: старт отклонён`);
      return false;
    }
  }
  await openSession(taskId, false);
  return true;
}

/** Types `text` + Enter into a live session (50 ms between text and CR so the TUI reads them as separate events). */
async function typeIntoSession(sessionId: string, text: string): Promise<boolean> {
  // a session of a driven agent (T-229 Codex, T-249): its terminal takes no «/qed-…» of QED's (`AGENT_CAPS.terminal_commands`)
  // — the chat's message does, the server sends the skill
  const session = getState().sessions.find((x) => x.session_id === sessionId);
  if (!sessionCaps(session).terminal_commands) {
    try {
      await rest.chat(sessionId, { text });
    } catch (e) {
      fail(e, `команда в сессию ${agentProgram(agentOf(session))} не отправлена`);
      return false;
    }
    flashTab(sessionId);
    return true;
  }
  if (!terminals.input(sessionId, text)) {
    addToast('error', 'нет связи с сервером — команда в терминал не отправлена');
    return false;
  }
  await sleep(50);
  terminals.input(sessionId, '\r');
  flashTab(sessionId);
  return true;
}

/**
 * Closing goes through the project's queue before the session is contacted. Review goes straight to the live session
 * or becomes the first prompt in its new session.
 */
async function promptTask(taskId: string, skill: typeof SKILL_DONE | typeof SKILL_REVIEW): Promise<void> {
  const s = getState();
  const root = s.repo?.root;
  if (skill === SKILL_DONE) {
    if (!root) return;
    try {
      const r = await rest.requestClose(taskId, root);
      if (!sameRoot(root, getState().repo?.root)) return;
      const live = sessionsByTask(getState().sessions).get(taskId);
      if (live && isLive(live)) showSession(live.session_id, false);
      if (r.messages?.[0]) addToast('info', r.messages[0]);
    } catch (e) {
      fail(e, `${ref(taskId)}: просьба закрыть задачу`);
    }
    return;
  }
  const prompt = `/${skill} ${taskId}`;
  const live = sessionsByTask(s.sessions).get(taskId);
  // the person pressed a button on the board or the panel: the session gets the skill where it is, the screen stays
  if (live && isLive(live)) {
    showSession(live.session_id, false);
    await typeIntoSession(live.session_id, prompt);
    return;
  }
  const dims = terminals.dims(s.dock.active) ?? { cols: 120, rows: 30 };
  try {
    const { session, created } = await rest.spawn({ task: taskId, prompt, cols: dims.cols, rows: dims.rows, ...inProject(root) });
    const here = upsertSession(session, root);
    if (here) showSession(session.session_id, false);
    // the skill reaches the session wherever the board is now: the person asked for it
    if (!created) await typeIntoSession(session.session_id, prompt);
    else if (here) flashTab(session.session_id);
  } catch (e) {
    fail(e, `${ref(taskId)}: сессия не открылась`);
  }
}

/**
 * «Готово» asks the project to close the task with a decision record.
 */
export async function finishTask(taskId: string): Promise<void> {
  const task = tasksById(getState().tasks).get(taskId);
  if (!task) return;
  if (task.status !== 'doing') {
    addToast('info', `${ref(taskId)}: закрыть можно только задачу в работе`);
    return;
  }
  await promptTask(taskId, SKILL_DONE);
}

/**
 * «Второе мнение» (T-072): the server snapshots the task's changes and runs the connected models in the background; the
 * run comes back with its first state (202) and goes on in WS `review`. A refusal (409: nothing connected, one going
 * already, the task not in work, another project open, no changes) — a toast with the server's lines.
 * From the press on (T-114) the panel, the card and the chat show it starting (`startingReview`): the server's answer
 * takes seconds (the models' check, the snapshot). A refusal brings back what was there — unless the server's state
 * came over WS meanwhile.
 * Pressed while Claude of the task is at its work (T-203, `atWork`) — an order: the server starts it when Claude offers
 * to close the task; the board shows the order from the press on (`queuedLocal`). The server decides by the session
 * it knows (`after`), the board's guess only fills the seconds until its answer.
 */
export async function startReview(taskId: string): Promise<boolean> {
  const s = getState();
  const before = s.reviews.get(taskId) ?? null;
  const ids = usableHelpers(s.helpers).map((h) => h.id);
  const analysis = tasksById(s.tasks).get(taskId)?.kind === 'analysis';
  const session = sessionsByTask(s.sessions).get(taskId);
  const later = !!session && isLive(session) && atWork(session);
  const starting = ids.length ? (later ? queuedLocal(taskId, ids, analysis) : startingReview(taskId, ids, analysis)) : null;
  if (starting) applyServer({ type: 'review', task: taskId, review: starting });
  try {
    const run = await rest.review(taskId, s.repo?.root, true);
    // the same run already came over WS (the server sends it before the answer) and may be further on by now
    const now = getState().reviews.get(taskId);
    if (!now || now === starting || now.started !== run.started) applyServer({ type: 'review', task: taskId, review: run });
    return true;
  } catch (e) {
    if (starting && getState().reviews.get(taskId) === starting) applyServer({ type: 'review', task: taskId, review: before });
    fail(e, `${ref(taskId)} · ${REVIEW_LABEL.toLowerCase()} не запущено`);
    return false;
  }
}

/** «Остановить»: the models' processes go; what they answered before stays. */
export async function stopReview(taskId: string): Promise<boolean> {
  try {
    const run = await rest.stopReview(taskId);
    applyServer({ type: 'review', task: taskId, review: run });
    return true;
  } catch (e) {
    fail(e, `${ref(taskId)} · ${REVIEW_LABEL.toLowerCase()} не остановлено`);
    return false;
  }
}

/**
 * «Разобрать»: the answers wait and the task has no live session — Claude of the task sorts the findings (`/qed-review
 * T-NNN`) in a new session with that first message, or in its live session.
 */
export async function analyzeReview(taskId: string): Promise<void> {
  if (!tasksById(getState().tasks).has(taskId)) return;
  await promptTask(taskId, SKILL_REVIEW);
}

export async function patchTask(id: string, action: TaskAction, reason?: string, force?: boolean): Promise<boolean> {
  try {
    const r = await rest.patchTask(id, { action, reason, force });
    setDoneErrors(id, null);
    applyServer({ type: 'task', task: r.task });
    if (action === 'done' && r.messages?.length) addToast('info', r.messages[0]);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && action === 'done') {
      setDoneErrors(id, e.lines.length ? e.lines : [e.message]);
      return false;
    }
    fail(e, `${ref(id)} · ${TASK_ACTION_LABEL[action]}`);
    return false;
  }
}

/**
 * «Удалить насовсем» in the panel of a task (T-111): the server closes its sessions and erases it; the card leaves the
 * board at once, and a notice says it went. A refusal (a closed task, a folder a program holds) is a notice, the card stays.
 */
export async function deleteTask(id: string): Promise<boolean> {
  try {
    const r = await rest.deleteTask(id);
    applyServer({ type: 'task-removed', id: r.id });
    if (r.messages?.length) addToast('info', r.messages.join('\n'));
    return true;
  } catch (e) {
    addToast('error', refusalText(errorText(e), id, `${ref(id)} · удаление`));
    return false;
  }
}

/** Card menu «Закрыть без сессии»: the old PATCH done (record must already exist); 409 lines show in the panel. */
export async function closeWithoutSession(id: string): Promise<boolean> {
  selectTask(id);
  return patchTask(id, 'done');
}

/** «Принять» in the record view: marks the record human_reviewed (`qed accept D-…`). */
export async function acceptRecord(taskId: string, recordId: string): Promise<boolean> {
  try {
    const r = await rest.patchTask(taskId, { action: 'accept', record: recordId });
    applyServer({ type: 'task', task: r.task });
    addToast('info', r.messages?.[0] || 'Запись принята');
    return true;
  } catch (e) {
    fail(e, `${recordRef(recordId)}: отметка «проверено» не поставлена`);
    return false;
  }
}

/**
 * «Сделать анализом» / «Сделать реализацией» (the «…» menus): the kind chosen by hand — a later link search keeps it.
 * A live session learns the new kind with the next message the user sends (the server tells Claude then), so say so.
 */
export async function setKind(taskId: string, kind: TaskKind): Promise<boolean> {
  try {
    const r = await rest.patchTask(taskId, { action: 'kind', kind });
    applyServer({ type: 'task', task: r.task });
    const live = sessionsByTask(getState().sessions).get(taskId);
    if (isLive(live)) addToast('info', `${ref(taskId)}: теперь ${TASK_KIND_LABEL[kind]} — ${agentWho(agentOf(live))} узнает об этом с твоим следующим сообщением`);
    return true;
  } catch (e) {
    failTask(e, taskId, 'kind');
    return false;
  }
}

/**
 * «Не запускать по времени» of a deferred task (T-202, the «…» menus): its start time goes, the card stays in the queue
 * as an ordinary one.
 */
export async function undefer(taskId: string): Promise<boolean> {
  try {
    const r = await rest.patchTask(taskId, { action: 'undefer' });
    applyServer({ type: 'task', task: r.task });
    addToast('info', `${ref(taskId)}: по времени не запустится — осталась в очереди`);
    return true;
  } catch (e) {
    failTask(e, taskId, 'undefer');
    return false;
  }
}

/**
 * «Сохранить» in the edit window (ui/design/task-edit.md): the task's text is replaced — the server takes the title from its first
 * line again, drops the links the search found and searches anew in the background, so the card says «ищу связи…» at
 * once (and loses an old «связи не определены»). A live session does not learn the new text by itself: say so.
 * `base` — the text the window started from as the server reads it (`editBase`): rewritten meanwhile (another board,
 * Claude, a task of this number in a project opened since) → 409, nothing written.
 * null — saved; else the lines of the refusal for the window. A window closed while the request ran shows nothing —
 * then the outcome comes as a toast: a refusal must not vanish, and a save the owner walked away from is no surprise.
 */
export async function editTask(taskId: string, text: string, base: string): Promise<string[] | null> {
  const root = getState().repo?.root;
  const results = linkResultCount(taskId);
  // the task as named now: another project opened meanwhile has its own task under this number
  const named = ref(taskId);
  try {
    const r = await rest.patchTask(taskId, { action: 'edit', text, base });
    // another project is open now: this card is not on the board any more (its number may be another task there) —
    // only the word that the text was saved, under the name it had
    if (getState().repo?.root !== root) {
      addToast('info', `${named}: текст изменён`);
      return null;
    }
    // the search already ended (a fast failure): the board holds its newer card, the answer's would roll it back
    if (linkResultCount(taskId) === results) {
      applyServer({ type: 'task', task: r.task });
      markLinking(taskId);
    }
    const live = sessionsByTask(getState().sessions).get(taskId);
    if (isLive(live)) addToast('info', `${ref(taskId)}: текст изменён — ${agentWho(agentOf(live))} в открытой сессии об этом не знает`);
    else if (getState().editing !== taskId) addToast('info', `${ref(taskId)}: текст изменён`);
    return null;
  } catch (e) {
    const lines = e instanceof ApiError ? refusedLines(e.status, e.message, e.lines) : [errorText(e)];
    if (getState().editing !== taskId) addToast('error', refusalText(lines.join('\n'), taskId, `${named} · ${TASK_ACTION_LABEL.edit}`));
    return lines;
  }
}

/**
 * «Убрать» in «Опирается на»: the task no longer builds on the record. The board cannot add it back (only Claude in
 * the chat can), so the row does not just vanish — a toast names what was dropped.
 */
export async function unuseRecord(taskId: string, recordId: string): Promise<boolean> {
  try {
    const r = await rest.patchTask(taskId, { action: 'unuse', record: recordId });
    applyServer({ type: 'task', task: r.task });
    addToast('info', `${ref(taskId)}: больше не ${RELATION_LABEL.builds_on} ${recordRef(recordId)}`);
    return true;
  } catch (e) {
    failTask(e, taskId, 'unuse');
    return false;
  }
}

export async function killSession(sessionId: string): Promise<void> {
  try {
    await rest.kill(sessionId);
  } catch (e) {
    fail(e, 'сессия не остановлена');
  }
}

/** Close the tab and dispose its xterm; kills the pty if live, or forgets an ended session on the server so other devices drop its tab too (T-277). */
export async function closeSessionTab(sessionId: string, kill: boolean): Promise<void> {
  markTabClosing(sessionId, true);
  try {
    if (kill) {
      await killSession(sessionId);
      closeTab(sessionId);
      terminals.close(sessionId);
      drafts.forget(sessionId);
    } else {
      closeTab(sessionId);
      terminals.close(sessionId);
      drafts.forget(sessionId);
      try {
        await rest.kill(sessionId);
      } catch {
        /* already forgotten on the server or unreachable — local tab is already closed */
      }
    }
  } finally {
    markTabClosing(sessionId, false);
  }
}

/** «×» of a tab and «Закрыть» of the chat (T-053): a live session is stopped first — once the person confirms it. */
export async function closeTabAsking(sessionId: string): Promise<void> {
  const s = sessionsById(getState().sessions).get(sessionId);
  const live = isLive(s);
  const ask = s && !s.task ? 'Остановить чат?' : `Остановить сессию ${s?.task ?? ''}?`;
  const program = agentProgram(agentOf(s));
  if (live && !window.confirm(`${ask} Процесс ${program} будет остановлен.`)) return;
  await closeSessionTab(sessionId, live);
}

export type OpenRepoResult = 'ok' | 'needs-init' | 'failed';

/**
 * How long a switch waits for the new project's state over the WebSocket at most (T-208): on a slow phone network it
 * comes in seconds — a second copy asked meanwhile would only share the same network and come later still.
 */
export const SWITCH_STATE_WAIT_MS = 20_000;

/** The root the server opened, from its answer to POST /api/repos: `current` (the server), `repo.root` (the mock); null — neither. */
export function openedRoot(body: unknown): string | null {
  const b = (body && typeof body === 'object' ? body : {}) as { current?: unknown; repo?: { root?: unknown } | null };
  if (typeof b.current === 'string') return b.current;
  return typeof b.repo?.root === 'string' ? b.repo.root : null;
}

/**
 * The board shows the project the server just opened (`root`; `from` — the one shown when the switch began). The server
 * sends its state to every board over the WebSocket before it answers the switch (setRepo → broadcastState): it is here
 * already or on its way. A second copy — over HTTP, uncompressed, ~1.5–2 MB to a phone (T-208: the menu waited for it,
 * then the board drew everything once more) — is asked only when the WebSocket is down, drops meanwhile or brings
 * nothing in SWITCH_STATE_WAIT_MS.
 */
async function showOpened(root: string | null, from: string | null): Promise<void> {
  if (root && (await waitForRepo(root, SWITCH_STATE_WAIT_MS, from)) !== 'late') return;
  applyState(await rest.state());
}

/** Opens a folder as the current repo. 'needs-init' = the folder has no `.qed/` yet (retry with init = true to create it). */
export async function openRepo(path: string, init = false): Promise<OpenRepoResult> {
  const from = getState().repo?.root ?? null;
  const at = performance.now();
  try {
    await showOpened(openedRoot(await rest.openRepo(path, init)), from);
    note('switch', performance.now() - at, at);
    return 'ok';
  } catch (e) {
    // proposed contract: ErrorResponse.code === 'no-qed'; until then the server's 400 text («в X нет .qed/ …») is the signal
    const code = e instanceof ApiError ? (e.body as { code?: string } | null)?.code : undefined;
    if (!init && e instanceof ApiError && e.status === 400 && (code === 'no-qed' || /\.qed/.test(`${e.message} ${e.lines.join(' ')}`))) return 'needs-init';
    fail(e, 'папка не открыта');
    return 'failed';
  }
}

/**
 * Pins, unpins, reorders (the whole new list) or renames a project of the menu (T-076): the menu changes at once, the
 * server keeps it for every board and sends the state with the new name. A refusal puts the server's prefs back.
 */
export async function updateProjects(update: ProjectsUpdate): Promise<boolean> {
  setState((s) => ({ projects: applyPrefs(s.projects, update), projectsHold: s.projectsHold + 1 }));
  try {
    const prefs = await rest.patchProjects(update);
    setState((s) => ({ projectsHold: s.projectsHold - 1, ...(s.projectsHold === 1 ? { projects: prefs } : {}) }));
    return true;
  } catch (e) {
    fail(e, update.name ? 'имя проекта не сохранено' : 'порядок проектов не сохранён');
    setState((s) => ({ projectsHold: s.projectsHold - 1 }));
    try {
      applyState(await rest.state());
    } catch {
      /* the next state from the server brings them */
    }
    return false;
  }
}

/**
 * Reorders sessions inside one group (`null` — «Без проекта», or a project root; T-324): the UI updates at once,
 * the server persists `~/.qed/session-order.json` and broadcasts a delta to every board. A refusal restores server state.
 */
export async function updateSessionOrder(group: string | null, ids: string[]): Promise<boolean> {
  const update: SessionOrderUpdate = { group, ids };
  setState((s) => {
    const sessionOrder = applyOrderUpdate(s.sessionOrder, update);
    const tabs = share(s.dock.tabs, orderTabs(s.dock.tabs, sessionsById(s.sessions), s.repo?.root, sessionOrder));
    return {
      sessionOrder,
      sessionOrderHold: s.sessionOrderHold + 1,
      ...(tabs !== s.dock.tabs ? { dock: { ...s.dock, tabs } } : {}),
    };
  });
  try {
    const order = await rest.patchSessionOrder(update);
    setState((s) => {
      const hold = Math.max(0, s.sessionOrderHold - 1);
      if (hold > 0) return { sessionOrderHold: hold };
      const sessionOrder = share(s.sessionOrder, sessionOrderOf(order));
      const tabs = share(s.dock.tabs, orderTabs(s.dock.tabs, sessionsById(s.sessions), s.repo?.root, sessionOrder));
      return {
        sessionOrderHold: 0,
        sessionOrder,
        ...(tabs !== s.dock.tabs ? { dock: { ...s.dock, tabs } } : {}),
      };
    });
    return true;
  } catch (e) {
    fail(e, 'порядок сессий не сохранён');
    setState((s) => ({ sessionOrderHold: Math.max(0, s.sessionOrderHold - 1) }));
    try {
      applyState(await rest.state());
    } catch {
      /* the next state from the server brings it */
    }
    return false;
  }
}

/** «Открыть папку…»: OS folder dialog on the server; cancel is silent, `error` is a toast. */
export async function pickRepo(): Promise<boolean> {
  const from = getState().repo?.root ?? null;
  try {
    const r = await rest.pickRepo();
    if (r.error) {
      addToast('error', r.error);
      return false;
    }
    if (!r.path) return false;
    await showOpened(r.path, from);
    if (r.inited) addToast('info', `папка «${r.path.split(/[\\/]/).filter(Boolean).pop() ?? r.path}» подключена к QED`);
    return true;
  } catch (e) {
    fail(e, 'папка не открыта');
    return false;
  }
}

export async function refreshState(): Promise<void> {
  try {
    applyState(await rest.state());
  } catch (e) {
    fail(e);
  }
}
