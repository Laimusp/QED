import { describe, expect, it } from 'vitest';
import {
  extractAsyncQuestions,
  formatCodexQuestionItemId,
  formatCodexQuestionReply,
  formatQuickRepliesDisplay,
  isCodexQuestionReplyText,
  parseCodexQuestionItemId,
  parseCodexQuestionReplyText,
  stripAsyncQuestionEcho,
} from './quick-reply.js';

describe('Codex async question reply wire format', () => {
  it('formats and parses questionItemId as JSON array ["request_user_input_async", itemId, index]', () => {
    const id = formatCodexQuestionItemId('msg_abc123', 0);
    expect(id).toBe('["request_user_input_async","msg_abc123",0]');
    expect(parseCodexQuestionItemId(id)).toEqual({ itemId: 'msg_abc123', index: 0 });
    expect(parseCodexQuestionItemId('["request_user_input_async","msg_abc123",2]')).toEqual({ itemId: 'msg_abc123', index: 2 });
    expect(parseCodexQuestionItemId('["other","msg_abc123",0]')).toBeNull();
    expect(parseCodexQuestionItemId('["request_user_input_async","",0]')).toBeNull();
    expect(parseCodexQuestionItemId('["request_user_input_async","msg_abc123",-1]')).toBeNull();
    expect(parseCodexQuestionItemId('["request_user_input_async","msg_abc123",1.5]')).toBeNull();
    expect(parseCodexQuestionItemId('not json')).toBeNull();
  });

  it('round-trips a single reply into native XML and clean readable text', () => {
    const reply = { itemId: 'msg_q1', index: 0, question: 'Запустить проверку сейчас?', answer: 'Да, запускай' };
    const wire = formatCodexQuestionReply([reply]);
    expect(wire).toBe(
      '<send_user_message_question_reply>[{"answer":"Да, запускай","question":"Запустить проверку сейчас?","questionItemId":"[\\"request_user_input_async\\",\\"msg_q1\\",0]"}]</send_user_message_question_reply>',
    );
    expect(isCodexQuestionReplyText(wire)).toBe(true);
    expect(parseCodexQuestionReplyText(wire)).toEqual({
      text: 'Да, запускай',
      replies: [reply],
    });
  });

  it('formats and parses multi-question replies and replies with whitespace inside tags', () => {
    const replies = [
      { itemId: 'msg_q2', index: 0, question: 'Куда выкатить?', answer: 'На тест' },
      { itemId: 'msg_q2', index: 1, question: 'Прогнать тесты?', answer: 'Да' },
    ];
    const wire = `  <send_user_message_question_reply>\n${JSON.stringify(
      replies.map((r) => ({ questionItemId: formatCodexQuestionItemId(r.itemId, r.index), question: r.question, answer: r.answer })),
      null,
      2,
    )}\n</send_user_message_question_reply>  `;
    expect(isCodexQuestionReplyText(wire)).toBe(true);
    expect(formatQuickRepliesDisplay(replies)).toBe('Куда выкатить?: На тест\nПрогнать тесты?: Да');
    expect(parseCodexQuestionReplyText(wire)).toEqual({
      text: 'Куда выкатить?: На тест\nПрогнать тесты?: Да',
      replies,
    });
  });

  it('preserves arbitrary surrounding text alongside a valid reply tag', () => {
    const reply = { itemId: 'msg_q3', index: 0, question: 'Вариант?', answer: 'Вариант Б' };
    const raw = `${formatCodexQuestionReply([reply])}\n\nИ заодно проверь мобильный экран.`;
    expect(isCodexQuestionReplyText(raw)).toBe(false);
    expect(parseCodexQuestionReplyText(raw)).toEqual({
      text: 'Вариант Б\n\nИ заодно проверь мобильный экран.',
      replies: [reply],
    });
  });

  it('never hides malformed tags or arbitrary user text', () => {
    const samples = [
      'Обычное сообщение с <send_user_message_question_reply>сломанным json</send_user_message_question_reply>',
      '<send_user_message_question_reply>[]</send_user_message_question_reply>',
      '<send_user_message_question_reply>[{"answer":"","question":"Q","questionItemId":"[\\"request_user_input_async\\",\\"m\\",0]"}]</send_user_message_question_reply>',
      '<send_user_message_question_reply>[{"answer":"Да","question":"Q","questionItemId":"bad"}]</send_user_message_question_reply>',
      '<send_user_message_question_reply>незакрытый тег',
    ];
    for (const s of samples) {
      expect(isCodexQuestionReplyText(s)).toBe(false);
      expect(parseCodexQuestionReplyText(s)).toEqual({ text: s, replies: [] });
    }
  });
});

describe('extractAsyncQuestions & stripAsyncQuestionEcho', () => {
  it('extracts structured questions only when delivery === "async"', () => {
    expect(extractAsyncQuestions({ delivery: null, questions: [{ title: 'Q?', options: ['A', 'B'] }] })).toEqual([]);
    expect(extractAsyncQuestions({ delivery: 'inline', questions: [{ title: 'Q?', options: ['A', 'B'] }] })).toEqual([]);
    expect(extractAsyncQuestions({ delivery: 'async', questions: null })).toEqual([]);
    expect(extractAsyncQuestions({ delivery: 'async', questions: [] })).toEqual([]);

    expect(
      extractAsyncQuestions({
        delivery: 'async',
        questions: [
          { title: '  Какой режим?  ', options: ['Быстрый', 'Полный', 'Быстрый', '  '] },
          { title: 'Оставь комментарий', options: null },
        ],
      }),
    ).toEqual([
      { index: 0, title: 'Какой режим?', options: ['Быстрый', 'Полный'] },
      { index: 1, title: 'Оставь комментарий' },
    ]);
  });

  it('preserves original 0-based index when an earlier entry is malformed', () => {
    expect(
      extractAsyncQuestions({
        delivery: 'async',
        questions: [{ title: '' }, { title: 'Второй вопрос?', options: ['Да'] }],
      }),
    ).toEqual([{ index: 1, title: 'Второй вопрос?', options: ['Да'] }]);
  });

  it('strips duplicated fallback title and bullet/numbered options while preserving extra intro prose', () => {
    const qs = extractAsyncQuestions({
      delivery: 'async',
      questions: [{ title: 'Запустить сборку?', options: ['Да, сейчас', 'Позже'] }],
    });

    // Exact title + bullet list → empty text, title rendered once from questions
    expect(stripAsyncQuestionEcho('Запустить сборку?\n- Да, сейчас\n- Позже', qs)).toEqual({
      text: '',
      questions: qs,
    });

    // Intro paragraph + title + numbered list → intro kept, title + list stripped
    expect(stripAsyncQuestionEcho('Изменения готовы к сборке.\n\n**Запустить сборку?**\n1. Да, сейчас\n2. Позже', qs)).toEqual({
      text: 'Изменения готовы к сборке.',
      questions: qs,
    });

    // Inline question at end of intro paragraph + option list → paragraph kept, inlineTitle=true avoids duplicate title
    expect(stripAsyncQuestionEcho('Правки проверены. Запустить сборку?\n- Да, сейчас\n- Позже', qs)).toEqual({
      text: 'Правки проверены. Запустить сборку?',
      questions: [{ ...qs[0], inlineTitle: true }],
    });

    // Unrelated earlier bullet list is preserved intact
    expect(stripAsyncQuestionEcho('Проверил файлы:\n- alpha.ts\n- beta.ts\n\nЗапустить сборку?\n- Да, сейчас\n- Позже', qs)).toEqual({
      text: 'Проверил файлы:\n- alpha.ts\n- beta.ts',
      questions: qs,
    });
  });

  it('handles multiple questions and empty text cleanly', () => {
    const qs = extractAsyncQuestions({
      delivery: 'async',
      questions: [
        { title: 'Какой браузер?', options: ['Chrome', 'Safari'] },
        { title: 'Что ещё проверить?', options: null },
      ],
    });
    expect(stripAsyncQuestionEcho('', qs)).toEqual({ text: '', questions: qs });
    expect(stripAsyncQuestionEcho('1. Какой браузер?\n- Chrome\n- Safari\n\n2. Что ещё проверить?', qs)).toEqual({
      text: '',
      questions: qs,
    });
  });
});
