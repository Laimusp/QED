import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatPlanItem, ChatQuestionItem, ChatTextItem } from '@shared/api';
import { emptyDraft, type AskDraft } from './ask';
import { PlanCard, QuestionCard } from './Cards';
import { AskContext, ChatEnvContext, QuickAnswersContext, SessionStateContext, type AskEnv, type ChatEnv } from './env';
import { LocalBubble, TextBlock } from './Messages';
import { deriveQuickQuestionStates, type QuickQuestionState } from './quick';

const noop = () => {};
const nothing = () => Promise.resolve(false);

const baseEnv = (over: Partial<ChatEnv> = {}): ChatEnv => ({
  actions: {
    send: nothing,
    replyQuestion: nothing,
    stop: noop,
    takeReturned: noop,
    commands: () => Promise.resolve({ commands: [], fetched_at: null }),
    rewind: () => Promise.resolve(null),
    profile: nothing,
    style: nothing,
    codex: nothing,
    agy: nothing,
    answer: nothing,
    approvePlan: nothing,
    rejectPlan: nothing,
    answerInTerminal: nothing,
    permit: nothing,
    loadOlder: noop,
    openAgent: noop,
    closeAgent: noop,
    retry: noop,
    discard: noop,
    openTerminal: noop,
    fileUrl: () => '',
    userImageUrl: () => '',
    fileTicket: () => Promise.resolve(null),
    openFile: nothing,
    saveFile: () => Promise.resolve({ ok: false, error: '' }),
    fileDb: () => Promise.reject(new Error('')),
    restart: noop,
    closeTab: noop,
  },
  refs: () => null,
  phone: false,
  touch: false,
  openAgent: noop,
  agent: 'claude',
  ...over,
});

function renderInChat(
  node: ReactNode,
  opts: {
    env?: Partial<ChatEnv>;
    state?: 'waiting' | 'running' | 'ended' | 'crashed' | 'needs_input' | null;
    ask?: Partial<AskEnv>;
    quick?: ReadonlyMap<string, QuickQuestionState>;
  } = {},
): string {
  const askEnv: AskEnv = {
    pending: null,
    draft: emptyDraft(''),
    setDraft: noop,
    busy: false,
    run: (p) => p,
    focusField: noop,
    words: false,
    sendField: noop,
    ...opts.ask,
  };
  return renderToStaticMarkup(
    createElement(
      ChatEnvContext.Provider,
      { value: baseEnv(opts.env) },
      createElement(
        SessionStateContext.Provider,
        { value: opts.state ?? 'waiting' },
        createElement(
          AskContext.Provider,
          { value: askEnv },
          createElement(QuickAnswersContext.Provider, { value: opts.quick ?? new Map() }, node),
        ),
      ),
    ),
  );
}

describe('Codex quick answers UI (Variant Б «Подсветка», T-353)', () => {
  const asyncItem: ChatTextItem = {
    kind: 'text',
    id: 'msg-q1',
    at: '2026-12-22T12:00:00Z',
    text: 'Перед запуском проверки можно включить подробный лог. Включать его сейчас?',
    questions: [
      {
        index: 0,
        title: 'Включать его сейчас?',
        options: ['Да, включить', 'Оставить краткий итог'],
        inlineTitle: true,
      },
    ],
  };

  it('renders compact enabled choice buttons with enter arrow and without duplicating inlineTitle', () => {
    const quick = deriveQuickQuestionStates([asyncItem], [], { canSend: true });
    const html = renderInChat(createElement(TextBlock, { item: asyncItem }), { env: { agent: 'codex' }, quick });
    expect(html).toContain('cq-quick-list after-text inline-first');
    expect(html).toContain('cq-choice');
    expect(html).toContain('Да, включить');
    expect(html).toContain('Оставить краткий итог');
    expect(html).toContain('Ответить одним нажатием');
    expect(html).not.toContain('disabled=""');
    // inlineTitle must not render a second visible .cmd block below item.text (aria-label holds the accessible name)
    expect(html.match(/class="cmd"/g)).toHaveLength(1);
    expect(html.replace(/<[^>]+>/g, '').match(/Включать его сейчас\?/g)).toHaveLength(1);
    expect(html.match(/cq-choice-tail/g)).toHaveLength(2);
  });

  it('marks picked option with data-picked + leading check and disables all buttons when answered', () => {
    const quick = deriveQuickQuestionStates(
      [
        asyncItem,
        {
          kind: 'user',
          id: 'u-reply',
          at: '2026-12-22T12:00:05Z',
          text: 'Да, включить',
          questionReplies: [{ itemId: 'msg-q1', index: 0, question: 'Включать его сейчас?', answer: 'Да, включить' }],
        },
      ],
      [],
      { canSend: true },
    );
    const html = renderInChat(createElement(TextBlock, { item: asyncItem }), { env: { agent: 'codex' }, quick });
    expect(html).toContain('data-picked=""');
    expect(html).toContain('cq-choice-lead');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    // picked option swaps trailing arrow for leading check; unpicked keeps hidden tail for stable width
    expect(html.match(/cq-choice-tail/g)).toHaveLength(1);
  });

  it('marks in-flight local reply with data-sending + aria-busy and spinner', () => {
    const quick = deriveQuickQuestionStates(
      [asyncItem],
      [
        {
          id: 'loc-1',
          text: 'Да, включить',
          at: '2026-12-22T12:00:03Z',
          questionReply: { itemId: 'msg-q1', index: 0, question: 'Включать его сейчас?', answer: 'Да, включить' },
        },
      ],
      { canSend: true },
    );
    const html = renderInChat(createElement(TextBlock, { item: asyncItem }), { env: { agent: 'codex' }, quick });
    expect(html).toContain('data-picked=""');
    expect(html).toContain('data-sending=""');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('spin');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });

  it('forces buttons disabled in read-only subagent view (inAgent)', () => {
    const quick = deriveQuickQuestionStates([asyncItem], [], { canSend: true });
    const html = renderInChat(createElement(TextBlock, { item: asyncItem, inAgent: true }), { env: { agent: 'codex' }, quick });
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).not.toContain('Ответить одним нажатием');
  });

  it('renders freeform async question without options as prose only (no empty button list)', () => {
    const freeform: ChatTextItem = {
      kind: 'text',
      id: 'msg-free',
      at: '2026-12-22T12:01:00Z',
      text: '',
      questions: [{ index: 0, title: 'Какой каталог открыть?' }],
    };
    const quick = deriveQuickQuestionStates([freeform], [], { canSend: true });
    const html = renderInChat(createElement(TextBlock, { item: freeform }), { env: { agent: 'codex' }, quick });
    expect(html).toContain('Какой каталог открыть?');
    expect(html).not.toContain('cq-choice');
    expect(html).not.toContain('role="group"');
  });

  it('renders LocalBubble for a quick reply starting with slash as a regular bubble, not a slash command', () => {
    const html = renderInChat(
      createElement(LocalBubble, {
        msg: {
          id: 'loc-slash',
          text: '/compact',
          at: '2026-12-22T12:02:00Z',
          questionReply: { itemId: 'msg-q1', index: 0, question: 'Что сделать?', answer: '/compact' },
        },
      }),
    );
    expect(html).toContain('cu-bubble');
    expect(html).not.toContain('cu-cmd');
  });
});

describe('Claude QuestionCard & PlanCard UI (Variant Б «Подсветка», T-353)', () => {
  const singleQ: ChatQuestionItem = {
    kind: 'question',
    id: 'q-single',
    at: '2026-12-22T12:05:00Z',
    ask: 'ask-single',
    questions: [
      {
        question: 'Поставить зависимости и повторить сборку?',
        header: 'Зависимости',
        multiSelect: false,
        options: [
          { label: 'Поставить и повторить', description: 'Добавит пакеты и сразу прогонит проверку.' },
          { label: 'Поставлю сам', description: 'Дождётся ручной установки.' },
        ],
      },
    ],
  };

  const multiQ: ChatQuestionItem = {
    kind: 'question',
    id: 'q-multi',
    at: '2026-12-22T12:06:00Z',
    ask: 'ask-multi',
    questions: [
      {
        question: 'Где проверить интерфейс?',
        header: 'Проверка',
        multiSelect: true,
        options: [
          { label: 'Телефон', description: '' },
          { label: 'ПК', description: '' },
        ],
      },
    ],
  };

  const seriesQ: ChatQuestionItem = {
    kind: 'question',
    id: 'q-series',
    at: '2026-12-22T12:07:00Z',
    ask: 'ask-series',
    questions: [
      {
        question: 'Первый шаг?',
        header: 'Шаг 1',
        multiSelect: false,
        options: [
          { label: 'Вариант А', description: 'Быстрее' },
          { label: 'Вариант Б', description: 'Безопаснее' },
        ],
      },
      {
        question: 'Второй шаг?',
        header: 'Шаг 2',
        multiSelect: true,
        options: [{ label: 'Тесты', description: '' }],
      },
    ],
  };

  it('renders single-question single-select in flow with descriptions, enter arrows, and no submit button until typing', () => {
    const html = renderInChat(createElement(QuestionCard, { item: singleQ }), {
      ask: { pending: { kind: 'question', ask: 'ask-single', item: singleQ }, draft: emptyDraft('ask-single'), words: false },
    });
    expect(html).toContain('cq-ask');
    expect(html).not.toContain('cc ask');
    expect(html).toContain('Поставить и повторить');
    expect(html).toContain('Добавит пакеты и сразу прогонит проверку.');
    expect(html).toContain('cq-actions-lite single');
    expect(html).toContain('ответить в терминале');
    expect(html).not.toContain('>Ответить<');
    expect(html.match(/cq-choice-tail/g)).toHaveLength(2);
  });

  it('shows primary «Ответить» and composer hint on single-choice question once user types own words', () => {
    const html = renderInChat(createElement(QuestionCard, { item: singleQ }), {
      ask: { pending: { kind: 'question', ask: 'ask-single', item: singleQ }, draft: emptyDraft('ask-single'), words: true },
    });
    expect(html).toContain('ответом станут слова из поля внизу');
    expect(html).toContain('>Ответить<');
    expect(html).not.toContain('cq-actions-lite single');
  });

  it('renders multi-select with checkboxes, subtitle, and confirmation «Ответить» button', () => {
    const draft: AskDraft = { ask: 'ask-multi', step: 0, picked: { 'Где проверить интерфейс?': ['Телефон'] }, own: {} };
    const html = renderInChat(createElement(QuestionCard, { item: multiQ }), {
      ask: { pending: { kind: 'question', ask: 'ask-multi', item: multiQ }, draft },
    });
    expect(html).toContain('cq-quick multi');
    expect(html).toContain('можно выбрать несколько');
    expect(html).toContain('role="checkbox"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('cq-box');
    expect(html).toContain('>Ответить<');
    expect(html).not.toContain('cq-choice-tail');
  });

  it('renders multi-question series with step tabs, «Далее», and saved own-answer pill', () => {
    const draft: AskDraft = { ask: 'ask-series', step: 0, picked: {}, own: { 'Первый шаг?': 'Сделаем иначе' } };
    const html = renderInChat(createElement(QuestionCard, { item: seriesQ }), {
      ask: { pending: { kind: 'question', ask: 'ask-series', item: seriesQ }, draft },
    });
    expect(html).toContain('cq-steps');
    expect(html).toContain('Шаг 1');
    expect(html).toContain('Шаг 2');
    expect(html).toContain('Свой ответ');
    expect(html).toContain('Сделаем иначе');
    expect(html).toContain('>Далее<');
  });

  it('renders freeform question without options with composer hint and submit button', () => {
    const freeQ: ChatQuestionItem = {
      kind: 'question',
      id: 'q-free',
      at: '2026-12-22T12:08:00Z',
      ask: 'ask-free',
      questions: [{ question: 'Какой порт выбрать?', header: 'Порт', multiSelect: false, options: [] }],
    };
    const html = renderInChat(createElement(QuestionCard, { item: freeQ }), {
      ask: { pending: { kind: 'question', ask: 'ask-free', item: freeQ }, draft: emptyDraft('ask-free'), words: false },
    });
    expect(html).toContain('напиши свой ответ в поле внизу');
    expect(html).toContain('>Ответить<');
    expect(html).not.toContain('cq-choice');
  });

  it('keeps answered, declined, ended, terminal QuestionCard states and PlanCard unchanged', () => {
    const answered = renderInChat(
      createElement(QuestionCard, {
        item: { ...singleQ, ask: undefined, answers: { 'Поставить зависимости и повторить сборку?': 'Поставить и повторить' } },
      }),
    );
    expect(answered).toContain('cc done');
    expect(answered).toContain('Поставить и повторить');

    const declined = renderInChat(createElement(QuestionCard, { item: { ...singleQ, ask: undefined, declined: true } }));
    expect(declined).toContain('Без ответа — ход остановлен');

    const ended = renderInChat(createElement(QuestionCard, { item: singleQ }), { state: 'ended' });
    expect(ended).toContain('Сессия закончилась — без ответа');

    const plan: ChatPlanItem = { kind: 'plan', id: 'p1', at: '2026-12-22T12:09:00Z', ask: 'ask-plan', plan: '1. Шаг' };
    const planHtml = renderInChat(createElement(PlanCard, { item: plan }), {
      ask: { pending: { kind: 'plan', ask: 'ask-plan', item: plan } },
    });
    expect(planHtml).toContain('cc ask plan');
    expect(planHtml).toContain('Утвердить');
    expect(planHtml).toContain('Доработать');
  });
});
