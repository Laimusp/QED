import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DONE_MARKER_RE,
  LIMITS,
  MONITOR_LIFETIME_MS,
  SECTION,
  awaitedWork,
  backgroundEntries,
  backgroundKinds,
  backgroundSeen,
  canTransition,
  claimsDone,
  extractAsk,
  isTaskNotification,
  opensForever,
  findSection,
  nonEmptyLines,
  parseEvidence,
  parseFrontmatter,
  parseSections,
  serializeFrontmatter,
  stopAsk,
  stopFailureState,
  stopState,
} from './schema.js';
import {
  BACKGROUND_SERVER,
  BACKGROUND_WAKEUP,
  BACKGROUND_WATCH,
  CONFIDENCE_LABEL,
  RECORD_STATUS_LABEL,
  SESSION_STATE_LABEL,
  apiErrorText,
  backgroundLabel,
  resetTimeText,
  sessionStateLabel,
  TASK_ACTION_LABEL,
  TASK_COLUMN_LABEL,
  TASK_STATUS_LABEL,
  endReasonLabel,
  plural,
  shorten,
  taskRef,
} from './labels.js';
import {
  addTaskImages,
  ensureLayout,
  imagesDir,
  listRecords,
  listTaskImages,
  taskImageFiles,
  listTasks,
  loadConfig,
  newTask,
  nextRecordId,
  parseRecordFile,
  readTask,
  setTaskStatus,
  writeFileAtomic,
  writeTask,
} from './store.js';
import {
  commit,
  gitOk,
  headHash,
  diffNames,
  findCommitByMessage,
  git,
  initTestRepo,
  isDirty,
  isRepo,
  lastCommitTouching,
  mergeBranch,
  refusedRepo,
  trustableRepo,
  unlinkWorktreeLinks,
  worktreeAdd,
  worktreeRemove,
} from './git.js';

import { makeTempDir } from '../../test/helpers/temp.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '../../fixtures');
const FIX_REPO = path.join(FIXTURES, 'repo');

function tmpDir(prefix = 'qed-test-'): string {
  return makeTempDir(prefix);
}

describe('labels', () => {
  it('no label claims the task is closed (Stop hook markers)', () => {
    const all = [TASK_STATUS_LABEL, RECORD_STATUS_LABEL, SESSION_STATE_LABEL, CONFIDENCE_LABEL, TASK_ACTION_LABEL].flatMap((m) => Object.values(m));
    for (const l of all) expect(claimsDone(l), l).toBe(false);
    expect(endReasonLabel('session-end')).not.toMatch(DONE_MARKER_RE);
    // the board column «Готово» is UI-only and never printed by the CLI
    expect(TASK_COLUMN_LABEL.done).toBe('Готово');
  });

  it('end reasons in plain words', () => {
    expect(endReasonLabel('exit 1')).toBe('код выхода 1');
    expect(endReasonLabel('killed (exit 137)')).toBe('остановлена вручную, код выхода 137');
    expect(endReasonLabel('clear')).toBe('очищена командой /clear');
    expect(endReasonLabel('spawn ENOENT')).toBe('spawn ENOENT');
    expect(endReasonLabel(undefined)).toBe('');
  });

  it('shorten / taskRef / plural', () => {
    expect(shorten('кэш   ответов\nAPI', 80)).toBe('кэш ответов API');
    expect(shorten('один два три четыре пять', 12)).toBe('один два…');
    expect(shorten('a'.repeat(20), 10)).toBe(`${'a'.repeat(9)}…`);
    expect(taskRef('T-002', 'Кэш ответов API')).toBe('T-002 «Кэш ответов API»');
    expect(taskRef('T-002', '')).toBe('T-002');
    expect(taskRef('T-002', 'очень длинное название задачи про кэш', 20)).toBe('T-002 «очень длинное…»');
    expect([1, 2, 5, 11, 21, 104].map((n) => plural(n, ['решение', 'решения', 'решений']))).toEqual([
      'решение',
      'решения',
      'решений',
      'решений',
      'решение',
      'решения',
    ]);
  });
});

describe('extractAsk', () => {
  it('takes the «Тебе:» line of a «Суть»-style answer, markdown stripped', () => {
    const msg = '✅ Алерты снова идут.\n**Тебе:** выбрать — автообновление или напоминание.\n- **Причина:** токен истёк';
    expect(extractAsk(msg)).toBe('Тебе: выбрать — автообновление или напоминание.');
  });

  it('bare label takes the next line', () => {
    expect(extractAsk('Готов план.\n**Тебе:**\n1. запусти `npm test`\n2. скажи итог')).toBe('Тебе: запусти npm test');
  });

  it('else the last question; nothing → undefined; code blocks skipped', () => {
    expect(extractAsk('Прочитал карточку.\nКакой кэш берём?\nДеталь без вопроса.\nЗапускать qed done?')).toBe('Запускать qed done?');
    expect(extractAsk('Тесты зелёные, коммит сделан.')).toBeUndefined();
    expect(extractAsk('```\nwhat?\n```\nИтог без вопроса.')).toBeUndefined();
    expect(extractAsk(`Нужно от тебя: ${'очень '.repeat(60)}`)!.length).toBeLessThanOrEqual(LIMITS.askChars);
  });

  it('T-077: a label that says there is nothing to do asks nothing — nor does a «?» above it', () => {
    // endings of real turns while waiting for background commands
    expect(extractAsk('Итог будет к ~13:20.\n\nТебе: пока ничего.')).toBeUndefined();
    expect(extractAsk('Ответ — через ~14 мин.\n\n**Тебе:** пока ничего, допишу итог сам.')).toBeUndefined();
    expect(extractAsk('Это решает, даёт ли веб 36 товаров или 8?\n- **Тебе:** ничего не нужно — жду прогон.')).toBeUndefined();
    expect(extractAsk('Тебе: —')).toBeUndefined();
    expect(extractAsk('Тебе: нет.')).toBeUndefined();
    expect(extractAsk('Тебе:\nничего, жду тесты')).toBeUndefined();
    // a question stays one; a later label that asks wins
    expect(extractAsk('Тебе: ничего, если начну без анализа?')).toBe('Тебе: ничего, если начну без анализа?');
    expect(extractAsk('Тебе: нет возражений?')).toBe('Тебе: нет возражений?');
    expect(extractAsk('Тебе: пока ничего.\nНужен ответ: какой порт ставим?')).toBe('Нужен ответ: какой порт ставим?');
    expect(extractAsk('Тебе: нечто важное — проверь отчёт')).toBe('Тебе: нечто важное — проверь отчёт');
  });

  it('T-132: the offer to close the task asks nothing while work Claude waits for runs — and asks at the end of the work', () => {
    const offers = [
      'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».',
      'Тебе: закрыть задачу — кнопка «Готово» или «закрой задачу»; иначе держу открытой, как просил.',
      '**Тебе:** закрыть анализ — кнопка «Готово» на карточке или фраза «закрой задачу».',
      'Тебе: закрой задачу кнопкой «Готово», когда проверишь.',
      'Тебе: закрыть вручную — кнопка «Готово».',
      'Тебе:\nзакрыть задачу — кнопка «Готово».',
    ];
    for (const m of offers) {
      expect(extractAsk(`Жду субагента.\n\n${m}`, { waitsForWork: true }), m).toBeUndefined();
      expect(extractAsk(`Жду субагента.\n\n${m}`), m).toBeDefined();
    }
    // a question about closing, or another call next to the offer, still calls
    expect(extractAsk('Тебе: закрыть задачу или доделать тесты?', { waitsForWork: true })).toBe('Тебе: закрыть задачу или доделать тесты?');
    expect(extractAsk('Тебе: закрыть задачу — кнопка «Готово».\nНужен ответ: какой порт ставим?', { waitsForWork: true })).toBe('Нужен ответ: какой порт ставим?');
    expect(extractAsk('Тебе: заводим? Можно поправить; закрыть анализ — «Готово» или «закрой задачу».', { waitsForWork: true })).toBe(
      'Тебе: заводим? Можно поправить; закрыть анализ — «Готово» или «закрой задачу».',
    );
    expect(extractAsk('Тебе: закрытие обсудим потом — проверь отчёт', { waitsForWork: true })).toBe('Тебе: закрытие обсудим потом — проверь отчёт');
    // the offer is the only label: a «?» line above is no question either
    expect(extractAsk('Готов замер?\nТебе: закрыть задачу — кнопка «Готово».', { waitsForWork: true })).toBeUndefined();
  });
});

describe('a turn cut by an API error (StopFailure, T-100)', () => {
  it('the limit stops Claude until the reset; any other error waits for the user', () => {
    expect(stopFailureState({ error: 'rate_limit' })).toBe('limit');
    for (const error of ['overloaded', 'authentication_failed', 'billing_error', 'server_error', 'max_output_tokens', 'unknown', undefined]) expect(stopFailureState({ error })).toBe('waiting');
    expect(SESSION_STATE_LABEL.limit).toBe('кончился лимит');
  });

  it('the reset as Claude Code writes it — in Russian: 24-hour clock, no zone, Russian month and weekday', () => {
    expect(resetTimeText('6:20pm (Europe/Moscow)')).toBe('18:20');
    expect(resetTimeText('4am (Europe/Moscow)')).toBe('04:00');
    expect(resetTimeText('12pm')).toBe('12:00');
    expect(resetTimeText('12:30am (America/Argentina/Buenos_Aires)')).toBe('00:30');
    expect(resetTimeText('Nov 1, 12am (Europe/Moscow)')).toBe('1 ноя, 00:00');
    expect(resetTimeText('Sun 9am')).toBe('вс 09:00');
    expect(resetTimeText('in 3 hours')).toBe('in 3 hours');
  });

  it('the error in Russian: the limit says which and when it resets; the rest — «Ошибка Claude Code: …»', () => {
    expect(apiErrorText("You've hit your session limit · resets 6:20pm (Europe/Moscow)")).toBe('Claude Code: кончился лимит на 5 часов, сброс в 18:20');
    expect(apiErrorText("You've hit your weekly limit · resets Oct 18, 12am (Europe/Moscow)")).toBe('Claude Code: кончился недельный лимит, сброс — 18 окт, 00:00');
    expect(apiErrorText("You've hit your Opus limit · resets 9pm")).toBe('Claude Code: кончился лимит Opus, сброс в 21:00');
    expect(apiErrorText("You've hit your session limit")).toBe('Claude Code: кончился лимит на 5 часов');
    expect(apiErrorText('API Error: Rate limit reached')).toBe('Ошибка Claude Code: Anthropic ограничил частоту запросов');
    expect(apiErrorText('Please run /login · API Error: 403 Request not allowed')).toBe('Ошибка Claude Code: вход не действует — набери /login');
    expect(apiErrorText('')).toBe('Ошибка Claude Code: нет ответа');
  });
});

describe('stopState', () => {
  // the shape Claude Code 2.1.308 sends: a subagent and a background shell command still running
  const stop = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    ...(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'hooks', 'stop-background.json'), 'utf8')) as Record<string, unknown>),
    ...patch,
  });

  it('background work still running and no question → background', () => {
    expect(awaitedWork(stop())).toEqual(['subagent', 'shell']);
    expect(stopState(stop())).toBe('background');
    expect(stopState({ background_tasks: [{ id: 'a', type: 'subagent', status: 'running' }] })).toBe('background');
  });

  it('T-209: a question asked while work Claude waits for runs does not call — the session waits for the work, the question stays', () => {
    // real-world turn shape: a subagent sent on, and a real question in the same message
    const msg = 'Запустил субагента, который ночью делал быстрый проход.\n\n**Тебе:** выкладываю исправления полноты сейчас? Это закрывает ложные снятия товаров с наличия. Рекомендую.';
    const agent = { id: 'a07b', type: 'subagent', status: 'running', agent_type: 'general-purpose' };
    expect(stopState({ background_tasks: [agent], last_assistant_message: msg })).toBe('background');
    expect(stopAsk({ background_tasks: [agent], last_assistant_message: msg })).toMatch(/^Тебе: выкладываю исправления полноты сейчас\?/);
    expect(stopState(stop({ last_assistant_message: 'Субагенты ещё работают. Какой порт ставим?' }))).toBe('background');
    // nothing left to wait for, or just a server left running for the user to check: the question calls
    expect(stopState({ background_tasks: [], last_assistant_message: msg })).toBe('waiting');
    const server = { id: 's', type: 'shell', status: 'running', command: 'npm run dev' };
    expect(stopState({ background_tasks: [server], last_assistant_message: 'Сервер поднят на 5173.\nТебе: открой доску и проверь карточку.' })).toBe('waiting');
  });

  it('T-132: the offer to close the task is no question while an agent runs; without background work it is', () => {
    const msg = 'Жду фоновый субагент.\n\nТебе: закрыть задачу — кнопка «Готово» или «закрой задачу»; иначе держу открытой, как просил.';
    const fork = { id: 'a84b', type: 'subagent', status: 'running', agent_type: 'fork' };
    expect(stopState({ background_tasks: [fork], last_assistant_message: msg })).toBe('background');
    expect(stopAsk({ background_tasks: [fork], last_assistant_message: msg })).toBeUndefined();
    expect(stopState({ background_tasks: [], last_assistant_message: msg })).toBe('waiting');
    expect(stopAsk({ background_tasks: [], last_assistant_message: msg })).toMatch(/^Тебе: закрыть задачу/);
    // a server left running is no wait: the offer calls, as at the end of any work
    const server = { id: 'b1', type: 'shell', status: 'running', command: 'npm run dev' };
    expect(stopState({ background_tasks: [server], last_assistant_message: msg })).toBe('waiting');
    expect(stopAsk({ last_assistant_message: 42 })).toBeUndefined();
  });

  it('nothing in the background, no list (older Claude Code) or a broken one → waiting', () => {
    expect(stopState(stop({ background_tasks: [] }))).toBe('waiting');
    expect(stopState(stop({ background_tasks: undefined }))).toBe('waiting');
    expect(stopState(stop({ background_tasks: 'subagent' }))).toBe('waiting');
    expect(backgroundKinds({ background_tasks: [null, 1, 'x'], session_crons: 'x' })).toEqual([]);
    expect(stopState({})).toBe('waiting');
  });

  it('kinds of the work', () => {
    expect(backgroundKinds(stop())).toEqual(['subagent', 'shell']);
    expect(backgroundKinds({ background_tasks: [{ id: 'x' }, { type: 'MCP task' }] })).toEqual(['unknown', 'MCP task']);
  });

  it('T-077: a background command Claude waits for — tests, a run on a server — is a wait, not a call', () => {
    const tests = { background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'npm test' }], last_assistant_message: 'Тесты идут в фоне, жду итог.' };
    expect(stopState(tests)).toBe('background');
    // real-world turn shape: an ssh loop that waits for a mark on the server, and a monitor of its log
    const remote = {
      background_tasks: [
        { id: 'b2', type: 'shell', status: 'running', description: 'Wait for B3 to finish', command: `ssh -o BatchMode=yes root@203.0.113.7 'cd /root/webload; until grep -q "END B3" windows.log; do sleep 15; done; tail -1 windows.log'` },
        { id: 'b3', type: 'monitor', status: 'running', description: 'ступени нагрузки' },
      ],
      last_assistant_message: 'Жду конец B3 (09:43).',
    };
    expect(awaitedWork(remote)).toEqual(['shell', 'monitor']);
    expect(stopState(remote)).toBe('background');
  });

  it('T-077: a command that never ends by itself (a dev server) is no wait: alone it leaves Claude waiting for the user', () => {
    const forever = ['npm run dev', 'npm run dev:ui', 'pnpm dev', 'yarn start', 'npm run test:watch', 'npx vite', 'vite --port 5173', 'node dist/cli.js serve --port 4399', 'qed serve', 'python -m http.server 8000', 'uvicorn app:app --reload', 'tail -f server.log', 'docker compose up', 'tsc -w', 'ssh -N -L 5432:localhost:5432 db'];
    for (const command of forever) expect(opensForever(command), command).toBe(true);
    const ends = ['npm test', 'npx vitest run', 'npm run build', 'npx vite build', 'docker compose up -d', 'ssh host "until grep -q END log; do sleep 5; done"', 'python bench.py --minutes 90', 'git log -5', 'npm run devtools-check'];
    for (const command of ends) expect(opensForever(command), command).toBe(false);
    const server = { id: 's', type: 'shell', status: 'running', command: 'npm run dev' };
    expect(backgroundKinds({ background_tasks: [server] })).toEqual([BACKGROUND_SERVER]);
    expect(awaitedWork({ background_tasks: [server] })).toEqual([]);
    expect(stopState({ background_tasks: [server], last_assistant_message: 'Поднял сервер на 5173.' })).toBe('waiting');
    // a server and the tests run against it: Claude waits for the tests
    expect(awaitedWork({ background_tasks: [server, { id: 't', type: 'shell', command: 'npm test' }] })).toEqual(['shell']);
  });

  // the subscription Claude Code 2.1.319 keeps to a page published with the Artifact tool, as every Stop lists it
  // («ждёт фоновую команду» for a day, no question called)
  const watch = { id: 's7k2m9q4x', type: 'monitor', status: 'running', description: 'live updates for artifact https://example.invalid/code/artifact/0b1c2d (watch)' };
  const ASK = 'Тебе: 4 вопроса, мои рекомендации — «да» в первых трёх: проходить полным проходом только новые пары?';

  it('T-215: a subscription to a published Artifact page is no wait: alone it leaves Claude waiting for the user, the question calls', () => {
    expect(backgroundKinds({ background_tasks: [watch] })).toEqual([BACKGROUND_WATCH]);
    expect(awaitedWork({ background_tasks: [watch] })).toEqual([]);
    expect(stopState({ background_tasks: [watch], last_assistant_message: `Итог в разборе.\n\n${ASK}` })).toBe('waiting');
    expect(stopAsk({ background_tasks: [watch], last_assistant_message: `Итог в разборе.\n\n${ASK}` })).toBe(ASK);
    // the offer to close the task at the end of the work calls, as without the page
    const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';
    expect(stopAsk({ background_tasks: [watch], last_assistant_message: CLOSE })).toBe(CLOSE);
    for (const description of ['presence on artifact https://example.invalid/code/artifact/0b1c2d', 'artifact comment thread c-41', '  Live updates for artifact x'])
      expect(backgroundKinds({ background_tasks: [{ ...watch, description }] }), description).toEqual([BACKGROUND_WATCH]);
    // next to a subagent Claude waits for the subagent, not for the page
    const agent = { id: 'a07b', type: 'subagent', status: 'running' };
    expect(awaitedWork({ background_tasks: [watch, agent] })).toEqual(['subagent']);
    expect(stopState({ background_tasks: [watch, agent], last_assistant_message: ASK })).toBe('background');
    // an MCP server's monitor and a command whose description mentions a page stay what they are
    expect(backgroundKinds({ background_tasks: [{ ...watch, server: 'claude-artifacts' }, { ...watch, id: 'b1', type: 'shell', command: 'npm test' }] })).toEqual(['monitor', 'shell']);
  });

  it('T-215: a monitor listed for longer than any monitor of Claude lives is a subscription: no wait; a command or an agent keeps its wait however long', () => {
    const now = Date.parse('2026-11-09T20:00:00Z');
    const ago = (ms: number) => new Date(now - ms).toISOString();
    // a WebSocket monitor of Claude's (the Monitor tool, `ws`) — its description is Claude's own words
    const ws = { id: 's1', type: 'monitor', status: 'running', description: 'deploy events' };
    const at = (seen: Record<string, string>) => stopState({ background_tasks: [ws], last_assistant_message: ASK }, seen, now);
    expect(at({})).toBe('background');
    expect(at({ s1: ago(30 * 60_000) })).toBe('background');
    expect(at({ s1: ago(MONITOR_LIFETIME_MS - 1000) })).toBe('background');
    expect(at({ s1: ago(MONITOR_LIFETIME_MS + 1000) })).toBe('waiting');
    expect(stopAsk({ background_tasks: [ws], last_assistant_message: ASK }, { s1: ago(2 * 3600_000) }, now)).toBe(ASK);
    // another entry's age or a broken time tells nothing about this one
    expect(at({ s2: ago(5 * 3600_000) })).toBe('background');
    expect(at({ s1: 'вчера' })).toBe('background');
    // an MCP monitor, a run, a subagent work for hours: Claude waits for them (T-077, T-209)
    const long = { s1: ago(9 * 3600_000), m1: ago(9 * 3600_000), b1: ago(9 * 3600_000), a1: ago(9 * 3600_000) };
    const others = [
      { id: 'm1', type: 'monitor', status: 'running', description: 'events', server: 'some-mcp' },
      { id: 'b1', type: 'shell', status: 'running', command: 'python bench.py --minutes 150' },
      { id: 'a1', type: 'subagent', status: 'running' },
    ];
    expect(awaitedWork({ background_tasks: [ws, ...others] }, long, now)).toEqual(['monitor', 'shell', 'subagent']);
  });

  it('T-215: the entries of a Stop for the session file — what Claude Code listed, since when, what QED made of it', () => {
    const now = Date.parse('2026-11-09T20:00:00Z');
    const iso = (ms: number) => new Date(ms).toISOString();
    const ws = { id: 's1', type: 'monitor', status: 'running', description: 'deploy events' };
    const run = { id: 'b1', type: 'shell', status: 'running', description: 'Прогон', command: 'x'.repeat(500) };
    const first = backgroundEntries({ background_tasks: [watch, ws, run, { type: 'shell', command: 'без id' }, null] }, undefined, now);
    expect(first).toEqual([
      { id: watch.id, type: 'monitor', status: 'running', description: watch.description, seen: iso(now), kind: BACKGROUND_WATCH },
      { id: 's1', type: 'monitor', status: 'running', description: 'deploy events', seen: iso(now), kind: 'monitor' },
      { id: 'b1', type: 'shell', status: 'running', command: expect.stringMatching(/^x{100,}…$/), description: 'Прогон', seen: iso(now), kind: 'shell' },
    ]);
    expect(first[2].command!.length).toBeLessThanOrEqual(LIMITS.backgroundTextChars);
    // a Stop two hours later: the ones still listed keep when they were first listed; a new one starts now
    const later = now + 2 * 3600_000;
    const next = backgroundEntries({ background_tasks: [ws, { id: 'a1', type: 'subagent', status: 'running', server: 'x' }] }, first, later);
    expect(next.map((e) => [e.id, e.seen, e.kind])).toEqual([
      ['s1', iso(now), BACKGROUND_WATCH],
      ['a1', iso(later), 'subagent'],
    ]);
    expect(backgroundSeen(next)).toEqual({ s1: iso(now), a1: iso(later) });
    expect(backgroundSeen([null, { id: 's1' }, { seen: iso(now) }, { id: 7, seen: 'x' }])).toEqual({});
    expect(backgroundSeen('broken')).toEqual({});
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `b${i}`, type: 'shell', command: 'npm test' }));
    expect(backgroundEntries({ background_tasks: many }, undefined, now)).toHaveLength(LIMITS.backgroundEntries);
    expect(backgroundEntries({}, first, now)).toEqual([]);
  });

  it('T-077: a wakeup Claude scheduled (ScheduleWakeup, /loop) is a wait too', () => {
    const crons = { background_tasks: [], session_crons: [{ id: 'c1', schedule: '7 13 26 10 *', recurring: false, prompt: 'проверь CI' }] };
    expect(backgroundKinds(crons)).toEqual([BACKGROUND_WAKEUP]);
    expect(stopState({ ...crons, last_assistant_message: 'Проверю CI через 10 минут.' })).toBe('background');
  });

  it('T-077: the board says what Claude waits for, by kind', () => {
    expect(backgroundLabel(['subagent', 'workflow'])).toBe('ждёт субагентов');
    expect(backgroundLabel(['shell'])).toBe('ждёт фоновую команду');
    expect(backgroundLabel(['shell', 'monitor'])).toBe('ждёт фоновые команды');
    expect(backgroundLabel([BACKGROUND_WAKEUP])).toBe('ждёт таймер');
    expect(backgroundLabel(['subagent', 'shell'])).toBe('ждёт фоновую работу');
    expect(backgroundLabel(['MCP task'])).toBe('ждёт фоновую работу');
    expect(backgroundLabel(undefined)).toBe(SESSION_STATE_LABEL.background);
    expect(sessionStateLabel({ state: 'background', background_kinds: ['shell'] })).toBe('ждёт фоновую команду');
    expect(sessionStateLabel({ state: 'waiting', background_kinds: ['shell'] })).toBe('ждёт тебя');
    for (const kinds of [['subagent'], ['shell'], ['shell', 'shell'], [BACKGROUND_WAKEUP], []]) expect(claimsDone(backgroundLabel(kinds))).toBe(false);
  });

  it('a turn started by background work reporting back is told from a prompt the user typed', () => {
    expect(isTaskNotification({ prompt: '<task-notification>\n<task-id>a1</task-id>\n</task-notification>' })).toBe(true);
    expect(isTaskNotification({ prompt: '  <task-notification>…' })).toBe(true);
    expect(isTaskNotification({ prompt: 'ответ: 60 с, а не <task-notification>' })).toBe(false);
    expect(isTaskNotification({})).toBe(false);
  });
});

describe('schema', () => {
  it('«Спайк» is still found as the «Эксперимент» section', () => {
    expect(SECTION.spike).toBe('Эксперимент');
    expect(findSection(parseSections('## Спайк\nпрогнали 1000 запросов'), SECTION.spike)?.content).toBe('прогнали 1000 запросов');
    expect(findSection(parseSections('## Эксперимент\nx'), SECTION.spike)?.content).toBe('x');
  });

  it('link reasons and conflicts round-trip; empty ones are not written', () => {
    const root = tmpDir();
    ensureLayout(root);
    const t = newTask(root, { title: 'Логировать промахи кэша' });
    expect(fs.readFileSync(t.path, 'utf8')).not.toMatch(/link_/);
    writeTask(root, {
      ...t,
      link_reasons: { 'T-002': 'общий кэш\nответов → сначала нужен сам кэш' },
      link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'решили держать кэш в памяти' }],
    });
    const back = readTask(root, t.id);
    expect(back.link_reasons).toEqual({ 'T-002': 'общий кэш ответов → сначала нужен сам кэш' });
    expect(back.link_conflicts).toEqual([{ decision: 'D-2026-10-18-T002', reason: 'решили держать кэш в памяти' }]);
    writeTask(root, { ...back, link_reasons: {}, link_conflicts: [] });
    expect(fs.readFileSync(t.path, 'utf8')).not.toMatch(/link_/);
    expect(readTask(root, t.id).link_reasons).toBeUndefined();
  });

  it('frontmatter round-trips', () => {
    const src = '---\nid: T-001\ntitle: Hello\nstatus: backlog\n---\n## Задача\nx\n';
    const { data, body } = parseFrontmatter(src);
    expect(data.id).toBe('T-001');
    expect(body).toBe('## Задача\nx\n');
    const out = serializeFrontmatter(data, body);
    expect(parseFrontmatter(out).data).toEqual(data);
  });

  it('T-165: typed text that breaks YAML in a header is read as written', () => {
    const head = (lines: string) => `---\nid: D-2026-11-01-T006\n${lines}\nclass: 1\n---\n## Решение\nx\n`;
    // the board skipped a draft whose title had ": " in it — the session fixed it a minute later
    const colon = parseFrontmatter(head('title: Пул скрытых дольше суток: card.json, привязка без priority'));
    expect(colon.data).toMatchObject({ id: 'D-2026-11-01-T006', title: 'Пул скрытых дольше суток: card.json, привязка без priority', class: 1 });
    expect(colon.repaired).toBe(true);
    expect(colon.body).toBe('## Решение\nx\n');
    expect(parseFrontmatter(head('title: `qed done` выкладывает скриптом')).data.title).toBe('`qed done` выкладывает скриптом');
    expect(parseFrontmatter(head('title: "Кэш" вместо Redis')).data.title).toBe('"Кэш" вместо Redis');
    expect(parseFrontmatter(head('title: @сессия: и \\ "кавычки"')).data.title).toBe('@сессия: и \\ "кавычки"');
    // a value YAML folds from several lines is folded the same way; two broken lines are both quoted
    const two = parseFrontmatter(head('title: Волна: запас\n  только из надёжных\nrevisit_when: когда: тогда\nkeywords: [волна, запас]\nfiles:\n  - a.ts'));
    expect(two.data).toMatchObject({ title: 'Волна: запас только из надёжных', revisit_when: 'когда: тогда', keywords: ['волна', 'запас'], files: ['a.ts'], class: 1 });
    expect(parseFrontmatter(head('title: a: b\nmodel: x').replace(/\n/g, '\r\n')).data).toMatchObject({ title: 'a: b', model: 'x', class: 1 });
    // a valid header is untouched and not marked
    const ok = parseFrontmatter(head('title: "Кэш: TTL"'));
    expect(ok).toMatchObject({ data: { title: 'Кэш: TTL' }, repaired: false });
  });

  it('T-165: a header broken by something other than typed text still fails with the first YAML error', () => {
    const bad = (lines: string) => () => parseFrontmatter(`---\nid: T-001\n${lines}\n---\n`, 'x.md');
    expect(bad('keywords: [a, b\nclass: 1')).toThrow(/шапка файла не читается как YAML: Flow sequence/);
    expect(bad('files:\n  - "a\nclass: 1')).toThrow(/шапка файла не читается как YAML/);
    expect(bad('title: a\ntitle: b')).toThrow(/шапка файла не читается как YAML: Map keys must be unique/);
    expect(bad('title: {a: b')).toThrow(/шапка файла не читается как YAML/);
    // the typed text is quoted, and what is left wrong is named at its line as the file has it
    expect(bad('title: Волна: запас\n  дальше\nrevisit_when: x\nrevisit_when: y')).toThrow(/Map keys must be unique at line 5/);
  });

  it('parses evidence lines', () => {
    expect(parseEvidence('test: npm test → exit 0 · 8 passed')).toMatchObject({ type: 'test', subject: 'npm test', n: 0, extra: '8 passed' });
    expect(parseEvidence('test: npm test -> exit 1')).toMatchObject({ type: 'test', n: 1 });
    expect(parseEvidence('code: src/cache.ts:12@HEAD')).toMatchObject({ type: 'code', subject: 'src/cache.ts', n: 12, extra: 'HEAD' });
    expect(parseEvidence('doc: docs/x.md — «цитата»')).toMatchObject({ type: 'doc', subject: 'docs/x.md' });
    expect(parseEvidence('я проверил, всё работает')).toBeNull();
  });

  it('parses sections with alternatives', () => {
    const rec = parseRecordFile(path.join(FIXTURES, 'records', 'valid-class1.md'), { checkName: false });
    const sections = parseSections(rec.body);
    const alts = findSection(sections, 'Альтернативы');
    expect(alts?.children.map((c) => c.title)).toEqual(['Redis', 'Без кэша, только backoff']);
    expect(nonEmptyLines(findSection(sections, 'Доказательства')!.content)).toHaveLength(2);
  });

  it('strips draft comments', () => {
    const rec = parseRecordFile(path.join(FIX_REPO, '.qed', 'decisions', 'D-2026-10-18-T002.md'));
    const ev = findSection(parseSections(rec.body), 'Доказательства')!;
    expect(nonEmptyLines(ev.content)).toEqual([]);
  });

  it('transitions and done markers', () => {
    expect(canTransition('backlog', 'doing')).toBe(true);
    expect(canTransition('backlog', 'done')).toBe(false);
    expect(DONE_MARKER_RE.test('✅ Готово: кэш добавлен')).toBe(true);
    expect(DONE_MARKER_RE.test('Какой TTL ставим?')).toBe(false);
    expect(claimsDone('Закрыть можно кнопкой «Готово» на карточке или /qed-done здесь.')).toBe(false);
    expect(claimsDone('Запусти qed done, когда проверишь.')).toBe(false);
    expect(claimsDone('навык qed-done: скопирован')).toBe(false);
    expect(claimsDone('Готово: правка применена, тесты зелёные. Выполнить /qed-done?')).toBe(true);
  });
});

describe('store', () => {
  it('T-094: pictures of tasks — numbered on, ordered by number, only pictures listed, one folder for the main checkout and its worktrees', () => {
    const root = tmpDir();
    ensureLayout(root);
    const b = Uint8Array.from([1, 2, 3]);
    expect(listTaskImages(root)).toEqual([]);
    expect(addTaskImages(root, 'T-007', [{ ext: 'png', bytes: b }, { ext: 'jpg', bytes: b }])).toEqual(['1.png', '2.jpg']);
    expect(addTaskImages(root, 'T-007', Array.from({ length: 9 }, () => ({ ext: 'webp', bytes: b }))).at(-1)).toBe('11.webp');
    expect(taskImageFiles(root, 'T-007').slice(0, 4)).toEqual(['1.png', '2.jpg', '3.webp', '4.webp']);
    expect(taskImageFiles(root, 'T-007').at(-1)).toBe('11.webp');
    expect(fs.readFileSync(path.join(imagesDir(root), '.gitignore'), 'utf8')).toBe('*\n');
    // what is not a picture of a task is not listed: a stray file, a temp file, a folder that is not a task
    fs.writeFileSync(path.join(imagesDir(root), 'T-007', 'x.txt'), '');
    fs.writeFileSync(path.join(imagesDir(root), 'T-007', '12.png.tmp-1-2'), '');
    fs.mkdirSync(path.join(imagesDir(root), 'заметки'));
    expect(taskImageFiles(root, 'T-007')).toHaveLength(11);
    expect(listTaskImages(root).map((x) => x.task)).toEqual(['T-007']);
    expect(taskImageFiles(root, '../T-007')).toEqual([]);
    expect(() => addTaskImages(root, '../x', [{ ext: 'png', bytes: b }])).toThrow(/вида T-001/);
    // a task worktree `<main>/.qed/wt/T-NNN` sees the main checkout's pictures
    const wt = path.join(root, '.qed', 'wt', 'T-007');
    ensureLayout(wt);
    expect(imagesDir(wt)).toBe(imagesDir(root));
    expect(taskImageFiles(wt, 'T-007')).toHaveLength(11);
  });

  it('reads fixture repo', () => {
    const tasks = listTasks(FIX_REPO);
    expect(tasks.map((t) => t.id)).toEqual(['T-001', 'T-002', 'T-003']);
    expect(readTask(FIX_REPO, 'T-003').depends_on).toEqual(['T-002']);
    expect(listRecords(FIX_REPO).map((r) => r.id)).toEqual(['D-2026-10-15-T001', 'D-2026-10-18-T002']);
    expect(loadConfig(FIX_REPO).parallel.mode).toBe('worktree');
  });

  it('creates layout, tasks, ids, transitions', () => {
    const root = tmpDir();
    expect(ensureLayout(root)).toBe(true);
    expect(ensureLayout(root)).toBe(false);
    const t = newTask(root, { title: 'Первая', tags: ['x'] });
    expect(t.id).toBe('T-001');
    expect(fs.existsSync(t.path)).toBe(true);
    expect(newTask(root, { title: 'Вторая' }).id).toBe('T-002');
    expect(setTaskStatus(root, 'T-001', 'doing').status).toBe('doing');
    expect(() => setTaskStatus(root, 'T-001', 'done')).not.toThrow();
    expect(() => setTaskStatus(root, 'T-002', 'done')).toThrow(/запрещён/);
    expect(nextRecordId(root, 'T-001', '2026-10-21')).toBe('D-2026-10-21-T001');
    const again = writeTask(root, readTask(root, 'T-001'));
    expect(again.updated >= t.updated).toBe(true);
  });
});

describe('git', () => {
  it('commits, diffs, finds by message, merges worktree branch', () => {
    const root = tmpDir('qed-git-');
    initTestRepo(root);
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    const h1 = commit(root, 'init');
    expect(h1).toMatch(/^[0-9a-f]{40}$/);
    expect(isDirty(root)).toBe(false);
    fs.writeFileSync(path.join(root, 'b.txt'), 'b\n');
    expect(diffNames(root)).toEqual(['b.txt']);
    const h2 = commit(root, 'T-001: b [D-2026-10-21-T001]');
    expect(findCommitByMessage(root, '[D-2026-10-21-T001]')).toBe(h2);
    expect(lastCommitTouching(root, 'b.txt')).toBe(h2);

    const wt = path.join(root, '.qed', 'wt', 'T-002');
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    worktreeAdd(root, wt, 'qed/T-002');
    fs.writeFileSync(path.join(wt, 'c.txt'), 'c\n');
    commit(wt, 'T-002: c');
    const m = mergeBranch(root, 'qed/T-002');
    expect(m).toEqual({ ok: true, mode: 'ff' });
    expect(fs.existsSync(path.join(root, 'c.txt'))).toBe(true);
  });

  it('T-159: unlinkWorktreeLinks takes links away at any depth without entering them; worktreeRemove keeps what they point to', () => {
    const root = tmpDir('qed-links-');
    initTestRepo(root);
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'a\n');
    commit(root, 'init');
    const nm = path.join(root, 'node_modules');
    fs.mkdirSync(path.join(nm, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(nm, 'pkg', 'index.js'), 'x\n');
    const wt = path.join(root, '.qed', 'wt', 'T-002');
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    worktreeAdd(root, wt, 'qed/T-002');
    fs.symlinkSync(nm, path.join(wt, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(wt, 'ui', 'deep'), { recursive: true });
    fs.symlinkSync(nm, path.join(wt, 'ui', 'deep', 'node_modules'), 'junction');
    fs.symlinkSync(wt, path.join(wt, 'ui', 'loop'), 'junction'); // a link to the worktree itself: no endless walk
    const gone = path.join(root, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(wt, 'dangling'), 'junction');
    fs.rmdirSync(gone);

    expect(unlinkWorktreeLinks(wt)).toEqual([]);
    for (const l of ['node_modules', 'ui/deep/node_modules', 'ui/loop', 'dangling']) expect(fs.existsSync(path.join(wt, l))).toBe(false);
    expect(fs.existsSync(path.join(wt, 'ui', 'deep'))).toBe(true); // plain folders and files stay for git
    expect(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8')).toBe('a\n');
    expect(fs.readFileSync(path.join(nm, 'pkg', 'index.js'), 'utf8')).toBe('x\n');
    expect(unlinkWorktreeLinks(path.join(root, 'missing'))).toEqual([]);

    fs.symlinkSync(nm, path.join(wt, 'ui', 'node_modules'), 'junction');
    worktreeRemove(root, wt, true);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(path.join(nm, 'pkg', 'index.js'), 'utf8')).toBe('x\n');
  });

  it('runs real pre-commit hooks by default and respects the explicit skip setting', () => {
    const root = tmpDir('qed-hooks-');
    initTestRepo(root);
    const home = tmpDir('qed-policy-');
    const old = process.env.QED_HOME;
    process.env.QED_HOME = home;
    try {
      const hooks = path.join(root, '.git', 'hooks');
      fs.mkdirSync(hooks, { recursive: true });
      gitOk(['config', 'core.hooksPath', hooks], root);
      fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho blocked >&2\nexit 1\n', { mode: 0o755 });
      fs.writeFileSync(path.join(root, 'a.txt'), 'updated');
      expect(() => commit(root, 'checked')).toThrow(/blocked/);
      fs.writeFileSync(path.join(home, 'settings.json'), '{"git_skip_hooks":true}');
      expect(commit(root, 'explicit')).toBe(headHash(root));
    } finally {
      if (old === undefined) delete process.env.QED_HOME;
      else process.env.QED_HOME = old;
    }
  });

  it('only an explicit local setting allows Git to trust the opened folder', () => {
    const root = tmpDir('qed-owner-');
    initTestRepo(root);
    fs.mkdirSync(path.join(root, 'sub'));
    const plain = tmpDir('qed-owner-plain-');
    const cfg = path.join(tmpDir('qed-gitconfig-'), 'gitconfig');
    const keys = ['QED_HOME', 'GIT_TEST_ASSUME_DIFFERENT_OWNER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CEILING_DIRECTORIES'] as const;
    const saved = keys.map((k) => process.env[k]);
    // git's own switch for «another account owns this folder»; the global config is a file of the test
    Object.assign(process.env, { QED_HOME: path.dirname(cfg), GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: os.tmpdir() });
    try {
      const refused = refusedRepo(git(['rev-parse', '--is-inside-work-tree'], path.join(root, 'sub')).stderr);
      expect(refused).not.toBeNull();
      expect(path.resolve(refused!).toLowerCase()).toBe(fs.realpathSync.native(root).toLowerCase());
      expect(isRepo(root)).toBe(false);
      expect(fs.existsSync(cfg)).toBe(false);
      fs.writeFileSync(path.join(path.dirname(cfg), 'settings.json'), JSON.stringify({ git_trust_directories: true }));
      // T-185: a folder inside a refused repo does not make QED trust the repo above it
      expect(isRepo(path.join(root, 'sub'))).toBe(false);
      expect(fs.existsSync(cfg)).toBe(false);
      // the opened folder itself is trusted
      expect(isRepo(root)).toBe(true);
      expect(fs.readFileSync(cfg, 'utf8')).toContain(`directory = ${refused}`);
      // trusted once: the next answer needs nothing more, below it too
      expect(isRepo(path.join(root, 'sub'))).toBe(true);
      expect(isRepo(root)).toBe(true);
      expect(fs.readFileSync(cfg, 'utf8').split('directory =').length).toBe(2);
      // a folder that is no repo stays one, and nothing is trusted for it
      expect(isRepo(plain)).toBe(false);
      expect(fs.readFileSync(cfg, 'utf8').split('directory =').length).toBe(2);
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
    }
    // a drive root or the filesystem's root is never trusted by QED, whatever folder was opened
    expect(trustableRepo(path.parse(root).root, path.parse(root).root)).toBe(false);
    expect(trustableRepo(path.dirname(root), root)).toBe(false);
    expect(trustableRepo(root.replace(/\\/g, '/'), root)).toBe(true);
    expect(refusedRepo('fatal: not a git repository (or any of the parent directories): .git\n')).toBeNull();
    expect(refusedRepo("fatal: detected dubious ownership in repository at 'C:/Users/dev/My Repo's'\n'C:/Users/dev/My Repo's' is owned by:\n")).toBe("C:/Users/dev/My Repo's");
  });

  it('writeFileAtomic retries transient EPERM/EBUSY on Windows and cleans up tmp on fatal error', () => {
    const dir = tmpDir('qed-atomic-');
    const target = path.join(dir, 'state.json');
    const realRename = fs.renameSync;
    if (process.platform === 'win32') {
      let left = 2;
      const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (left-- > 0) throw Object.assign(new Error('busy'), { code: left === 1 ? 'EPERM' : 'EBUSY' });
        return realRename(from, to);
      }) as typeof fs.renameSync);
      try {
        writeFileAtomic(target, '{"ok":true}');
      } finally {
        spy.mockRestore();
      }
      expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}');
      expect(fs.readdirSync(dir)).toEqual(['state.json']);
    }
    const spy2 = vi.spyOn(fs, 'renameSync').mockImplementation((() => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    }) as typeof fs.renameSync);
    try {
      expect(() => writeFileAtomic(path.join(dir, 'fail.json'), 'x')).toThrow('no space');
    } finally {
      spy2.mockRestore();
    }
    expect(fs.readdirSync(dir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});
