import { describe, expect, it } from 'vitest';
import { TASK_TEXT_MAX } from '@shared/api';
import { EDITED_ELSEWHERE, EDIT_OLD_SERVER, NBSP, editBase, editBlock, editBlockLine, editHint, editSub, editText, groupDigits, normalizeEdit, refusedLines, sameText } from './edit';

describe('what a save does, named after the agent that names tasks (T-243)', () => {
  it('Codex names it — the menu and the window say Codex; Claude — Claude', () => {
    expect(editSub('Codex')).toBe('Codex заново даст название и найдёт связи');
    expect(editHint('Codex')).toBe('После сохранения Codex заново даст задаче название и найдёт её связи.');
    expect(editSub('Claude')).toBe('Claude заново даст название и найдёт связи');
    expect(editHint('Claude')).toBe('После сохранения Claude заново даст задаче название и найдёт её связи.');
  });
});

const body = (task: string) => `## Задача\n${task}\n\n## Связи\n- связана с T-002 «Кэш ответов API» — общий кэш\n\n## Критерии готовности\n- [ ] \n\n## Заметки\n`;

describe('the text the edit window opens with', () => {
  it('the «Задача» section as the card holds it: paragraphs, ### headers, lists and code stay', () => {
    const text = 'Кэшировать ответы API на 60 с.\n\nПодробнее:\n### Почему\n- лимит запросов\n- медленный ответ\n\n```\n## не заголовок карточки\n```';
    expect(editText({ title: 'Кэшировать ответы API на 60 с', body: body(text) })).toBe(text);
  });
  it('an empty section, or no section and nothing before the first `## ` — the title', () => {
    expect(editText({ title: 'Кэш ответов API', body: body('') })).toBe('Кэш ответов API');
    expect(editText({ title: 'Кэш ответов API', body: '## Заметки\n- что-то\n' })).toBe('Кэш ответов API');
  });
  it('a card without «Задача» starts with its text: what stands before the first `## ` (what `qed edit` replaces)', () => {
    expect(editText({ title: 'Старая карточка', body: 'Старая карточка без раздела.\n\nВторой абзац.\n\n## Заметки\n- что-то\n' })).toBe('Старая карточка без раздела.\n\nВторой абзац.');
    expect(editText({ title: 'x', body: 'текст\n```\n## не раздел\n```\nещё\n## Заметки\n' })).toBe('текст\n```\n## не раздел\n```\nещё');
  });
  it('the section is found by the rules of `qed edit`, not of the board markdown: the window shows what a save replaces', () => {
    // `## Задача ##` is no «Задача» for the CLI: a new section goes on top, so the window starts from the title
    expect(editText({ title: 'Название', body: '## Задача ##\nстарый текст\n\n## Заметки\n' })).toBe('Название');
    // only ``` makes a code block for the CLI: a `## ` line inside ~~~ ends the section there
    expect(editText({ title: 'x', body: '## Задача\nтекст\n~~~\n## внутри\n~~~\nконец\n\n## Заметки\n' })).toBe('текст\n~~~');
  });
  it('HTML comments are shown as they are: the save replaces the whole text, nothing hidden may vanish with it', () => {
    expect(editText({ title: 'x', body: body('видимый текст\n<!-- подсказка шаблона -->') })).toBe('видимый текст\n<!-- подсказка шаблона -->');
  });
  it('CRLF of a card edited on Windows reads as LF', () => {
    expect(editText({ title: 'x', body: '## Задача\r\nпервая\r\nвторая\r\n\r\n## Связи\r\n' })).toBe('первая\nвторая');
  });
});

describe('what the save is made over (`base`)', () => {
  it('the text `qed edit` reads, as it is: comments stay, no title in place of an empty one', () => {
    expect(editBase({ body: body('видимый текст\n<!-- подсказка шаблона -->') })).toBe('видимый текст\n<!-- подсказка шаблона -->');
    expect(editBase({ body: body('') })).toBe('');
    expect(editBase({ body: 'Старая карточка без раздела.\n\n## Заметки\n' })).toBe('Старая карточка без раздела.');
  });
  it('step for step as `taskTextOf` reads it: `## Задача ##` is no section, `###` stays inside, CR line ends of the text before the first `## `', () => {
    expect(editBase({ body: '## Задача ##\nстарый текст\n\n## Заметки\n' })).toBe('');
    expect(editBase({ body: '## задача  \r\nтекст\r\n### Почему\r\n- так\r\n## Связи\r\n' })).toBe('текст\n### Почему\n- так');
    // a card written with bare CR: the CLI makes the line ends LF before it looks for the first `## `
    expect(editBase({ body: 'текст\r## Заметки\r' })).toBe('текст');
  });
});

describe('the same text', () => {
  it('line ends and outer whitespace aside', () => {
    expect(sameText('первая\r\nвторая\n\n', '  первая\nвторая')).toBe(true);
    expect(normalizeEdit('\r\n а\r\nб \r\n')).toBe('а\nб');
  });
  it('inner whitespace counts', () => {
    expect(sameText('первая\n\nвторая', 'первая\nвторая')).toBe(false);
    expect(sameText('а  б', 'а б')).toBe(false);
  });
});

describe('why «Сохранить» is unavailable', () => {
  const ok = { status: 'backlog' as const, linking: false, text: 'новый текст', initial: 'старый текст', stored: 'старый текст' };
  it('a changed text of a task in the queue saves', () => {
    expect(editBlock(ok)).toBeNull();
    expect(editBlockLine(editBlock(ok))).toBeNull();
  });
  it('the weightiest first: out of the queue → rewritten elsewhere → links being searched → too long → empty → unchanged', () => {
    const long = 'я'.repeat(TASK_TEXT_MAX + 1);
    expect(editBlock({ ...ok, status: 'doing', linking: true, text: long, stored: 'чужой' })).toBe('gone');
    expect(editBlock({ ...ok, status: 'done', text: '' })).toBe('gone');
    expect(editBlock({ ...ok, linking: true, text: long, stored: 'чужой' })).toBe('changed');
    expect(editBlock({ ...ok, linking: true, text: long })).toBe('linking');
    expect(editBlock({ ...ok, text: long })).toBe('long');
    expect(editBlock({ ...ok, text: ' \n ' })).toBe('empty');
    expect(editBlock({ ...ok, text: 'старый текст\r\n' })).toBe('same');
  });
  it('rewritten elsewhere while the window holds a draft over the old text: the server would refuse — whatever the draft went through', () => {
    expect(editBlock({ ...ok, stored: 'текст с другой доски' })).toBe('changed');
    // typed back to the text the window opened with: still over the old text — a save would quietly put it back
    expect(editBlock({ ...ok, text: 'старый текст', stored: 'текст с другой доски' })).toBe('changed');
    expect(editBlockLine('changed')).toBe(EDITED_ELSEWHERE);
    // the card's own text compares as unchanged; line ends and outer spaces of the card's text do not count
    expect(editBlock({ ...ok, text: 'новый текст', stored: 'новый текст', initial: 'новый текст\r\n' })).toBe('same');
  });
  it('the limit is the one the server takes, counted on what is sent (outer whitespace off)', () => {
    expect(editBlock({ ...ok, text: 'я'.repeat(TASK_TEXT_MAX) })).toBeNull();
    expect(editBlock({ ...ok, text: `\n\n${'я'.repeat(TASK_TEXT_MAX)}\n\n` })).toBeNull();
    expect(editBlock({ ...ok, text: 'я'.repeat(TASK_TEXT_MAX + 1) })).toBe('long');
  });
  it('lines only where the reason is not on the screen already', () => {
    expect(editBlockLine('gone')).toBe('Задача уже не в очереди — сохранить нельзя.');
    expect(editBlockLine('linking')).toBe('Ищу связи — сохранить можно, когда поиск закончится.');
    expect(editBlockLine('long')).toBe(`Текст длиннее 10${NBSP}000 символов — сократи его.`);
    expect(editBlockLine('empty')).toBeNull();
    expect(editBlockLine('same')).toBeNull();
  });
  it('digits grouped by threes', () => {
    expect(groupDigits(10_000)).toBe(`10${NBSP}000`);
    expect(groupDigits(999)).toBe('999');
    expect(groupDigits(1_234_567)).toBe(`1${NBSP}234${NBSP}567`);
  });
});

describe('a refused save as lines for the window', () => {
  it('409: the server lines as they are', () => {
    const lines = ['строка «## Почему»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список'];
    expect(refusedLines(409, lines[0], lines)).toEqual(lines);
  });
  it('400 / 404 / no server: the one error line', () => {
    expect(refusedLines(400, 'текст задачи пустой', [])).toEqual(['текст задачи пустой']);
    expect(refusedLines(404, 'задача T-020 не найдена', [])).toEqual(['задача T-020 не найдена']);
    expect(refusedLines(0, 'сервер недоступен (Failed to fetch)', [])).toEqual(['сервер недоступен (Failed to fetch)']);
  });
  it('a server older than the board: its line, then what to do', () => {
    expect(refusedLines(400, 'неизвестное действие «edit»', [])).toEqual(['неизвестное действие «edit»', EDIT_OLD_SERVER]);
  });
});
