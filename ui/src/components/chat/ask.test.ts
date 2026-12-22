// The answer to Claude's question made by the card (options, steps) and the main field (own words) together.
import { describe, expect, it } from 'vitest';
import type { ChatQuestion } from '@shared/api';
import { answerOf, answersOf, emptyDraft, instantSingleChoice, mainAction, nextUnanswered, ownStep, withOwn, withPick } from './ask';

const q = (question: string, multiSelect = false): ChatQuestion => ({ question, header: question.slice(0, 5), multiSelect, options: [{ label: 'a', description: '' }, { label: 'b', description: '' }] });
const qs = [q('Срок?'), q('Что?', true), q('Где?')];

describe('the answer to a question', () => {
  it('a single choice replaces the other; several toggle; own words win and a pick takes them away', () => {
    let d = withPick(emptyDraft('x'), qs[0], 'a');
    d = withPick(d, qs[0], 'b');
    expect(answerOf(qs[0], d)).toBe('b');
    d = withPick(withPick(withPick(d, qs[1], 'a'), qs[1], 'b'), qs[1], 'a');
    expect(answerOf(qs[1], d)).toBe('b');
    d = withOwn(d, qs[1], '  свои слова  ');
    expect(answerOf(qs[1], d)).toBe('свои слова');
    d = withPick(d, qs[1], 'a');
    expect(answerOf(qs[1], d)).toBe('a');
  });

  it('all answered — the answers by question; one is not — null', () => {
    let d = withPick(withOwn(emptyDraft('x'), qs[0], '60 с'), qs[1], 'a');
    expect(answersOf(qs, d)).toBeNull();
    d = withPick(d, qs[2], 'b');
    expect(answersOf(qs, d)).toEqual({ 'Срок?': '60 с', 'Что?': 'a', 'Где?': 'b' });
  });

  it('the next unanswered question: after the current one, then from the start; none — -1', () => {
    let d = withPick(emptyDraft('x'), qs[1], 'a');
    expect(nextUnanswered(qs, d, 0)).toBe(2);
    expect(nextUnanswered(qs, d, 2)).toBe(0);
    d = withPick(withPick(d, qs[0], 'a'), qs[2], 'a');
    expect(nextUnanswered(qs, d, 1)).toBe(-1);
    expect(nextUnanswered([qs[0]], emptyDraft('x'), 0)).toBe(-1);
  });
});

describe('own words from the main field (Enter, or the card button while the field holds words)', () => {
  it('answer the question shown, then the next one without an answer is shown; the last — the answers go', () => {
    let r = ownStep(qs, emptyDraft('x'), 0, 'в пятницу');
    expect(r.answers).toBeNull();
    expect(r.draft.step).toBe(1);
    expect(answerOf(qs[0], r.draft)).toBe('в пятницу');
    // the words win over the option picked for that question; after the last question — back to one not answered
    r = ownStep(qs, withPick(withPick(emptyDraft('x'), qs[1], 'a'), qs[2], 'b'), 2, 'сюда');
    expect(r.draft.step).toBe(0);
    expect(answerOf(qs[2], r.draft)).toBe('сюда');
    r = ownStep(qs, r.draft, 0, 'завтра');
    expect(r.answers).toEqual({ 'Срок?': 'завтра', 'Что?': 'a', 'Где?': 'сюда' });
  });

  it('the main button: words in the field — active, takes them; «Ответить» when they complete the answer', () => {
    const none = emptyDraft('x');
    expect(mainAction(qs, none, 0, true)).toEqual({ word: 'Далее', on: true, field: true });
    const rest = withPick(withPick(none, qs[1], 'a'), qs[2], 'b');
    expect(mainAction(qs, rest, 0, true)).toEqual({ word: 'Ответить', on: true, field: true });
    // the words replace an answer already there, still the whole answer
    expect(mainAction(qs, withPick(rest, qs[0], 'a'), 0, true)).toEqual({ word: 'Ответить', on: true, field: true });
  });

  it('the main button without words: «Далее» once the question is answered, «Ответить» on the last or a whole answer', () => {
    const none = emptyDraft('x');
    expect(mainAction(qs, none, 0, false)).toEqual({ word: 'Далее', on: false, field: false });
    expect(mainAction(qs, withPick(none, qs[0], 'a'), 0, false)).toEqual({ word: 'Далее', on: true, field: false });
    expect(mainAction(qs, withPick(none, qs[2], 'a'), 2, false)).toEqual({ word: 'Ответить', on: false, field: false });
    const all = withPick(withPick(withPick(none, qs[0], 'a'), qs[1], 'b'), qs[2], 'a');
    expect(mainAction(qs, all, 0, false)).toEqual({ word: 'Ответить', on: true, field: false });
  });

  it('T-353: instantSingleChoice is true only for a single question with single choice', () => {
    expect(instantSingleChoice([qs[0]], 0)).toBe(true);
    expect(instantSingleChoice([qs[1]], 0)).toBe(false);
    expect(instantSingleChoice(qs, 0)).toBe(false);
    expect(instantSingleChoice(qs, 2)).toBe(false);
  });
});
