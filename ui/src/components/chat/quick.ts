/**
 * Pure state derivation for Codex non-blocking quick-answer questions (`ChatTextItem.questions`, T-353).
 *
 * Rules:
 * - An explicit `<send_user_message_question_reply>` (confirmed in `items`) marks `(itemId, index)` as `answered`,
 *   preserving the picked answer forever in history (including replies from terminal or another client).
 * - An in-flight non-failed local quick reply marks `(itemId, index)` as `sending` (blocks duplicate clicks).
 * - A failed local quick reply does NOT lock the question — it returns to `active` so the person can click again
 *   or press «Повторить» on the failed bubble.
 * - Any subsequent `/clear`, newer async question message, or free-text / unrelated user message supersedes earlier
 *   unanswered questions (`stale`). Tool calls, commentary text, and answers to OTHER questions of the SAME message
 *   never supersede remaining unanswered questions of that message.
 */
import type { ChatItem, ChatQuickQuestion } from '@shared/api';
import type { LocalMessage } from '../../chat/types';

export type QuickQuestionState =
  | { status: 'active' }
  | { status: 'sending'; answer: string }
  | { status: 'answered'; answer: string }
  | { status: 'stale' };

export const quickQuestionKey = (itemId: string, index: number): string => `${itemId}\u0000${index}`;

export interface QuickQuestionsOptions {
  /** whether the session currently accepts regular chat input */
  canSend: boolean;
  /** read-only subagent conversation layer */
  inAgent?: boolean;
  /** a mandatory blocking question or plan is currently open */
  hasPendingAsk?: boolean;
}

/** Computes the UI state for every `(itemId, questionIndex)` quick question across `items` and `local`. */
export function deriveQuickQuestionStates(
  items: readonly ChatItem[],
  local: readonly LocalMessage[],
  opts: QuickQuestionsOptions,
): ReadonlyMap<string, QuickQuestionState> {
  const states = new Map<string, QuickQuestionState>();
  const questionPositions: Array<{ pos: number; id: string; questions: readonly ChatQuickQuestion[] }> = [];
  const answered = new Map<string, string>();

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === 'text' && it.questions?.length) {
      questionPositions.push({ pos: i, id: it.id, questions: it.questions });
    } else if (it.kind === 'user' && it.questionReplies?.length) {
      for (const r of it.questionReplies) {
        answered.set(quickQuestionKey(r.itemId, r.index), r.answer);
      }
    }
  }

  if (!questionPositions.length) return states;

  const inflight = new Map<string, string>();
  const activeLocals = local.filter((m) => !m.failed);
  for (const m of activeLocals) {
    if (m.questionReply) {
      inflight.set(quickQuestionKey(m.questionReply.itemId, m.questionReply.index), m.questionReply.answer);
    }
  }

  for (const { pos, id, questions } of questionPositions) {
    let superseded = false;
    for (let j = pos + 1; j < items.length; j++) {
      const later = items[j];
      if (later.kind === 'note' && later.note === 'clear') {
        superseded = true;
        break;
      }
      if (later.kind === 'text' && later.questions?.length) {
        superseded = true;
        break;
      }
      if (later.kind === 'user') {
        const onlyThisItem = !!later.questionReplies?.length && later.questionReplies.every((r) => r.itemId === id);
        if (!onlyThisItem) {
          superseded = true;
          break;
        }
      }
    }

    const blockedByOtherLocal = activeLocals.some((m) => !m.questionReply || m.questionReply.itemId !== id);

    for (const q of questions) {
      const k = quickQuestionKey(id, q.index);
      const ans = answered.get(k);
      if (ans !== undefined) {
        states.set(k, { status: 'answered', answer: ans });
        continue;
      }
      const sending = inflight.get(k);
      if (sending !== undefined) {
        states.set(k, { status: 'sending', answer: sending });
        continue;
      }
      if (superseded || blockedByOtherLocal || opts.inAgent || !opts.canSend || opts.hasPendingAsk) {
        states.set(k, { status: 'stale' });
        continue;
      }
      states.set(k, { status: 'active' });
    }
  }

  return states;
}

/** True when a button's option label matches the chosen answer (case-exact after trimming whitespace). */
export function isPickedOption(option: string, answer: string): boolean {
  return option.trim() === answer.trim();
}
