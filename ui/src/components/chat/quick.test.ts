import { describe, expect, it } from 'vitest';
import type { ChatItem } from '@shared/api';
import type { LocalMessage } from '../../chat/types';
import { deriveQuickQuestionStates, isPickedOption, quickQuestionKey } from './quick';

const AT = '2026-12-22T12:00:00.000Z';

const qMsg = (id: string, questions: Array<{ index: number; title: string; options?: string[] }>): ChatItem => ({
  kind: 'text',
  id,
  at: AT,
  text: '',
  questions,
});

const toolRow = (id: string): ChatItem => ({ kind: 'tool', id, at: AT, name: 'Read', title: 'file.ts', status: 'ok' });

describe('deriveQuickQuestionStates', () => {
  it('stays active when tools or commentary follow the async question in the same turn', () => {
    const items: ChatItem[] = [
      qMsg('m1', [{ index: 0, title: 'Продолжать?', options: ['Да', 'Нет'] }]),
      toolRow('t1'),
      { kind: 'text', id: 'm2', at: AT, text: 'Читаю соседний файл…' },
    ];
    const map = deriveQuickQuestionStates(items, [], { canSend: true });
    expect(map.get(quickQuestionKey('m1', 0))).toEqual({ status: 'active' });
  });

  it('marks sending on in-flight local reply and returns to active when that local reply fails', () => {
    const items: ChatItem[] = [qMsg('m1', [{ index: 0, title: 'Продолжать?', options: ['Да', 'Нет'] }])];
    const sending: LocalMessage = {
      id: 'loc1',
      text: 'Да',
      at: AT,
      questionReply: { itemId: 'm1', index: 0, question: 'Продолжать?', answer: 'Да' },
    };
    expect(deriveQuickQuestionStates(items, [sending], { canSend: true }).get(quickQuestionKey('m1', 0))).toEqual({
      status: 'sending',
      answer: 'Да',
    });

    const failed: LocalMessage = { ...sending, failed: 'нет связи с сервером' };
    expect(deriveQuickQuestionStates(items, [failed], { canSend: true }).get(quickQuestionKey('m1', 0))).toEqual({
      status: 'active',
    });
  });

  it('marks answered from confirmed server reply (own, another client, terminal, or history)', () => {
    const items: ChatItem[] = [
      qMsg('m1', [{ index: 0, title: 'Продолжать?', options: ['Да', 'Нет'] }]),
      {
        kind: 'user',
        id: 'u1',
        at: AT,
        text: 'Да',
        questionReplies: [{ itemId: 'm1', index: 0, question: 'Продолжать?', answer: 'Да' }],
      },
      // even after a later free-text message or /clear, answered state remains recorded
      { kind: 'user', id: 'u2', at: AT, text: 'Дальше' },
    ];
    const map = deriveQuickQuestionStates(items, [], { canSend: true });
    expect(map.get(quickQuestionKey('m1', 0))).toEqual({ status: 'answered', answer: 'Да' });
    expect(isPickedOption('Да', 'Да')).toBe(true);
    expect(isPickedOption('Нет', 'Да')).toBe(false);
  });

  it('keeps other questions of the SAME multi-question message active when one question is answered', () => {
    const items: ChatItem[] = [
      qMsg('m1', [
        { index: 0, title: 'Вопрос 1?', options: ['А', 'Б'] },
        { index: 1, title: 'Вопрос 2?', options: ['В', 'Г'] },
      ]),
      {
        kind: 'user',
        id: 'u1',
        at: AT,
        text: 'А',
        questionReplies: [{ itemId: 'm1', index: 0, question: 'Вопрос 1?', answer: 'А' }],
      },
    ];
    const map = deriveQuickQuestionStates(items, [], { canSend: true });
    expect(map.get(quickQuestionKey('m1', 0))).toEqual({ status: 'answered', answer: 'А' });
    expect(map.get(quickQuestionKey('m1', 1))).toEqual({ status: 'active' });
  });

  it('marks earlier unanswered questions stale after free text, newer async question, /clear, ended session, or pending mandatory ask', () => {
    const q1 = qMsg('m1', [{ index: 0, title: 'Старый?', options: ['Да', 'Нет'] }]);

    // Free-text user message supersedes
    expect(
      deriveQuickQuestionStates([q1, { kind: 'user', id: 'u1', at: AT, text: 'Сделай иначе' }], [], { canSend: true }).get(quickQuestionKey('m1', 0)),
    ).toEqual({ status: 'stale' });

    // Newer async question supersedes older one
    const q2 = qMsg('m2', [{ index: 0, title: 'Новый?', options: ['Ок'] }]);
    const two = deriveQuickQuestionStates([q1, q2], [], { canSend: true });
    expect(two.get(quickQuestionKey('m1', 0))).toEqual({ status: 'stale' });
    expect(two.get(quickQuestionKey('m2', 0))).toEqual({ status: 'active' });

    // /clear supersedes
    expect(
      deriveQuickQuestionStates([q1, { kind: 'note', id: 'c1', at: AT, note: 'clear', text: 'Новый разговор' }], [], { canSend: true }).get(
        quickQuestionKey('m1', 0),
      ),
    ).toEqual({ status: 'stale' });

    // Cannot send / ended / pending mandatory ask / read-only subagent layer
    expect(deriveQuickQuestionStates([q1], [], { canSend: false }).get(quickQuestionKey('m1', 0))).toEqual({ status: 'stale' });
    expect(deriveQuickQuestionStates([q1], [], { canSend: true, hasPendingAsk: true }).get(quickQuestionKey('m1', 0))).toEqual({ status: 'stale' });
    expect(deriveQuickQuestionStates([q1], [], { canSend: true, inAgent: true }).get(quickQuestionKey('m1', 0))).toEqual({ status: 'stale' });

    // In-flight free-text local message temporarily locks buttons (unless it fails)
    const typingLocal: LocalMessage = { id: 'loc2', text: 'Свой ответ', at: AT };
    expect(deriveQuickQuestionStates([q1], [typingLocal], { canSend: true }).get(quickQuestionKey('m1', 0))).toEqual({ status: 'stale' });
    expect(deriveQuickQuestionStates([q1], [{ ...typingLocal, failed: 'ошибка' }], { canSend: true }).get(quickQuestionKey('m1', 0))).toEqual({
      status: 'active',
    });
  });
});
