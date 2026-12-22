/**
 * The person's answer to Claude's question while it waits (ui/design/chat.md): one draft shared by the card (the options
 * picked, the step shown) and the main field (own words go there — the field IS «Свой ответ» while a question waits).
 * Pure: `ask.test.ts` checks it.
 */
import type { ChatQuestion } from '@shared/api';

export interface AskDraft {
  /** the ask this draft answers (another ask — a fresh draft) */
  ask: string;
  /** the question shown */
  step: number;
  /** options picked, by question */
  picked: Record<string, string[]>;
  /** own words, by question: they win over the options */
  own: Record<string, string>;
}

export const emptyDraft = (ask: string): AskDraft => ({ ask, step: 0, picked: {}, own: {} });

/** The answer to one question: own words, else the options picked joined by «, »; '' — not answered. */
export function answerOf(q: ChatQuestion, d: AskDraft): string {
  const words = (d.own[q.question] ?? '').trim();
  if (words) return words;
  return (d.picked[q.question] ?? []).join(', ');
}

/** Every question answered: the answers as the hook takes them (question → answer); null — some are not. */
export function answersOf(qs: readonly ChatQuestion[], d: AskDraft): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const q of qs) {
    const a = answerOf(q, d);
    if (!a) return null;
    out[q.question] = a;
  }
  return out;
}

/** The next question without an answer after `from` (then from the start); -1 — all answered. */
export function nextUnanswered(qs: readonly ChatQuestion[], d: AskDraft, from: number): number {
  for (let k = 1; k <= qs.length; k++) {
    const i = (from + k) % qs.length;
    if (i !== from && !answerOf(qs[i], d)) return i;
  }
  return -1;
}

/** An option picked: one of a single choice replaces the others; of several — toggles; own words of it go. */
export function withPick(d: AskDraft, q: ChatQuestion, label: string): AskDraft {
  const cur = d.picked[q.question] ?? [];
  const next = q.multiSelect ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : [label];
  return { ...d, picked: { ...d.picked, [q.question]: next }, own: { ...d.own, [q.question]: '' } };
}

/** Own words for a question: they are its answer, the options picked for it go. */
export function withOwn(d: AskDraft, q: ChatQuestion, words: string): AskDraft {
  return { ...d, own: { ...d.own, [q.question]: words }, picked: { ...d.picked, [q.question]: [] } };
}

/**
 * Own words for the question shown — Enter in the main field, or the card's button while the field holds words: the
 * next question without an answer is shown, or (every question answered) the answers go.
 */
export function ownStep(qs: readonly ChatQuestion[], d: AskDraft, step: number, words: string): { draft: AskDraft; answers: Record<string, string> | null } {
  const next = withOwn(d, qs[step], words);
  const n = nextUnanswered(qs, next, step);
  return n >= 0 ? { draft: { ...next, step: n }, answers: null } : { draft: next, answers: answersOf(qs, next) };
}

/**
 * Single question with single choice (Variant Б «Подсветка», T-353): clicking an option immediately submits the answer
 * without a separate «Ответить» confirmation button.
 */
export function instantSingleChoice(qs: readonly ChatQuestion[], step: number): boolean {
  return qs.length === 1 && !qs[step]?.multiSelect;
}

/**
 * The card's main button on the question shown. Words in the main field (`typed`): the button takes them as that
 * question's answer (`field`), as Enter does — «Ответить» when they complete the answer, «Далее» otherwise. No words:
 * «Ответить» on the last question or with the answer whole, «Далее» once the question shown is answered.
 */
export function mainAction(qs: readonly ChatQuestion[], d: AskDraft, step: number, typed: boolean): { word: 'Ответить' | 'Далее'; on: boolean; field: boolean } {
  if (typed) return { word: qs.every((x, i) => i === step || answerOf(x, d) !== '') ? 'Ответить' : 'Далее', on: true, field: true };
  const whole = answersOf(qs, d) !== null;
  if (whole || step >= qs.length - 1) return { word: 'Ответить', on: whole, field: false };
  return { word: 'Далее', on: answerOf(qs[step], d) !== '', field: false };
}
