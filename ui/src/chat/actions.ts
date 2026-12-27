/**
 * What the chat does (T-053): send a message or a slash command, stop Claude (Esc), answer a question or the plan the
 * hook holds, hand it to the terminal, load older items, open an agent's conversation. Refusals of the server come as
 * notices with its words, as other actions of the board (ui/src/actions.ts); a message that did not go stays in the
 * chat with the reason (send it again / drop it).
 */
import { CHAT_ATTACHMENTS_BYTES_MAX, CHAT_ATTACHMENTS_MAX, CHAT_IMAGES_BYTES_MAX, CHAT_IMAGES_MAX, CHAT_PASTES_BYTES_MAX, CHAT_PASTES_MAX, CHAT_PASTE_BYTES_MAX, CHAT_SEND_MAX, agentOf, chatFileUrl, chatImageUrl, isIdleAsleep, type AnswerStyle, type ChatAnswerRequest, type ChatPasteInput, type ChatQuestionReply, type ChatRewindResponse, type ChatSendRequest, type ChatUploadFile, type SessionAgyRequest, type SessionCodexRequest, type SessionInfo } from '@shared/api';
import { utf8Bytes } from './pastes';
import { CHAT_REF, taskRef } from '@shared/labels';
import { formatCodexQuestionReply, formatQuickRepliesDisplay } from '@shared/quick-reply';
import { closeTabAsking, exclusive, openSession, resumeBusy, resumeChat, wakeSession } from '../actions';
import { agentProgram, agentWho } from '../lib/agent';
import { ApiError, rest } from '../api';
import { loadAgyModels } from '../settings';
import { addToast, clearAttention, getState, isLive, sessionById, setTabView, tasksById, upsertSession, type UiState } from '../store';
import { LOCAL_ECHO_MS, chatHub, type PendingMessage } from './store';
import type { ChatActions, ChatDbAsk, ChatSaveOutcome } from './types';

/** «T-053 «Показывать сессию…»» / «проект · T-004 «…»» / «субагент «…»» / «чат без задачи»: whose chat a notice is about. */
export function sessionLabelFromState(s: Pick<UiState, 'sessions' | 'childSessions' | 'away' | 'tasks'>, sessionId: string, fallback?: string): string {
  const info = sessionById(s, sessionId);
  if (info) {
    if (info.parent_session) return info.subagent_desc ? `субагент «${info.subagent_desc}»` : 'субагент';
    const task = info.task;
    return task ? taskRef(task, tasksById(s.tasks).get(task)?.title, 30) : CHAT_REF;
  }
  const away = s.away.find((a) => a.session_id === sessionId);
  if (away) {
    const base = away.task ? taskRef(away.task, away.title || undefined, 30) : CHAT_REF;
    return away.repo_name ? `${away.repo_name} · ${base}` : base;
  }
  return fallback ?? CHAT_REF;
}

export function sessionLabel(sessionId: string, fallback?: string): string {
  return sessionLabelFromState(getState(), sessionId, fallback);
}

function who(sessionId: string, fallback?: string): string {
  return sessionLabel(sessionId, fallback);
}

/** The server's words (its lines one per line); no answer at all — no connection. */
function reason(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 0) return 'нет связи с сервером';
    return e.lines.length ? e.lines.join('\n') : e.message;
  }
  return String((e as Error)?.message ?? e);
}

/** Why the session takes no message now (the server's words for the same refusal, src/server/chat/input.ts); null — it takes one. */
export function sendRefusal(session: SessionInfo | undefined): string | null {
  if (!session) return 'сессии больше нет';
  if (!isLive(session) && !(isIdleAsleep(session) && !session.parent_session)) return 'сессия закончилась — сообщения она не принимает';
  if (session.state === 'needs_input') {
    return session.permission
      ? `${agentWho(agentOf(session))} просит разрешения — сначала ответь на запрос`
      : `${agentProgram(agentOf(session))} показывает окно в терминале — ответь там (кнопка «Терминал»)`;
  }
  return null;
}

/** Looks up a session across the open project, live child subagents and live sessions of other projects (`away`, T-343). */
const sessionOf = (id: string): SessionInfo | undefined => {
  const s = getState();
  return sessionById(s, id) ?? s.away.find((a) => a.session_id === id);
};

export function sessionSendRefusal(sessionId: string): string | null {
  return sendRefusal(sessionOf(sessionId));
}

/** The server took the message: its echo replaces it; none within LOCAL_ECHO_MS — it goes (`expireLocal`). */
function awaitEcho(sessionId: string, localId: string): void {
  setTimeout(() => {
    if (chatHub.expireLocal(sessionId, localId)) awaitEcho(sessionId, localId);
  }, LOCAL_ECHO_MS);
}

/** The body of a message: its pictures, uploaded files and pasted TXT attachments only when present. */
function sendBody(
  text: string,
  pictures: readonly string[] | undefined,
  files: readonly ChatUploadFile[] | undefined,
  pastes?: readonly ChatPasteInput[],
): ChatSendRequest {
  return {
    text,
    ...(pictures?.length ? { images: [...pictures] } : {}),
    ...(files?.length ? { files: files.map((f) => ({ name: f.name, ...(f.mime ? { mime: f.mime } : {}), data: f.data })) } : {}),
    ...(pastes?.length ? { pastes: pastes.map((p) => ({ token: p.token, name: p.name, text: p.text })) } : {}),
  };
}

/** Why the pasted TXT attachments do not go (the server's limits, src/server/chat/pastes.ts); null — they do. */
export function pastesRefusal(pastes: readonly ChatPasteInput[]): string | null {
  if (!pastes.length) return null;
  if (pastes.length > CHAT_PASTES_MAX) return `текстовых вставок больше ${CHAT_PASTES_MAX} — уменьши их число`;
  let total = 0;
  for (let i = 0; i < pastes.length; i++) {
    const bytes = utf8Bytes(pastes[i]!.text);
    if (bytes > CHAT_PASTE_BYTES_MAX) return `вставка ${i + 1} больше ${CHAT_PASTE_BYTES_MAX / (1024 * 1024)} МБ — сократи её`;
    total += bytes;
    if (total > CHAT_PASTES_BYTES_MAX) return `текстовые вставки вместе больше ${CHAT_PASTES_BYTES_MAX / (1024 * 1024)} МБ — отправь их частями`;
  }
  return null;
}

/** The bytes a base64 string carries. */
export function base64Bytes(s: string): number {
  return Math.floor((s.length * 3) / 4) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
}

/** Why the pictures do not go (the server's limits, src/server/chat/images.ts); null — they do. */
export function picturesRefusal(count: number, bytes: number): string | null {
  if (count > CHAT_IMAGES_MAX) return `картинок больше ${CHAT_IMAGES_MAX} — отправь их частями`;
  if (bytes > CHAT_IMAGES_BYTES_MAX) return `картинки вместе больше ${CHAT_IMAGES_BYTES_MAX / (1024 * 1024)} МБ — отправь их частями`;
  return null;
}

/** Why mixed chat attachments (images + files, T-405) do not go; null — they do. */
export function attachmentsRefusal(imagesCount: number, imagesBytes: number, filesCount: number, filesBytes: number): string | null {
  if (filesCount === 0) return picturesRefusal(imagesCount, imagesBytes);
  if (imagesCount + filesCount > CHAT_ATTACHMENTS_MAX) return `вложений больше ${CHAT_ATTACHMENTS_MAX} — отправь их частями`;
  const picProblem = picturesRefusal(imagesCount, imagesBytes);
  if (picProblem) return picProblem;
  if (imagesBytes + filesBytes > CHAT_ATTACHMENTS_BYTES_MAX) {
    return `вложения вместе больше ${CHAT_ATTACHMENTS_BYTES_MAX / (1024 * 1024)} МБ — отправь их частями`;
  }
  return null;
}

/** Machine-readable code returned in ErrorResponse (`code`), if any. */
function errorCode(e: unknown): string | undefined {
  if (!(e instanceof ApiError) || !e.body || typeof e.body !== 'object') return undefined;
  const code = (e.body as { code?: unknown }).code;
  return typeof code === 'string' && code ? code : undefined;
}

async function post(sessionId: string, local: PendingMessage): Promise<void> {
  try {
    await rest.chat(sessionId, sendBody(local.sendText ?? local.text, local.pictures, local.uploadFiles, local.pastes));
    awaitEcho(sessionId, local.id);
  } catch (e) {
    const code = errorCode(e);
    if (code === 'agy-model-unavailable') void loadAgyModels();
    // the chat closed meanwhile (its tab): only a notice is left to tell it
    if (!chatHub.failLocal(sessionId, local.id, reason(e), code)) addToast('error', `${who(sessionId)}: сообщение не отправлено: ${reason(e)}`);
  }
}

export interface SendMessageOptions {
  /** Wait for server acceptance; on failure remove the optimistic bubble, show a toast and return false (T-343). */
  awaitDelivery?: boolean;
  /** Fallback session name for toasts if the session already left the store. */
  fallbackLabel?: string;
  /** Non-image files attached to the message (T-405). */
  files?: readonly ChatUploadFile[];
  /** Long pasted texts referenced by `[Файл N]` placeholders (T-406). */
  pastes?: readonly ChatPasteInput[];
}

/**
 * A message or a slash command, as typed (spaces at the ends dropped), with its pictures (base64), non-image files
 * and/or pasted TXT attachments. true — taken: it shows at once as the board's own message, and whether it went shows
 * on it; false — not taken (empty, too long, the session takes no input), a notice says why and everything stays.
 */
export async function sendMessage(
  sessionId: string,
  typed: string,
  pictures: readonly string[] = [],
  opts: SendMessageOptions = {},
  pastesArg?: readonly ChatPasteInput[],
): Promise<boolean> {
  const label = () => who(sessionId, opts.fallbackLabel);
  const files = opts.files ?? [];
  const pastes = pastesArg ?? opts.pastes ?? [];
  const text = typed.trim();
  if (!text && !pictures.length && !files.length && !pastes.length) return false;
  if (text.length > CHAT_SEND_MAX) {
    addToast('error', `${label()}: сообщение длиннее ${CHAT_SEND_MAX.toLocaleString('ru-RU')} знаков — сократи его`);
    return false;
  }
  const tooMany = attachmentsRefusal(
    pictures.length,
    pictures.reduce((n, p) => n + base64Bytes(p), 0),
    files.length,
    files.reduce((n, f) => n + base64Bytes(f.data), 0),
  );
  if (tooMany) {
    addToast('error', `${label()}: ${tooMany}`);
    return false;
  }
  const pasteErr = pastesRefusal(pastes);
  if (pasteErr) {
    addToast('error', `${label()}: ${pasteErr}`);
    return false;
  }
  const no = sendRefusal(sessionOf(sessionId));
  if (no) {
    addToast('info', `${label()}: ${no}`);
    return false;
  }
  clearAttention(sessionId);
  // Enter and a press of «send» together: one message
  if (chatHub.justSent(sessionId, text, pictures.length, files.length, pastes.length)) return true;
  const localOpts = {
    ...(files.length ? { files } : {}),
    ...(pastes.length ? { pastes } : {}),
  };
  const local = chatHub.addLocal(sessionId, text, pictures, files.length || pastes.length ? localOpts : undefined);
  if (local && !opts.awaitDelivery) {
    void post(sessionId, local);
    return true;
  }
  try {
    await rest.chat(sessionId, sendBody(text, pictures, files, pastes));
    if (local) awaitEcho(sessionId, local.id);
    return true;
  } catch (e) {
    if (errorCode(e) === 'agy-model-unavailable') void loadAgyModels();
    if (local) chatHub.dropLocal(sessionId, local.id);
    addToast('error', `${label()}: сообщение не отправлено: ${reason(e)}`);
    return false;
  }
}

/**
 * Sends a structured Codex quick-answer reply (`request_user_input_async`, T-353) over the regular chat send route.
 * Shows only the clean readable answer in the local bubble while sending the native `<send_user_message_question_reply>`
 * text to Codex (including mid-turn `turn/steer`); retry reuses the exact native payload.
 */
export async function sendQuestionReply(sessionId: string, reply: ChatQuestionReply): Promise<boolean> {
  const answer = reply.answer.trim();
  if (!answer || !reply.itemId || !Number.isInteger(reply.index) || reply.index < 0) return false;
  const clean: ChatQuestionReply = { ...reply, answer };
  const wireText = formatCodexQuestionReply([clean]);
  const displayText = formatQuickRepliesDisplay([clean]);
  const label = () => who(sessionId);
  if (wireText.length > CHAT_SEND_MAX) {
    addToast('error', `${label()}: сообщение длиннее ${CHAT_SEND_MAX.toLocaleString('ru-RU')} знаков — сократи его`);
    return false;
  }
  const no = sendRefusal(sessionOf(sessionId));
  if (no) {
    addToast('info', `${label()}: ${no}`);
    return false;
  }
  clearAttention(sessionId);
  if (chatHub.hasPendingQuestionReply(sessionId, clean.itemId, clean.index) || chatHub.justSent(sessionId, wireText, 0)) return true;
  chatHub.dropFailedQuestionReply(sessionId, clean.itemId, clean.index);
  const local = chatHub.addLocal(sessionId, displayText, [], { sendText: wireText, questionReply: clean });
  if (local) {
    void post(sessionId, local);
    return true;
  }
  try {
    await rest.chat(sessionId, sendBody(wireText, undefined, undefined));
    return true;
  } catch (e) {
    addToast('error', `${label()}: ответ не отправлен: ${reason(e)}`);
    return false;
  }
}

/** A message that did not go, again: at the end of the chat, as just sent. */
export function retryMessage(sessionId: string, localId: string): void {
  const no = sendRefusal(sessionOf(sessionId));
  if (no) {
    chatHub.failLocal(sessionId, localId, no);
    return;
  }
  const local = chatHub.retryLocal(sessionId, localId);
  if (local) void post(sessionId, local);
}

/**
 * Esc: Claude stops what it does — an Esc per press, as in Claude Code: the next press stops the turn Claude Code
 * started from its queue (T-099). While this board's Esc is on its way (`ChatModel.stopping`) a press sends nothing:
 * the server decides whether that one goes (one right after another goes only once Claude Code took a message from its
 * queue — else it would clear its input or open the rewind of the conversation).
 */
export async function stopClaude(sessionId: string): Promise<boolean> {
  if (!chatHub.noteStop(sessionId)) return true;
  try {
    await rest.chat(sessionId, { key: 'esc' });
    clearAttention(sessionId);
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: ${agentWho(agentOf(sessionOf(sessionId)))} не остановлен: ${reason(e)}`);
    return false;
  } finally {
    chatHub.endStop(sessionId);
  }
}

/** answers in flight and given by this board, by session and ask: a second press neither sends again nor gets a 409 */
const inFlight = new Map<string, Promise<boolean>>();
const answered = new Set<string>();
const ANSWERED_KEEP = 200;

/**
 * Answers what the hook holds — the first answer counts, from any board (409 — answered already or gone, a notice with
 * the server's words). A press while the answer is on its way waits for it; an ask this board answered stays answered.
 */
export function answerAsk(sessionId: string, body: ChatAnswerRequest, failed: string, fallbackLabel?: string): Promise<boolean> {
  const nativeForm = body.terminal && body.ask.startsWith('agy-ask:');
  const key = `${sessionId}\u0000${body.ask}${nativeForm ? '\u0000terminal' : ''}`;
  if (answered.has(key)) return Promise.resolve(true);
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async () => {
    try {
      await rest.answer(sessionId, body);
      if (nativeForm) return true;
      answered.add(key);
      if (answered.size > ANSWERED_KEEP) answered.delete(answered.values().next().value as string);
      clearAttention(sessionId);
      return true;
    } catch (e) {
      addToast('error', `${who(sessionId, fallbackLabel)}: ${failed}: ${reason(e)}`);
      return false;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

/** The question or the plan goes to Claude Code's own window: the tab shows the terminal, the person answers there. */
export async function answerInTerminal(sessionId: string, ask: string): Promise<boolean> {
  const ok = await answerAsk(sessionId, { ask, terminal: true }, 'вопрос не передан в терминал');
  if (ok) setTabView(sessionId, 'term');
  return ok;
}

/**
 * The session is over: its task goes on with its last conversation (T-075: the server picks it), a chat without a task
 * goes on where it stopped (T-060) — both `claude --resume`, as «продолжить» over the terminal; one at a time, as from
 * the dock.
 */
export function restartSession(sessionId: string): void {
  const s = sessionOf(sessionId);
  if (isIdleAsleep(s)) {
    void exclusive(resumeBusy(sessionId), () => wakeSession(sessionId));
    return;
  }
  const task = s?.task;
  if (task) void exclusive(task, () => openSession(task));
  else void exclusive(resumeBusy(sessionId), () => resumeChat(sessionId));
}

/** Formats a rewind error toast without adding a false «разговор не откатился» prefix when the cut itself succeeded (ВР1). */
export function rewindErrorToast(label: string, e: unknown): { kind: 'warn' | 'error'; text: string } {
  const msg = reason(e);
  if (/^(?:разговор откачен|разговор урезан)/i.test(msg)) {
    return { kind: 'warn', text: `${label}: ${msg}` };
  }
  return { kind: 'error', text: `${label}: разговор не откатился: ${msg}` };
}

/** Builds the toast notifications for a completed rewind response (including non-fatal feed-sync warnings, ВР1). */
export function rewindSuccessToasts(label: string, r: ChatRewindResponse): Array<{ kind: 'info' | 'warn'; text: string }> {
  const out: Array<{ kind: 'info' | 'warn'; text: string }> = [];
  if (r.files) {
    const where = r.text ? 'до сообщения' : 'в тот момент';
    out.push({ kind: 'info', text: `${label}: файлы стали такими, какими были ${where}` });
  }
  if (r.warning) {
    out.push({ kind: 'warn', text: `${label}: ${r.warning}` });
  }
  return out;
}

/**
 * The rewind of the conversation to item `to` (T-078, T-212): to before the person's message, or to an item of Claude's;
 * the server starts Claude Code again on the cut conversation (a few seconds). null — not done, a notice with the
 * server's words.
 */
async function rewindChat(sessionId: string, to: string, files: boolean): Promise<ChatRewindResponse | null> {
  try {
    const r = await rest.rewind(sessionId, { to, files });
    for (const t of rewindSuccessToasts(who(sessionId), r)) addToast(t.kind, t.text);
    return r;
  } catch (e) {
    const t = rewindErrorToast(who(sessionId), e);
    addToast(t.kind, t.text);
    return null;
  }
}

/**
 * The model menu chose a profile, or left one for a plain `model` (T-081): the server closes Claude Code and starts it
 * again on the same conversation with the profile's flags (a few seconds); terminals of the session start over from the
 * new screen (the server sends it). false — not changed, a notice with the reason.
 */
async function switchProfile(sessionId: string, profile: string | null, model?: string): Promise<boolean> {
  // the session is this project's: the board gone to another meanwhile keeps it out of that one's tabs (T-167)
  const root = getState().repo?.root;
  try {
    const { session } = await rest.sessionProfile(sessionId, { profile, ...(model ? { model } : {}) });
    upsertSession(session, root);
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: профиль не сменён: ${reason(e)}`);
    return false;
  }
}

/**
 * The style of answers chosen by the buttons over the chat (T-223): the server closes Claude Code and starts it again on
 * the same conversation in that style (a few seconds), as a change of profile. false — not changed, a notice with the reason.
 */
export async function switchStyle(sessionId: string, style: AnswerStyle): Promise<boolean> {
  const root = getState().repo?.root;
  try {
    const { session } = await rest.sessionStyle(sessionId, { style });
    upsertSession(session, root);
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: стиль ответов не сменён: ${reason(e)}`);
    return false;
  }
}

/**
 * A session on Codex goes on with another model or level (T-229, the model menu of its chat): its next turns take them —
 * Codex changes them between turns, nothing restarts. false — not changed, a notice with the server's words.
 */
async function switchCodex(sessionId: string, change: SessionCodexRequest): Promise<boolean> {
  const root = getState().repo?.root;
  try {
    const { session } = await rest.setSessionCodex(sessionId, change);
    upsertSession(session, root);
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: ${'effort' in change ? 'глубина размышлений' : 'модель'} не сменена: ${reason(e)}`);
    return false;
  }
}

/**
 * A session on Antigravity goes on with another model or level (T-251): its next turn takes them, nothing restarts.
 * false — not changed, a notice with the server's words.
 */
async function switchAgy(sessionId: string, change: SessionAgyRequest): Promise<boolean> {
  const root = getState().repo?.root;
  try {
    const { session } = await rest.setSessionAgy(sessionId, change);
    upsertSession(session, root);
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: ${'model' in change ? 'модель' : 'глубина размышлений'} не сменена: ${reason(e)}`);
    return false;
  }
}

/** A table or a document Claude named opens in its program on the PC (T-206); false — not, a notice with the server's words. */
async function openFile(sessionId: string, file: string, item?: string): Promise<boolean> {
  try {
    await rest.openFile(sessionId, { path: file, ...(item ? { item } : {}) });
    return true;
  } catch (e) {
    addToast('error', `${who(sessionId)}: файл не открылся: ${reason(e)}`);
    return false;
  }
}

/** Short-lived single-file ticket for an external tab or large download on a paired device (T-299); null — unavailable or older server. */
async function requestFileTicket(sessionId: string, file: string, item?: string): Promise<string | null> {
  try {
    return (await rest.fileTicket(sessionId, { path: file, ...(item ? { item } : {}) })).ticket;
  } catch {
    return null;
  }
}

/**
 * Saves a file of the chat the viewer edited (T-309, `PUT …/file`): the new bytes whole with the `ETag` they were read
 * with; the refusal comes back with the server's words (the viewer shows it beside «Сохранить», not as a notice).
 */
async function saveFile(sessionId: string, file: string, body: Blob | Uint8Array | string, etag: string, item?: string): Promise<ChatSaveOutcome> {
  let res: Response;
  try {
    res = await fetch(chatFileUrl(sessionId, file, false, undefined, item), { method: 'PUT', headers: { 'if-match': etag, 'content-type': 'application/octet-stream' }, body: body as BodyInit });
  } catch (e) {
    return { ok: false, error: `сервер недоступен (${(e as Error).message})` };
  }
  let data: { etag?: unknown; size?: unknown; error?: unknown; code?: unknown } = {};
  try {
    data = (await res.json()) as typeof data;
  } catch {
    /* no JSON */
  }
  if (!res.ok || typeof data.etag !== 'string') {
    const code = data.code === 'changed' || data.code === 'busy' || data.code === 'gone' ? data.code : undefined;
    return { ok: false, error: typeof data.error === 'string' ? data.error : `ответ ${res.status}`, ...(code ? { code } : {}) };
  }
  return { ok: true, etag: data.etag, size: typeof data.size === 'number' ? data.size : 0 };
}

/** A SQLite base of the chat (T-309): a page of a table or a query's rows; an Error with the server's words. */
async function fileDb(sessionId: string, file: string, ask: ChatDbAsk, item?: string) {
  try {
    if ('sql' in ask) return await rest.fileDbQuery(sessionId, { path: file, sql: ask.sql, ...(item ? { item } : {}) });
    return await rest.fileDb(sessionId, file, ask.table, ask.offset, ask.limit, item);
  } catch (e) {
    throw new Error(reason(e));
  }
}

const cache = new Map<string, ChatActions>();

/** The actions of one session's chat (the same object for the same session: the view may keep it in its effects). */
export function chatActions(sessionId: string): ChatActions {
  let a = cache.get(sessionId);
  if (a) return a;
  a = {
    send: (text, pictures, files, pastes) =>
      sendMessage(
        sessionId,
        text,
        pictures,
        { ...(files?.length ? { files } : {}), ...(pastes?.length ? { pastes } : {}) },
      ),
    replyQuestion: (reply) => sendQuestionReply(sessionId, reply),
    stop: () => void stopClaude(sessionId),
    takeReturned: (id) => chatHub.takeReturned(sessionId, id),
    commands: () => rest.commands(sessionId),
    rewind: (to, files) => rewindChat(sessionId, to, files),
    profile: (profile, model) => switchProfile(sessionId, profile, model),
    style: (style) => switchStyle(sessionId, style),
    codex: (change) => switchCodex(sessionId, change),
    agy: (change) => switchAgy(sessionId, change),
    answer: (ask, answers) => answerAsk(sessionId, { ask, answers }, 'ответ не отправлен'),
    approvePlan: (ask) => answerAsk(sessionId, { ask, approve: true }, 'план не утверждён'),
    rejectPlan: (ask, feedback) => answerAsk(sessionId, { ask, approve: false, feedback }, 'план не возвращён'),
    answerInTerminal: (ask) => answerInTerminal(sessionId, ask),
    permit: (ask, allow) => answerAsk(sessionId, { ask, approve: allow }, allow ? 'разрешение не отправлено' : 'запрет не отправлен'),
    loadOlder: () => chatHub.loadOlder(sessionId),
    openAgent: (id) => chatHub.openAgent(sessionId, id),
    closeAgent: (id) => chatHub.closeAgent(sessionId, id),
    retry: (localId) => retryMessage(sessionId, localId),
    discard: (localId) => chatHub.dropLocal(sessionId, localId),
    openTerminal: () => setTabView(sessionId, 'term'),
    fileUrl: (file, download, ticket, item) => chatFileUrl(sessionId, file, download, ticket, item),
    userImageUrl: (item, index) => chatImageUrl(sessionId, item, index),
    fileTicket: (file, item) => requestFileTicket(sessionId, file, item),
    openFile: (file, item) => openFile(sessionId, file, item),
    saveFile: (file, body, etag, item) => saveFile(sessionId, file, body, etag, item),
    fileDb: (file, ask, item) => fileDb(sessionId, file, ask, item),
    restart: () => restartSession(sessionId),
    // as «×» of the tab: a live session is stopped after the person's confirmation
    closeTab: () => void closeTabAsking(sessionId),
  };
  cache.set(sessionId, a);
  return a;
}
