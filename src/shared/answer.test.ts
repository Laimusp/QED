import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ANSWER_MAX_CHARS,
  type AnswerFile,
  answerForCard,
  answerOf,
  answerOnPrompt,
  answerOnStop,
  hasClosingLine,
  isAnswer,
  listAnswers,
  pickAnswer,
  taskAnswer,
  turnOf,
  withAnswerSection,
  writeAnswer,
} from './answer.js';
import { parseSections } from './schema.js';

const SID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';

describe('answer: whose turn (T-066, T-140)', () => {
  it('the person’s prompt and pasted text begin a work; the closing command one that does not count; envelopes of Claude Code go on', () => {
    expect(turnOf('сделай кэш')).toBe('user');
    expect(turnOf('<pasted_content id="1">\nлог\n</pasted_content id="1">\nчто тут?')).toBe('user');
    expect(turnOf('/qed-task T-002')).toBe('user');
    expect(turnOf('<task-notification>\n<task-id>a1</task-id>\n</task-notification>')).toBe('same');
    expect(turnOf('<agent-message from="x">готов</agent-message>')).toBe('same');
    expect(turnOf('<cross-session-message from="y">привет</cross-session-message>')).toBe('same');
    expect(turnOf('Another Claude session sent a message: <teammate-message teammate_id="ui" color="blue">{"type":"idle"}</teammate-message>')).toBe('same');
    expect(turnOf('/qed-done T-002')).toBe('other');
    expect(turnOf('  /done')).toBe('other');
    expect(turnOf('/done-later')).toBe('user');
  });

  it('an answer is two lines of words, or one with the closing line; a note between steps is not', () => {
    expect(isAnswer('Сделал кэш: TTL 60 с.\n- **Где:** `config.yaml`')).toBe(true);
    expect(isAnswer(`Поправил TTL на 30 с.\n\n${CLOSE}`)).toBe(true);
    expect(isAnswer('Замер тестов ещё идёт; по нему выставлю предел и продолжу.')).toBe(false);
    expect(isAnswer(`\n${CLOSE}\n`)).toBe(false);
    expect(isAnswer('Команда:\n```\nqed done\n```')).toBe(false);
  });

  it('a work keeps its longest answer: the report beats «жду агентов» before it and «дописывать нечего» after it', () => {
    const at = (m: number) => ({ at: `2026-10-25T10:0${m}:00.000Z` });
    let a = answerOnPrompt(null, SID, 'T-002', 'сделай кэш')!;
    // agents run: the waiting word is no answer
    expect(answerOnStop(a, SID, 'T-002', 'Запустил двух агентов, жду.', at(1))).toBeNull();
    expect(answerOnPrompt(a, SID, 'T-002', '<task-notification>…</task-notification>')).toBeNull();
    const report = `Сделал кэш: TTL 60 с, ключ \`cache.ttl\`.\n\n${CLOSE}`;
    a = answerOnStop(a, SID, 'T-002', report, at(2))!;
    expect(a).toMatchObject({ turn: 'user', work: { any: { text: report } }, last: { text: report, at: at(2).at } });
    // a late agent: its short word changes nothing, even with the closing line repeated
    expect(answerOnStop(a, SID, 'T-002', `Агент вернулся.\n${CLOSE}`, at(3))).toBeNull();
    // a report written while an agent still runs counts by its lines
    const work = answerOnPrompt(null, SID, 'T-002', 'ещё')!;
    expect(answerOnStop(work, SID, 'T-002', 'Победил второй вариант.\n- **Почему:** быстрее в 3 раза.', at(5))).toMatchObject({ last: { at: at(5).at } });
    expect(answerOnStop(work, SID, 'T-002', CLOSE, at(6))).toBeNull();
    // a long status while agents write code, then a shorter report with the closing line: the work's answer is the report
    const status = 'Пока не сделал: три агента пишут код.\n- **Контракт:** поле `kind` в карточке.\n- **Ядро:** `qed kind`.\n- **Доска:** пункт меню «…».';
    const short = `Вид «анализ» работает: 498 тестов зелёные.\n\n${CLOSE}`;
    const b = answerOnStop(answerOnPrompt(null, SID, 'T-002', 'делай')!, SID, 'T-002', status, at(7))!;
    expect(b.last!.text).toBe(status);
    expect(answerOnStop(b, SID, 'T-002', short, at(8))).toMatchObject({ work: { any: { text: status }, closing: { text: short } }, last: { text: short } });
    // the closing: nothing counts; the session bound to another task starts anew
    expect(answerOnStop(answerOnPrompt(a, SID, 'T-002', '/qed-done T-002'), SID, 'T-002', 'Выкладка не настроена.\n\nТебе: как выкладывать?')).toBeNull();
    expect(answerOnPrompt(a, SID, 'T-002', 'другое')).toMatchObject({ turn: 'user', work: {}, last: { text: report } });
    expect(answerOnPrompt(a, SID, 'T-003', 'другое')).toEqual({ session_id: SID, task: 'T-003', turn: 'user', work: {} });
    expect(answerOnStop(answerOnPrompt(a, SID, 'T-002', 'ещё'), SID, 'T-002', '   \n')).toBeNull();
  });

  it('T-140: the person goes on after the report — the card keeps the last result, not the first report', () => {
    const at = (m: number) => ({ at: `2026-11-01T10:${String(m).padStart(2, '0')}:00.000Z` });
    let a = answerOnPrompt(null, SID, 'T-002', 'сделай кэш')!;
    const report = `Сделал кэш: TTL 60 с.\n- **Где:** \`config.yaml\`\n\n${CLOSE}`;
    a = answerOnStop(a, SID, 'T-002', report, at(1))!;
    // not what the person wanted: they go on, Claude reworks it without the closing line
    a = answerOnPrompt(a, SID, 'T-002', 'не так: TTL должен задаваться в настройках доски')!;
    const rework = 'Перенёс TTL в настройки доски: поле «Кэш, с» в разделе «Сервер».\n- **Проверил:** 12 тестов зелёные.\n\nТебе: проверь поле в настройках.';
    a = answerOnStop(a, SID, 'T-002', rework, at(2))!;
    expect(a.last!.text).toBe(rework);
    // a note on the way is no answer: the rework stays
    a = answerOnPrompt(a, SID, 'T-002', 'ок, а тесты ещё раз прогони')!;
    expect(answerOnStop(a, SID, 'T-002', 'Прогон ещё идёт, по нему отвечу.', at(3))).toBeNull();
    const final = 'Прогнал: 1 208 тестов зелёные, поле «Кэш, с» сохраняется после перезапуска.\n- **Где:** настройки доски → «Сервер».';
    a = answerOnStop(a, SID, 'T-002', final, at(4))!;
    // «закрой задачу» by words: Claude takes the skill qed-done, its question on the way is no answer
    a = answerOnPrompt(a, SID, 'T-002', 'всё, закрой задачу')!;
    a = answerOnStop(a, SID, 'T-002', 'Выкладка не настроена.\n\nТебе: как выкладывать после «Готово»?', { ...at(5), closing: true })!;
    expect(a).toMatchObject({ turn: 'other', work: {}, last: { text: final } });
    expect(answerOnStop(a, SID, 'T-002', 'Задача закрыта: T-002 «Кэш».\n- **Решение:** …', at(6))).toBeNull();
    expect(pickAnswer([a])!.text).toBe(final);
    // the closing refused, the person goes on: that work counts again
    a = answerOnPrompt(a, SID, 'T-002', 'нет, сначала добавь сброс кэша')!;
    const more = 'Добавил кнопку «Сбросить кэш» в настройках.\n- **Проверил:** тест сброса зелёный.';
    expect(answerOnStop(a, SID, 'T-002', more, at(7))!.last!.text).toBe(more);
  });

  it('the closing line counts outside code, with markdown marks, for an analysis too', () => {
    expect(hasClosingLine(`Итог.\n\n**Тебе:** закрыть задачу — кнопка «Готово».`)).toBe(true);
    expect(hasClosingLine('Вывод: …\nТебе: заводим? Можно поправить; закрыть анализ — «Готово» или «закрой задачу».')).toBe(true);
    expect(hasClosingLine('```\nТебе: закрыть задачу\n```')).toBe(false);
    expect(hasClosingLine('Закрыть задачу нельзя: тесты красные.')).toBe(false);
  });

  it('pickAnswer: the newest work across sessions; a file before T-140 without `last` gives its closing answer', () => {
    const f = (sid: string, last?: [string, string], closing?: [string, string]): AnswerFile => ({
      session_id: sid,
      task: 'T-002',
      turn: 'user',
      ...(last ? { last: { text: last[0], at: last[1] } } : {}),
      ...(closing ? { closing: { text: closing[0], at: closing[1] } } : {}),
    });
    expect(pickAnswer([])).toBeNull();
    expect(pickAnswer([f('a', ['раньше', '2026-10-25T10:00:00.000Z']), f('b', ['позже', '2026-10-25T11:00:00.000Z'])])!.text).toBe('позже');
    // a file of the hook before T-140: its closing answer no longer beats the newer work
    const old = f('a', ['доработка после отчёта', '2026-10-25T12:00:00.000Z'], ['отчёт', '2026-10-25T11:00:00.000Z']);
    expect(pickAnswer([old])!.text).toBe('доработка после отчёта');
    expect(pickAnswer([f('b', undefined, ['отчёт', '2026-10-25T11:00:00.000Z'])])!.text).toBe('отчёт');
  });
});

describe('answer: on the card (T-066)', () => {
  it('without the closing line, headings made ###, code untouched, an open fence closed', () => {
    const text = ['# Итог', 'Сделал кэш.', '## Как пользоваться', '```md', '## не заголовок', '```', '', CLOSE].join('\n');
    expect(answerForCard(text)).toBe(['### Итог', 'Сделал кэш.', '### Как пользоваться', '```md', '## не заголовок', '```'].join('\n'));
    expect(answerForCard('Команда:\n```bash\nqed answer T-002 --stdin')).toBe('Команда:\n```bash\nqed answer T-002 --stdin\n```');
    expect(answerForCard(`\r\n${CLOSE}\r\n`)).toBe('');
  });

  it('a long answer is cut by whole lines with « …», a fence the cut leaves open closed', () => {
    const line = 'x'.repeat(99);
    const text = ['```', ...Array.from({ length: 400 }, () => line), '```'].join('\n');
    const out = answerForCard(text);
    expect(out.length).toBeLessThanOrEqual(ANSWER_MAX_CHARS + 6);
    expect(out.endsWith('``` …')).toBe(true);
    expect(out.split('\n').filter((l) => l.startsWith('```')).length).toBe(2);
  });

  it('the section goes after «Заметки», a second write replaces it, the card keeps its sections', () => {
    const body = '## Задача\nКэш.\n\n## Связи\n- связей нет\n\n## Критерии готовности\n- [ ] TTL\n\n## Заметки\n25.10.2026 10:00 — начали\n';
    const one = withAnswerSection(body, '### Итог\nСделал.\n```\n## код\n```');
    expect(parseSections(one).filter((s) => s.level === 2).map((s) => s.title)).toEqual(['Задача', 'Связи', 'Критерии готовности', 'Заметки', 'Ответ Claude']);
    expect(answerOf(one)).toBe('### Итог\nСделал.\n```\n## код\n```');
    const two = withAnswerSection(one, 'Другой ответ.');
    expect(answerOf(two)).toBe('Другой ответ.');
    expect(two.startsWith(body.trimEnd())).toBe(true);
    expect(answerOf(body)).toBeNull();
  });

  it('files: the task’s answers only, broken ones skipped; taskAnswer gives the card text', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-answer-'));
    expect(taskAnswer(root, 'T-002')).toBeNull();
    const report = { text: `Отчёт.\n${CLOSE}`, at: '2026-10-25T10:00:00.000Z' };
    writeAnswer(root, { session_id: 'a', task: 'T-002', turn: 'user', closing: report, last: report });
    writeAnswer(root, { session_id: 'b', task: 'T-003', turn: 'user', last: { text: 'чужое', at: '2026-10-25T11:00:00.000Z' } });
    fs.writeFileSync(path.join(root, '.qed', 'sessions', 'answers', 'c.json'), '{не json');
    expect(listAnswers(root, 'T-002').map((a) => a.session_id)).toEqual(['a']);
    expect(taskAnswer(root, 'T-002')).toBe('Отчёт.');
  });
});
