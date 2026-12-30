/**
 * Composer off-screen state and background voice delivery (T-343, ui/design/voice.md §«Распознавание в фоне»):
 * keeps unsent picture drafts (`shotDrafts`) and last-sent file references (`lastSent`) outside React so that when
 * the user presses ↑ («Остановить и отправить») and switches to another chat, terminal, folded dock or another project
 * before transcription finishes, the message (draft + dictated words + attached pictures) still goes to the original
 * session. On any failure or unsafe state (ended/crashed session, `needs_input`, multi-step question, changed `ask`,
 * picture read failure), text and pictures are restored to the session's draft without losing edits typed meanwhile.
 */
import type { ChatItem, ChatPasteInput, ChatUploadFile, DraftPaste } from '@shared/api';
import { blockBoardReload } from '../boardreload';
import { addToast, getState, isLive, subscribe } from '../store';
import { joinWords } from '../voice/audio';
import type { VoiceThen } from '../voice/jobs';
import { answerAsk, sendMessage, sessionLabel, sessionSendRefusal } from './actions';
import { mergePutBackWithPastes } from './pastes';
import { profileDrafts } from './profileDraft';
import { stashes } from './stash';
import { chatHub, drafts } from './store';

/** Attachment of a chat draft (structurally matches `Shot` in components/Shots.tsx and `StashedShot` in stash.ts). */
export interface ComposerShot {
  id: string;
  file: File;
  url: string;
  kind?: 'image' | 'file';
}

export interface LastSentEntry {
  text: string;
  files: File[];
  shots?: Array<{ file: File; kind: 'image' | 'file' }>;
  pastes?: DraftPaste[];
}

/** Waiting question or plan snapshot captured when ↑ / «Повторить» was pressed or read from the session's chat. */
export type VoiceAskContext =
  | { kind: 'plan'; ask: string }
  | { kind: 'question'; ask: string; questions: readonly string[] };

export type VoiceAskDecision =
  | { mode: 'message' }
  | { mode: 'plan'; ask: string }
  | { mode: 'question'; ask: string; question: string }
  | { mode: 'draft'; reason: string };

export interface VoiceSendDeps<S extends ComposerShot = ComposerShot> {
  getDraft(sid: string): string;
  setDraft(sid: string, text: string, pastes?: readonly DraftPaste[]): void;
  getPastes?(sid: string): readonly DraftPaste[];
  markUserEdited(sid: string): void;
  markStarted(sid: string): void;
  getShots(sid: string): readonly S[];
  setShots(sid: string, shots: S[]): void;
  toBase64(file: Blob): Promise<string>;
  revokeUrl(url: string): void;
  setLastSent(sid: string, entry: LastSentEntry): void;
  popStash(sid: string): { text: string; shots: readonly S[]; pastes?: readonly DraftPaste[] } | undefined;
  /** Latest known chat for `sid` (open or parked); undefined if never loaded or evicted from parked. */
  peekChat(sid: string): { items: readonly ChatItem[] } | undefined;
  /** Why `sid` cannot take input now; null — ready. */
  refusal(sid: string): string | null;
  /** Human-readable name of `sid` for notices. */
  who(sid: string): string;
  toast(level: 'info' | 'warn' | 'error', message: string): void;
  sendMessage(sid: string, text: string, pictures: readonly string[], files?: readonly ChatUploadFile[], pastes?: readonly ChatPasteInput[]): Promise<boolean>;
  rejectPlan(sid: string, ask: string, feedback: string): Promise<boolean>;
  answerQuestion(sid: string, ask: string, answers: Record<string, string>): Promise<boolean>;
}

const EMPTY_SHOTS: ComposerShot[] = [];

/** Pictures pasted and not sent (T-064), by session, until the session is closed or removed. */
const shotDrafts = new Map<string, ComposerShot[]>();
/**
 * The last message the field sent, by session: the text as typed and its pictures' files — a message Claude Code puts
 * back (T-079) comes into the field whole, pictures too (the journal knows only their number).
 */
const lastSent = new Map<string, LastSentEntry>();
/** Listeners of currently mounted composers so background mutations sync live (and across `<Activity>` re-shows). */
const draftListeners = new Map<string, Set<() => void>>();
/** Active background voice deliveries (keeps automatic board reloads from interrupting an in-flight send). */
let inFlightVoiceSends = 0;
/** Question/plan snapshot captured at the exact moment ↑ was pressed, surviving tab switches and retries (T-359). */
const voiceSendAsks = new Map<string, VoiceAskContext | null>();

export function setVoiceSendAsk(sessionId: string, ask: VoiceAskContext | null): void {
  voiceSendAsks.set(sessionId, ask);
}

export function getVoiceSendAsk(sessionId: string): VoiceAskContext | null | undefined {
  return voiceSendAsks.get(sessionId);
}

export function clearVoiceSendAsk(sessionId: string): void {
  voiceSendAsks.delete(sessionId);
}

function safeRevokeUrl(url: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
}

export function getShotDrafts(sessionId: string): ComposerShot[] {
  return shotDrafts.get(sessionId) ?? EMPTY_SHOTS;
}

export function setShotDrafts(sessionId: string, next: ComposerShot[], notify = false): void {
  if (next.length) shotDrafts.set(sessionId, next);
  else shotDrafts.delete(sessionId);
  if (notify) notifyComposerDraft(sessionId);
}

export function getLastSent(sessionId: string): LastSentEntry | undefined {
  return lastSent.get(sessionId);
}

export function setLastSent(sessionId: string, entry: LastSentEntry): void {
  lastSent.set(sessionId, entry);
}

export function deleteLastSent(sessionId: string): void {
  lastSent.delete(sessionId);
}

export function subscribeComposerDraft(sessionId: string, fn: () => void): () => void {
  let set = draftListeners.get(sessionId);
  if (!set) draftListeners.set(sessionId, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (!set.size && draftListeners.get(sessionId) === set) draftListeners.delete(sessionId);
  };
}

export function notifyComposerDraft(sessionId: string): void {
  for (const fn of [...(draftListeners.get(sessionId) ?? [])]) fn();
}

/** Releases unsent screenshot object URLs, stashed drafts and last-sent file references for a closed/removed session. */
export function clearComposerSession(sessionId: string): void {
  const shots = shotDrafts.get(sessionId);
  if (shots) {
    for (const s of shots) safeRevokeUrl(s.url);
    shotDrafts.delete(sessionId);
  }
  lastSent.delete(sessionId);
  voiceSendAsks.delete(sessionId);
  stashes.forget(sessionId);
  profileDrafts.forget(sessionId);
  notifyComposerDraft(sessionId);
}

blockBoardReload(() => {
  if (inFlightVoiceSends > 0) return true;
  const s = getState();
  const live = new Set<string>();
  for (const sess of s.sessions) live.add(sess.session_id);
  for (const sess of s.away) live.add(sess.session_id);
  for (const id of s.childSessions.keys()) live.add(id);
  return [...shotDrafts.keys()].some((id) => live.has(id)) || stashes.hasShots(live) || drafts.hasLargePastes(live);
});

drafts.onForget(clearComposerSession);
subscribe(() => {
  const stashIds = stashes.sessions();
  if (!shotDrafts.size && !lastSent.size && !stashIds.length) return;
  const s = getState();
  if (!s.loaded) return;
  const keep = new Set<string>();
  const tabs = new Set(s.dock.tabs);
  for (const sess of s.sessions) if (isLive(sess) || tabs.has(sess.session_id)) keep.add(sess.session_id);
  for (const sess of s.away) keep.add(sess.session_id);
  for (const id of s.childSessions.keys()) keep.add(id);
  for (const dock of s.projectDocks.values()) for (const id of dock.tabs) keep.add(id);
  for (const id of new Set([...shotDrafts.keys(), ...lastSent.keys(), ...stashIds])) {
    if (!keep.has(id)) clearComposerSession(id);
  }
});

/** Latest unresolved question or plan in the current conversation (ignoring items before the latest `/clear`). */
export function voiceAskOf(items: readonly ChatItem[]): VoiceAskContext | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === 'note' && it.note === 'clear') break;
    if (it.kind === 'question' && it.ask && !it.answers && !it.declined) {
      return { kind: 'question', ask: it.ask, questions: it.questions.map((q) => q.question) };
    }
    if (it.kind === 'plan' && it.ask && !it.outcome) {
      return { kind: 'plan', ask: it.ask };
    }
  }
  return null;
}

/**
 * Restores a failed message into the draft without overwriting newer edits typed locally or synced from another device
 * (T-148): empty current draft gets `failed` as is; non-empty different draft keeps both separated by a blank line.
 */
export function mergePutBackText(failed: string, current: string): string {
  if (!failed) return current;
  if (!current.trim()) return failed;
  if (current.trim() === failed.trim()) return current;
  return `${failed}\n\n${current}`;
}

/**
 * Decides whether background ↑ text can be safely delivered as a normal message, plan feedback or single-question
 * answer, or must stay in the draft because a waiting ask appeared, changed, or requires multiple steps.
 */
export function decideVoiceAsk(startAsk: VoiceAskContext | null, currentAsk: VoiceAskContext | null, hasChat: boolean): VoiceAskDecision {
  if (startAsk === null) {
    if (currentAsk !== null) {
      return {
        mode: 'draft',
        reason: currentAsk.kind === 'plan' ? 'появился план — текст сохранён в черновике' : 'появился вопрос — текст сохранён в черновике',
      };
    }
    return { mode: 'message' };
  }
  if (hasChat && (!currentAsk || currentAsk.kind !== startAsk.kind || currentAsk.ask !== startAsk.ask)) {
    return {
      mode: 'draft',
      reason: startAsk.kind === 'plan' ? 'план уже изменился — текст сохранён в черновике' : 'вопрос уже изменился — текст сохранён в черновике',
    };
  }
  const target = hasChat && currentAsk ? currentAsk : startAsk;
  if (target.kind === 'plan') return { mode: 'plan', ask: target.ask };
  if (target.questions.length === 1 && target.questions[0]) {
    return { mode: 'question', ask: target.ask, question: target.questions[0] };
  }
  return { mode: 'draft', reason: 'вопрос из нескольких шагов — текст сохранён в черновике' };
}

/** Real outcome of off-field voice delivery (T-422): distinguishes draft save, successful send, safety fallback to draft, error and empty text. */
export type VoiceDeliverOutcome = 'draft' | 'sent' | 'fallback_draft' | 'error' | 'empty';

/**
 * Delivers recognized speech when the chat's field is no longer on screen (`keep` callback of `voice/jobs.ts`):
 * - `then === 'field'` (■ or leaving during recording): appends words to the session's draft without sending.
 * - `then === 'send'` (↑ or «Повторить» after ↑): delivers in the background (or safely leaves everything in draft).
 */
export async function deliverVoiceOutOfField<S extends ComposerShot>(
  sid: string,
  words: string,
  then: VoiceThen,
  startAsk: VoiceAskContext | null,
  d: VoiceSendDeps<S>,
): Promise<VoiceDeliverOutcome> {
  if (then !== 'send') {
    const next = joinWords(d.getDraft(sid), words);
    d.markUserEdited(sid);
    d.setDraft(sid, next);
    return 'draft';
  }

  const combined = joinWords(d.getDraft(sid), words);
  const text = combined.trim();
  if (!text) return 'empty';

  const chat = d.peekChat(sid);
  const currentAsk = chat ? voiceAskOf(chat.items) : null;
  const decision = decideVoiceAsk(startAsk, currentAsk, chat !== undefined);

  if (decision.mode === 'draft') {
    d.markUserEdited(sid);
    d.setDraft(sid, combined);
    d.toast('info', `${d.who(sid)}: ${decision.reason}`);
    return 'fallback_draft';
  }

  const refused = d.refusal(sid);
  if (refused) {
    d.markUserEdited(sid);
    d.setDraft(sid, combined);
    d.toast('info', `${d.who(sid)}: ${refused}`);
    return 'fallback_draft';
  }

  const putBack = (t: string, shots: readonly S[] = [], pastes: readonly DraftPaste[] = []) => {
    if (t || pastes.length) {
      const curPastes = d.getPastes?.(sid) ?? [];
      const merged = pastes.length || curPastes.length
        ? mergePutBackWithPastes(t, pastes, d.getDraft(sid), curPastes)
        : { text: mergePutBackText(t, d.getDraft(sid)), pastes: [] as DraftPaste[] };
      d.markUserEdited(sid);
      d.setDraft(sid, merged.text, merged.pastes);
    }
    if (shots.length) {
      d.setShots(sid, [...shots, ...d.getShots(sid)]);
    }
  };

  const restoreStash = (ignoreExistingShots: boolean) => {
    if (d.getDraft(sid).trim() !== '') return;
    if (!ignoreExistingShots && d.getShots(sid).length > 0) return;
    const back = d.popStash(sid);
    if (!back) return;
    if (back.text || back.pastes?.length) {
      d.markUserEdited(sid);
      d.setDraft(sid, back.text, back.pastes ?? []);
    }
    if (back.shots.length) {
      d.setShots(sid, [...back.shots, ...d.getShots(sid)]);
    }
  };

  if (decision.mode === 'plan') {
    d.markUserEdited(sid);
    d.setDraft(sid, '');
    const ok = await d.rejectPlan(sid, decision.ask, text);
    if (!ok) {
      putBack(text);
      return 'error';
    }
    d.markStarted(sid);
    restoreStash(true);
    return 'sent';
  }

  if (decision.mode === 'question') {
    d.markUserEdited(sid);
    d.setDraft(sid, '');
    const ok = await d.answerQuestion(sid, decision.ask, { [decision.question]: text });
    if (!ok) {
      putBack(text);
      return 'error';
    }
    d.markStarted(sid);
    restoreStash(true);
    return 'sent';
  }

  const sent = [...d.getShots(sid)];
  const sentPastes = [...(d.getPastes?.(sid) ?? [])];
  d.markUserEdited(sid);
  d.setDraft(sid, '', []);
  if (sent.length) d.setShots(sid, []);

  const imageShots = sent.filter((s) => s.kind !== 'file');
  const fileShots = sent.filter((s) => s.kind === 'file');
  let pictures: string[] = [];
  let uploadFiles: ChatUploadFile[] = [];
  try {
    pictures = await Promise.all(imageShots.map((s) => d.toBase64(s.file)));
    uploadFiles = await Promise.all(
      fileShots.map(async (s) => ({
        name: s.file.name,
        ...(s.file.type ? { mime: s.file.type } : {}),
        data: await d.toBase64(s.file),
      })),
    );
  } catch {
    putBack(text, sent, sentPastes);
    d.toast('error', `${d.who(sid)}: вложение не прочиталось — сообщение сохранено в черновике`);
    return 'error';
  }

  const pasteInputs: ChatPasteInput[] = sentPastes.map((p) => ({ token: p.token, name: p.name, text: p.text }));
  const ok = pasteInputs.length
    ? await d.sendMessage(sid, text, pictures, uploadFiles.length ? uploadFiles : undefined, pasteInputs)
    : uploadFiles.length
      ? await d.sendMessage(sid, text, pictures, uploadFiles)
      : await d.sendMessage(sid, text, pictures);
  if (!ok) {
    putBack(text, sent, sentPastes);
    return 'error';
  }

  d.markStarted(sid);
  d.setLastSent(sid, {
    text,
    files: sent.map((s) => s.file),
    ...(fileShots.length ? { shots: sent.map((s) => ({ file: s.file, kind: s.kind === 'file' ? 'file' : 'image' })) } : {}),
    ...(sentPastes.length ? { pastes: sentPastes } : {}),
  });
  for (const s of sent) d.revokeUrl(s.url);
  restoreStash(false);
  return 'sent';
}

export interface ChatVoiceKeepContext {
  startAsk: VoiceAskContext | null;
  startLabel?: string;
  toBase64: (file: Blob) => Promise<string>;
}

/** Board-wired `keep` handler for chat `Composer` (T-343, T-422). */
export async function handleChatVoiceKeep(
  sid: string,
  words: string,
  then: VoiceThen,
  ctx: ChatVoiceKeepContext,
): Promise<VoiceDeliverOutcome> {
  inFlightVoiceSends++;
  try {
    return await deliverVoiceOutOfField<ComposerShot>(sid, words, then, ctx.startAsk, {
      getDraft: (id) => drafts.text(id),
      setDraft: (id, text, pastes) => {
        drafts.edit(id, text, pastes);
        notifyComposerDraft(id);
      },
      getPastes: (id) => drafts.pastes(id),
      markUserEdited: (id) => profileDrafts.userEdited(id),
      markStarted: (id) => profileDrafts.markStarted(id),
      getShots: (id) => getShotDrafts(id),
      setShots: (id, shots) => setShotDrafts(id, shots, true),
      toBase64: ctx.toBase64,
      revokeUrl: safeRevokeUrl,
      setLastSent: (id, entry) => setLastSent(id, entry),
      popStash: (id) => {
        const back = stashes.pop(id);
        return back ? { text: back.text, shots: back.shots as readonly ComposerShot[], pastes: back.pastes } : undefined;
      },
      peekChat: (id) => chatHub.peek(id),
      refusal: (id) => sessionSendRefusal(id),
      who: (id) => sessionLabel(id, ctx.startLabel),
      toast: (level, message) => addToast(level, message),
      sendMessage: (id, text, pictures, files, pastes) =>
        sendMessage(id, text, pictures, {
          awaitDelivery: true,
          fallbackLabel: ctx.startLabel,
          ...(files?.length ? { files } : {}),
          ...(pastes?.length ? { pastes } : {}),
        }),
      rejectPlan: (id, ask, feedback) => answerAsk(id, { ask, approve: false, feedback }, 'план не возвращён', ctx.startLabel),
      answerQuestion: (id, ask, answers) => answerAsk(id, { ask, answers }, 'ответ не отправлен', ctx.startLabel),
    });
  } finally {
    inFlightVoiceSends--;
  }
}
