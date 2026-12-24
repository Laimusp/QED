import { describe, expect, it } from 'vitest';
import type { SessionInfo } from '@shared/api';
import {
  MERGE_ACTIVE_SESSION_LABEL,
  MERGE_WAIT_SESSION_LABEL,
  RELEASE_DONE_SESSION_LABEL,
  RELEASE_WAIT_SESSION_LABEL,
  REVIEW_WAIT_LABEL,
  SESSION_STATE_LABEL,
  TASK_CLOSED_SESSION_LABEL,
} from '@shared/labels';
import { NO_SESSION_LABEL, STATE_GLYPH_LABEL } from '../icons2/state';
import { PAST_CHATS_OLD_SERVER, askText, chatTitle, filterPastChats, isChat, oneLine, pastChatName, pastChatsError, refParts, refusalText, toastParts, waitingCount, waitingRows } from './text';

describe('toastParts: a toast as its title and body', () => {
  it('the first «: » — the event or the subject first, what it is about or what happened under it', () => {
    expect(toastParts('Задача закрыта: T-002 «Кэш ответов API»')).toEqual({ title: 'Задача закрыта', body: 'T-002 «Кэш ответов API»' });
    expect(toastParts('Задача закрыта: qed · T-004 «Сравнить кэш»')).toEqual({ title: 'Задача закрыта', body: 'qed · T-004 «Сравнить кэш»' });
    expect(toastParts('T-003 «Правка»: текст изменён — Claude в открытой сессии об этом не знает')).toEqual({
      title: 'T-003 «Правка»',
      body: 'текст изменён — Claude в открытой сессии об этом не знает',
    });
    // the rest of the line keeps its own colons
    expect(toastParts('Глубина размышлений сессий не сохранена: настройки не сохранены: EACCES')).toEqual({
      title: 'Глубина размышлений сессий не сохранена',
      body: 'настройки не сохранены: EACCES',
    });
  });
  it('a colon inside «…» or (…) is a part of a name or a cause, not the end of the title', () => {
    expect(toastParts('T-002 «Кэш: ответы» · пауза: сессия не отвечает')).toEqual({ title: 'T-002 «Кэш: ответы» · пауза', body: 'сессия не отвечает' });
    expect(toastParts('T-007 «Причина «конца: да» убирает»: текст изменён')).toEqual({ title: 'T-007 «Причина «конца: да» убирает»', body: 'текст изменён' });
    expect(toastParts('config.yaml не прочитан — взяты настройки по умолчанию (YAMLParseError: bad indentation)')).toEqual({
      title: 'config.yaml не прочитан — взяты настройки по умолчанию (YAMLParseError: bad indentation)',
      body: '',
    });
    // no space after it: a time, an address, a drive
    expect(toastParts('открой http://127.0.0.1:4242 в 21:40 из C:\\repo')).toEqual({ title: 'открой http://127.0.0.1:4242 в 21:40 из C:\\repo', body: '' });
  });
  it('several lines: the server lines stay lines of the body; without a colon the first line is the title', () => {
    expect(toastParts('T-003 «Правка» · начало: зависит от T-001\nзависит от T-002\r\nзависит от T-004')).toEqual({
      title: 'T-003 «Правка» · начало',
      body: 'зависит от T-001\nзависит от T-002\nзависит от T-004',
    });
    expect(toastParts('сервер недоступен\nпроверь, что QED запущен')).toEqual({ title: 'сервер недоступен', body: 'проверь, что QED запущен' });
  });
  it('one sentence, an empty side of the colon, nothing — all of it is the title', () => {
    expect(toastParts('Эта сессия уже закрыта.')).toEqual({ title: 'Эта сессия уже закрыта.', body: '' });
    expect(toastParts('Внимание: ')).toEqual({ title: 'Внимание:', body: '' });
    expect(toastParts(': пусто')).toEqual({ title: ': пусто', body: '' });
    expect(toastParts('')).toEqual({ title: '', body: '' });
  });
});

describe('refParts: task and record numbers apart', () => {
  it('numbers standing alone; the text between them as is', () => {
    expect(refParts('T-003 «Правка» не опирается на D-2026-10-12-T000 — убирать нечего')).toEqual([
      { text: 'T-003', ref: true },
      { text: ' «Правка» не опирается на ', ref: false },
      { text: 'D-2026-10-12-T000', ref: true },
      { text: ' — убирать нечего', ref: false },
    ]);
    expect(refParts('qed · T-002 «Кэш»')).toEqual([
      { text: 'qed · ', ref: false },
      { text: 'T-002', ref: true },
      { text: ' «Кэш»', ref: false },
    ]);
  });
  it('not a number: a part of a word or of a longer one', () => {
    expect(refParts('QT-1 и T-003-копия и T-0031x')).toEqual([{ text: 'QT-1 и T-003-копия и T-0031x', ref: false }]);
    expect(refParts('')).toEqual([]);
  });
});

describe('refusalText: the task number once', () => {
  const prefix = 'T-003 «Инвалидация кэша» · отвязка записи';
  it('the server already names the task → its text as is', () => {
    expect(refusalText('T-003 «Инвалидация кэша» не опирается на D-2026-10-12-T000 — убирать нечего', 'T-003', prefix)).toBe(
      'T-003 «Инвалидация кэша» не опирается на D-2026-10-12-T000 — убирать нечего',
    );
    expect(refusalText('T-003: вид меняют только у задачи в очереди или в работе', 'T-003', prefix)).toBe('T-003: вид меняют только у задачи в очереди или в работе');
  });
  it('anything else → after the prefix; another number that starts the same is another task', () => {
    expect(refusalText('сервер недоступен (fetch failed)', 'T-003', prefix)).toBe(`${prefix}: сервер недоступен (fetch failed)`);
    expect(refusalText('T-0031 не найдена', 'T-003', prefix)).toBe(`${prefix}: T-0031 не найдена`);
    expect(refusalText('T-003-копия не найдена', 'T-003', prefix)).toBe(`${prefix}: T-003-копия не найдена`);
  });
});

describe('oneLine: markdown marks off', () => {
  it('block prefixes: heading, bullets, ordered items, quote, checkboxes', () => {
    expect(oneLine('## Итог\n- первое\n* второе\n+ третье\n1. раз\n2) два\n> цитата\n- [ ] пункт\n- [x] отмечен')).toBe(
      'Итог первое второе третье раз два цитата пункт отмечен',
    );
    expect(oneLine('  - вложенный\n>> двойная цитата\n> - **Тебе:** ответить')).toBe('вложенный двойная цитата Тебе: ответить');
    expect(oneLine('#')).toBe('');
  });

  it('emphasis, code spans, links', () => {
    expect(oneLine('**Делаем:** кэш — __60 с__')).toBe('Делаем: кэш — 60 с');
    expect(oneLine('Запустить `npm test`?')).toBe('Запустить npm test?');
    // code keeps its content: double underscores and stars inside backticks are not emphasis
    expect(oneLine('Правил `src/__init__.py` и `**/api/**`')).toBe('Правил src/__init__.py и **/api/**');
    expect(oneLine('``a ` b``')).toBe('a ` b');
    expect(oneLine('ключ `abc')).toBe('ключ abc'); // stray backtick
    expect(oneLine('см. [link.ts:42](src/context/link.ts#L42) и ![схема](a.png)')).toBe('см. link.ts:42 и схема');
  });

  it('fence and rule lines are dropped, the code text stays', () => {
    expect(oneLine('Сводка:\n```ts\nconst a = 1;\n```\n---\n***\n~~~\nдальше')).toBe('Сводка: const a = 1; дальше');
  });

  it('keeps what only looks like markup', () => {
    expect(oneLine('-5 °C, #тег, 2 * 3, snake_case, C#, 1.5 ч')).toBe('-5 °C, #тег, 2 * 3, snake_case, C#, 1.5 ч');
    expect(oneLine('Счёт 2:1 — 3-й тайм')).toBe('Счёт 2:1 — 3-й тайм');
  });

  it('ANSI, whitespace and the length limit apply after the marks are gone', () => {
    expect(oneLine('\x1b[1m**жирный**\x1b[0m\r\n\r\n  текст ')).toBe('жирный текст');
    expect(oneLine(`**${'а'.repeat(20)}**`, 10)).toBe('ааааааааа…');
    expect(oneLine(null)).toBe('');
  });
});

describe('askText', () => {
  it('drops the ask label, keeps the question', () => {
    expect(askText('Тебе: подтвердить удаление')).toBe('подтвердить удаление');
    expect(askText('Нужно от тебя: выбрать порт')).toBe('выбрать порт');
    expect(askText('нужен ответ : какой TTL?')).toBe('какой TTL?');
    expect(askText('Вопрос: оставить старый индекс?')).toBe('оставить старый индекс?');
    expect(askText('**Тебе:** `npm test` — запускать?')).toBe('npm test — запускать?');
    expect(askText('Какой TTL ставим?')).toBe('Какой TTL ставим?');
    expect(askText('Тебе бы отдохнуть?')).toBe('Тебе бы отдохнуть?'); // no colon — not a label
  });

  it('empty', () => {
    expect(askText('Тебе:')).toBe('');
    expect(askText('')).toBe('');
    expect(askText(undefined)).toBe('');
  });
});

describe('waitingRows («Ждут тебя»)', () => {
  const session = (p: Partial<SessionInfo> & Pick<SessionInfo, 'session_id' | 'state'>): SessionInfo => ({
    task: 'T-002',
    started: '2026-10-21T10:00:00+03:00',
    updated: '2026-10-21T10:00:00+03:00',
    cwd: '.',
    cols: 80,
    rows: 24,
    worktree: false,
    ...p,
  });
  const titles: Record<string, string> = { 'T-002': 'Кэш ответов API', 'T-003': 'Логи кэша' };

  it('only waiting / needs_input with a task; needs_input first, then the longest waiting', () => {
    const rows = waitingRows(
      [
        session({ session_id: 'run', state: 'running' }),
        // waits for its subagents, not for the user: Claude goes on by itself
        session({ session_id: 'agents', state: 'background', task: 'T-003', updated: '2026-10-21T09:00:00+03:00' }),
        session({ session_id: 'late', state: 'waiting', task: 'T-003', updated: '2026-10-21T10:05:00+03:00', last_ask: 'Тебе: подтвердить удаление' }),
        session({ session_id: 'early', state: 'waiting', updated: '2026-10-21T10:01:00+03:00' }),
        session({ session_id: 'ask', state: 'needs_input', task: 'T-009', updated: '2026-10-21T10:09:00+03:00' }),
        session({ session_id: 'free', state: 'waiting', task: null }),
        session({ session_id: 'gone', state: 'ended' }),
        session({ session_id: 'dead', state: 'crashed' }),
      ],
      (id) => titles[id],
    );
    expect(rows).toEqual([
      { session: 'ask', task: 'T-009', state: 'needs_input', ref: 'T-009', ask: SESSION_STATE_LABEL.needs_input },
      { session: 'early', task: 'T-002', state: 'waiting', ref: 'T-002 «Кэш ответов API»', ask: SESSION_STATE_LABEL.waiting },
      { session: 'late', task: 'T-003', state: 'waiting', ref: 'T-003 «Логи кэша»', ask: 'подтвердить удаление' },
    ]);
  });

  it('a timestamp offset does not break the order; an empty list stays empty', () => {
    const rows = waitingRows(
      [
        session({ session_id: 'b', state: 'waiting', updated: '2026-10-21T10:00:00+03:00' }), // 07:00Z
        session({ session_id: 'a', state: 'waiting', updated: '2026-10-21T08:30:00+00:00' }), // 08:30Z
      ],
      () => undefined,
    );
    expect(rows.map((r) => r.session)).toEqual(['b', 'a']);
    expect(waitingRows([], () => undefined)).toEqual([]);
  });

  it('a chat opened from the board waits too — «Чат 21:40»; a session without a task from outside QED does not', () => {
    const started = new Date(2026, 9, 21, 21, 40).toISOString();
    const now = new Date(2026, 9, 21, 22, 0).getTime();
    const rows = waitingRows(
      [
        session({ session_id: 'chat', state: 'waiting', task: null, chat: true, started, last_ask: 'Вопрос: что ещё посмотреть?' }),
        session({ session_id: 'outside', state: 'waiting', task: null }),
        // `/qed-task` typed in a chat tied it to the task: it is that task's session now
        session({ session_id: 'took', state: 'needs_input', task: 'T-003', chat: true }),
      ],
      (id) => titles[id],
      now,
    );
    expect(rows).toEqual([
      { session: 'took', task: 'T-003', state: 'needs_input', ref: 'T-003 «Логи кэша»', ask: SESSION_STATE_LABEL.needs_input },
      { session: 'chat', task: null, state: 'waiting', ref: 'Чат 21:40', ask: 'что ещё посмотреть?' },
    ]);
  });

  it('waitingCount — the same N as the rows: the header and the number on the taskbar button never disagree', () => {
    const all = [
      session({ session_id: 'run', state: 'running' }),
      session({ session_id: 'agents', state: 'background' }),
      session({ session_id: 'w', state: 'waiting' }),
      session({ session_id: 'ask', state: 'needs_input', task: 'T-003' }),
      session({ session_id: 'chat', state: 'waiting', task: null, chat: true }),
      session({ session_id: 'outside', state: 'needs_input', task: null }),
      session({ session_id: 'gone', state: 'ended' }),
    ];
    expect(waitingCount(all)).toBe(3);
    expect(waitingCount(all)).toBe(waitingRows(all, (id) => titles[id]).length);
    expect(waitingCount([])).toBe(0);
  });
});

describe('chat without a task', () => {
  it('isChat: the board’s chat — not a task session, not a session from outside QED', () => {
    expect(isChat({ task: null, chat: true })).toBe(true);
    expect(isChat({ task: 'T-002', chat: true })).toBe(false);
    expect(isChat({ task: null })).toBe(false);
    expect(isChat({ task: null, chat: false })).toBe(false);
    expect(isChat(undefined)).toBe(false);
  });

  it('chatTitle: «Чат» and the local time it was opened; another day adds the date', () => {
    const now = new Date(2026, 9, 22, 9, 5).getTime();
    expect(chatTitle({ started: new Date(2026, 9, 22, 8, 7).toISOString() }, now)).toBe('Чат 08:07');
    expect(chatTitle({ started: new Date(2026, 9, 21, 23, 59).toISOString() }, now)).toBe('Чат 21.10 23:59');
    expect(chatTitle({ started: 'не время' }, now)).toBe('Чат');
  });

  it('«Прошлые чаты»: a row is named by Claude Code’s name, else «Чат 21:40»; the search wants every word, any case', () => {
    const now = new Date(2026, 9, 22, 9, 5).getTime();
    const started = new Date(2026, 9, 22, 8, 7).toISOString();
    expect(pastChatName({ title: 'Устройство сервера', started }, now)).toBe('Устройство сервера');
    expect(pastChatName({ title: '', started }, now)).toBe('Чат 08:07');
    const chats = [
      { title: 'Почему падает сборка на Windows', started },
      { title: 'Свайпы и кнопки на телефоне', started },
      { title: '', started },
    ];
    expect(filterPastChats(chats, '  ')).toEqual(chats);
    expect(filterPastChats(chats, 'WINDOWS сборка')).toEqual([chats[0]]);
    expect(filterPastChats(chats, 'телефон кнопки')).toEqual([chats[1]]);
    expect(filterPastChats(chats, 'чат')).toEqual([chats[2]]);
    expect(filterPastChats(chats, 'кэш')).toEqual([]);
  });

  it('«Прошлые чаты» not loaded: a server without the route says to restart QED, any other refusal keeps its words', () => {
    expect(pastChatsError(404, 'маршрут GET /api/chats не найден')).toBe(PAST_CHATS_OLD_SERVER);
    expect(pastChatsError(404, 'проект не открыт')).toBe('Список чатов не загрузился: проект не открыт');
    expect(pastChatsError(500, 'маршрут сломан')).toBe('Список чатов не загрузился: маршрут сломан');
    expect(pastChatsError(null, 'Failed to fetch')).toBe('Список чатов не загрузился: Failed to fetch');
  });

  it('chatTitle: the name Claude Code gave the chat wins over the time (T-060), a long one cut', () => {
    const now = new Date(2026, 9, 22, 9, 5).getTime();
    expect(chatTitle({ started: new Date(2026, 9, 22, 8, 7).toISOString(), chat_title: 'Устройство сервера' }, now)).toBe('Чат «Устройство сервера»');
    expect(chatTitle({ started: '', chat_title: 'слово '.repeat(20) }, now)).toMatch(/^Чат «.{1,47}…»$/);
    expect(chatTitle({ started: new Date(2026, 9, 22, 8, 7).toISOString(), chat_title: '' }, now)).toBe('Чат 08:07');
  });
});

describe('IcState tooltips', () => {
  it('are SESSION_STATE_LABEL plus review, merge, merging, release, released and closed labels word for word (icons2 keeps a copy to stay dependency-free)', () => {
    expect(STATE_GLYPH_LABEL).toEqual({
      ...SESSION_STATE_LABEL,
      review: REVIEW_WAIT_LABEL,
      merge: MERGE_WAIT_SESSION_LABEL,
      merging: MERGE_ACTIVE_SESSION_LABEL,
      release: RELEASE_WAIT_SESSION_LABEL,
      released: RELEASE_DONE_SESSION_LABEL,
      closed: TASK_CLOSED_SESSION_LABEL,
    });
    expect(NO_SESSION_LABEL).toBe('нет сессии');
  });
});

describe('«Ждут тебя» без ждущих второе мнение (T-180)', () => {
  const base = { started: '2026-11-03T20:00:00Z', updated: '2026-11-03T20:00:00Z', cwd: '', cols: 1, rows: 1, worktree: false };
  const review = { task: 'T-004', status: 'running' as const, round: 1, kind: 'code' as const, started: '', snapshot: '', base: '', helpers: [] };
  it('сессия ждёт только второе мнение — не в счёте и не в строках; вопрос и разрешение — в них', () => {
    const sessions: SessionInfo[] = [
      { ...base, session_id: 'a', task: 'T-004', state: 'waiting', last_ask: 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».' },
      { ...base, session_id: 'b', task: 'T-005', state: 'waiting' },
    ];
    const reviews = new Map([['T-004', review]]);
    expect(waitingCount(sessions, [], reviews)).toBe(1);
    expect(waitingRows(sessions, () => undefined, undefined, [], reviews).map((r) => r.session)).toEqual(['b']);
    // without the reviews (a server older than T-072) — as before
    expect(waitingCount(sessions)).toBe(2);
    const awayOne = { ...base, session_id: 'c', task: 'T-004', state: 'waiting' as const, repo: 'C:/b', repo_name: 'b', title: '', review };
    expect(waitingCount([], [awayOne])).toBe(0);
    expect(waitingCount([], [{ ...awayOne, state: 'needs_input' }])).toBe(1);
  });
});

describe('«Ждут тебя» без ожидания слияния и выкладки (T-365)', () => {
  const base = { started: '2026-12-23T14:00:00Z', updated: '2026-12-23T14:00:00Z', cwd: '', cols: 1, rows: 1, worktree: false };
  const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
  it('очередь слияния и активная выкладка не попадают в счёт и строки; вопрос, разрешение, препятствие и сбой — попадают', () => {
    const sessions: SessionInfo[] = [
      { ...base, session_id: 'm1', task: 'T-010', state: 'waiting', last_ask: CLOSE },
      { ...base, session_id: 'r1', task: 'T-011', state: 'waiting' },
      { ...base, session_id: 'q1', task: 'T-012', state: 'waiting', last_ask: 'Тебе: оставить старое имя?' },
      { ...base, session_id: 'b1', task: 'T-013', state: 'waiting' },
      { ...base, session_id: 'f1', task: 'T-014', state: 'waiting' },
    ];
    const holds = {
      tasks: new Map([
        ['T-010', { status: 'done' as const, merge: 'waiting' as const }],
        ['T-011', { status: 'done' as const, merge: 'none' as const }],
        ['T-012', { status: 'done' as const, merge: 'waiting' as const }],
        ['T-013', { status: 'done' as const, merge: 'waiting' as const }],
        ['T-014', { status: 'done' as const, merge: 'none' as const }],
      ]),
      mergeWaits: new Map([['T-013', { task: 'T-013', reason: 'dirty', message: 'незакоммиченные правки' }]]),
      releases: new Map([
        ['T-011', { task: 'T-011', status: 'running' as const, started: '', base: 'a', head: 'b' }],
        ['T-014', { task: 'T-014', status: 'failed' as const, started: '', base: 'a', head: 'b', reason: 'ошибка выкладки' }],
      ]),
    };
    expect(waitingCount(sessions, [], undefined, holds)).toBe(3);
    expect(waitingRows(sessions, () => undefined, undefined, [], undefined, holds).map((r) => r.session)).toEqual(['q1', 'b1', 'f1']);

    // away sessions carry their own merge/release state
    const awayMerge = { ...base, session_id: 'am', task: 'T-020', state: 'waiting' as const, repo: 'C:/b', repo_name: 'b', title: 'Слияние', task_status: 'done' as const, merge: 'waiting' as const };
    const awayRel = {
      ...base,
      session_id: 'ar',
      task: 'T-021',
      state: 'waiting' as const,
      repo: 'C:/b',
      repo_name: 'b',
      title: 'Выкладка',
      task_status: 'done' as const,
      release: { task: 'T-021', status: 'running' as const, started: '', base: 'a', head: 'b' },
    };
    const awayBlocked = { ...awayMerge, session_id: 'ab', merge_wait: { task: 'T-020', reason: 'trust', message: 'нужно подтвердить сборку' } };
    expect(waitingCount([], [awayMerge, awayRel])).toBe(0);
    expect(waitingCount([], [awayMerge, awayRel, awayBlocked])).toBe(1);
    expect(waitingRows([], () => undefined, undefined, [awayMerge, awayRel, awayBlocked]).map((r) => r.session)).toEqual(['ab']);
    expect(waitingCount([], [{ ...awayMerge, state: 'needs_input' }])).toBe(1);
  });
});
