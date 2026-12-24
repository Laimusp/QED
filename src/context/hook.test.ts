import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { END_REASON_CHAT_CLOSED, END_REASON_IDLE, END_REASON_KILLED, END_REASON_SHUTDOWN, END_REASON_TASK_CLOSED } from '../shared/api.js';
import { DONE_MARKER_RE, LIMITS, claimsDone, nowIso, type Task } from '../shared/schema.js';
import { TASK_FIELD_LABEL } from '../shared/labels.js';
import { addTaskImages, ensureLooseRoot, isLooseRoot, listRecords, listTasks, newTask, readRecord, readSession, readTask, sessionPath, setTaskStatus, writeRecord, writeSession, writeTask } from '../shared/store.js';
import { runSelf, selfCommand } from '../shared/self.js';
import { readAnswer, taskAnswer } from '../shared/answer.js';
import { settingsPath } from '../shared/settings.js';
import { takeChildHook } from '../shared/subagent-hook.js';
import { titleLookup } from './common.js';
import {
  ASK_RULE,
  BOARD_CHAT_CLOSE_RULE,
  BOARD_CHAT_START_RULE,
  FILE_RULE,
  fileRule,
  storageContextOf,
  storageRule,
  LOOSE_TASK_RULE,
  CANDIDATES_RESERVE_CHARS,
  HINT_MAX_TASKS,
  type HookResult,
  OUTSIDE_TASKS_RULE,
  TRANSCRIPT_TAIL_BYTES,
  closingInTranscript,
  closedSinceNotice,
  consentRule,
  liveTasks,
  nearbyTasks,
  queuedPrompts,
  renderCard,
  renderNearby,
  runHook,
  IMAGES_HEADER,
  IMAGES_RULE,
  sessionStartContext,
  looseChatHint,
  sessionStartHint,
  stateFor,
  stopFailureMessage,
  stopReason,
} from './hook.js';
import { SID, SID2, commitAt, fixtureRepo, hookPayload, makeRecord, taskWorktree, tmpDir } from './_helpers.test.js';

const ASK = 'Посмотрел кэш: TTL сейчас 30 с. Какой срок жизни ставим — 60 с, как в задаче?';

// The tests often run inside a QED task session: its QED_SESSION, inherited by the hooks spawned here, would make each
// of them a nested run (`isNestedRun`), and a nested run stays silent.
for (const k of Object.keys(process.env)) if (k.startsWith('QED_')) delete process.env[k];

/** Collects POST /hook bodies on a free port while `fn` runs. */
async function withHookServer(fn: (port: number) => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    // the hook asks the board other things too (where the message came from, T-314): not a /hook body
    if (req.method !== 'POST') {
      res.statusCode = 404;
      res.end();
      return;
    }
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      bodies.push(JSON.parse(b));
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn((server.address() as net.AddressInfo).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  return bodies;
}

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...extra });

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe('hook session-start', () => {
  it('writes the session file and answers with card + related within the limit', async () => {
    const root = fixtureRepo();
    const hookEnv = env({ QED_TASK: 'T-002' });
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), hookEnv);
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    const ctx: string = out.hookSpecificOutput.additionalContext;
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(ctx).toContain('# Карточка T-002');
    expect(ctx).toContain('название: Кэш ответов API\nвид: реализация\nстатус: в работе\n');
    expect(ctx).not.toContain('Вид «анализ»'); // the rule of an analysis only on an analysis card
    expect(ctx).toContain(`слияние ветки: —\n${consentRule('task')}\n${ASK_RULE}\n${FILE_RULE}\n${storageRule(storageContextOf(hookEnv))}\n\n## Задача\n`); // the consent, «Тебе:», «приложи в чат» and storage rules on every card
    expect(ctx).toContain('решения: D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis»');
    expect(ctx).toContain('## Задача');
    // the old English line of the fixture card is shown in the new form, with the title and its reason
    expect(ctx).toContain('## Связи\n- входит в T-001 «Хранилище задач и решений в репо» — кэш хранится рядом с хранилищем задач\n');
    expect(ctx).not.toMatch(/- parent |^(?:id|title|status|parent|depends_on|related|tags|linked|merge): /m);
    // T-002 is part of T-001: its record is a candidate, a line of the table of contents with the reason
    expect(ctx).toContain('# Может касаться задачи — строки оглавления решений\n');
    expect(ctx).toContain(
      '- 2026-10-15 · T-001 «Хранилище задач и решений в репо» · D-2026-10-15-T001 «Markdown-файл на сущность с YAML frontmatter вместо SQLite» — Markdown-файл на сущность с YAML frontmatter: человек читает, git мержит построчно, параллельные worktree пишут разные файлы. · почему: эта задача входит в неё\n',
    );
    expect(ctx).not.toContain('· D-2026-10-18-T002 «'); // its own draft is no candidate
    // T-190: the whole table of contents is searched by words, not read
    expect(ctx).toContain('\n\nПолное оглавление решений: .qed/INDEX.md\nИщи в нём по словам (Grep) или `qed related --text "…"`; целиком не читай');
    expect(ctx).toContain('сверяют с кодом');
    expect(ctx).toContain('supersedes');
    expect(ctx).not.toContain('устарела');
    const s = readSession(root, SID)!;
    expect(s).toMatchObject({ session_id: SID, task: 'T-002', state: 'running', cwd: root });
    expect(s.started).toBeTruthy();
    expect(s.updated).toBeTruthy();
  });

  it('takes the task from the session file when QED_TASK is absent', async () => {
    const root = fixtureRepo();
    writeSession(root, { session_id: SID, task: 'T-002', state: 'ended', started: nowIso(), updated: nowIso(), cwd: root, ended: nowIso(), end_reason: 'other' });
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root, source: 'resume' }), env());
    const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(ctx).toContain('# Карточка T-002');
    const s = readSession(root, SID)!;
    expect(s.state).toBe('running');
    expect(s.ended).toBeUndefined();
  });

  it('gives the 9-line hint when the task is unknown: the facts, the table of contents, work outside tasks, then the consent, «Тебе:», «приложи в чат» and storage rules', async () => {
    const root = fixtureRepo();
    const hookEnv = env();
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), hookEnv);
    const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    const expectedStorage = storageRule(storageContextOf(hookEnv));
    expect(ctx.split('\n')).toEqual([
      'QED: проект repo.',
      'В работе: T-002 «Кэш ответов API».',
      'Начать задачу: /qed-task T-NNN.',
      'Прошлые решения — оглавление .qed/INDEX.md: строка на решение, запись целиком — .qed/decisions/<номер>.md.',
      OUTSIDE_TASKS_RULE,
      consentRule(),
      ASK_RULE,
      FILE_RULE,
      expectedStorage,
    ]);
    expect(OUTSIDE_TASKS_RULE).toContain('qed log "');
    expect(claimsDone(OUTSIDE_TASKS_RULE)).toBe(false);
    expect(claimsDone(ASK_RULE)).toBe(false);
    expect(claimsDone(FILE_RULE)).toBe(false);
    expect(claimsDone(expectedStorage)).toBe(false);
    expect(expectedStorage).toContain('reports');
    expect(expectedStorage).toContain('scratch');
    expect(expectedStorage).toContain('≥ 3 связанных файлов');
    // T-242 / T-350: «приложи в чат» goes straight to MCP `attach_file` (or SendUserFile in Claude Code), else the path on a line;
    // «сделай артефакт» stays a link; distinguish «прикрепил» vs «создан»
    expect(FILE_RULE).toContain('`attach_file` MCP `qed`');
    expect(FILE_RULE).toContain('включая `.txt`');
    expect(FILE_RULE).toContain('ToolSearch «select:SendUserFile»');
    expect(FILE_RULE).toContain('«Прикрепил» — лишь после ответа инструмента; иначе файл только создан.');
    expect(FILE_RULE).toContain('Инструмента нет — полный путь к файлу отдельной строкой ответа');
    expect(FILE_RULE).toContain('(не `.txt`)');
    // T-327: recommend backticks around paths so spaces work reliably inline as well
    expect(FILE_RULE).toContain('в обратных кавычках `…`');
    expect(FILE_RULE).toContain('«Сделай артефакт» — ссылка Artifact; «…и приложи в чат» — файл через `attach_file`/SendUserFile, без публикации');
    // T-299: any HTML file/report is self-contained and adaptive for phone, laptop and PC by default
    expect(FILE_RULE).toContain('автономный файл без CDN');
    expect(FILE_RULE).toContain('viewport-fit=cover');
    expect(FILE_RULE).toContain('ноутбук');
    expect(FILE_RULE).toContain('/qed-visual');
    expect(ctx).not.toContain(root); // no absolute path
    expect(readSession(root, SID)).toMatchObject({ task: null, state: 'running' });
  });

  it('T-351: disabling qed-visual removes /qed-visual mention from FILE_RULE across card, project hint, loose chat and runHook', async () => {
    const root = fixtureRepo();
    const noVisualRule = fileRule(['qed-visual']);
    expect(noVisualRule).toContain('автономный файл без CDN');
    expect(noVisualRule).not.toMatch(/qed-visual/i);
    expect(claimsDone(noVisualRule)).toBe(false);
    expect(fileRule([])).toBe(FILE_RULE);
    const qedHomeDir = tmpDir('qed-hook-skills-');
    fs.writeFileSync(path.join(qedHomeDir, 'settings.json'), JSON.stringify({ disabled_skills: ['qed-visual'] }));
    const rNoVis = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002', QED_HOME: qedHomeDir }));
    const ctxNoVis: string = JSON.parse(rNoVis.stdout).hookSpecificOutput.additionalContext;
    expect(ctxNoVis).toContain(noVisualRule);
    expect(ctxNoVis).not.toMatch(/qed-visual/i);
    const rHintNoVis = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_HOME: qedHomeDir }));
    expect(JSON.parse(rHintNoVis.stdout).hookSpecificOutput.additionalContext as string).not.toMatch(/qed-visual/i);
    expect(looseChatHint(root, false, ['qed-visual'])).not.toMatch(/qed-visual/i);
  });

  it('T-225: a chat the board opened (QED_SESSION) starts a task by `qed open`, not in itself', async () => {
    const root = fixtureRepo();
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_SESSION: SID }));
    const lines = (JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string).split('\n');
    expect(lines[2]).toBe(BOARD_CHAT_START_RULE);
    expect(BOARD_CHAT_START_RULE).toBe(
      'Начать задачу: qed open T-NNN (сразу в работу — с --now) — доска откроет её сессию в рабочей копии; в этом чате задачу не начинают (qed start откажет) и правок по ней не делают.',
    );
    expect(lines).not.toContain('Начать задачу: /qed-task T-NNN.');
    expect(claimsDone(BOARD_CHAT_START_RULE)).toBe(false);
    expect(sessionStartHint(root, listTasks(root), true).split('\n')[2]).toBe(BOARD_CHAT_START_RULE);
    // T-335: board chats (both project-bound and loose) also receive self-close guidance
    expect(lines.at(-1)).toBe(BOARD_CHAT_CLOSE_RULE);
    expect(claimsDone(BOARD_CHAT_CLOSE_RULE)).toBe(false);
    expect(sessionStartHint(root, listTasks(root), false)).not.toContain(BOARD_CHAT_CLOSE_RULE);

    const loose = path.join(tmpDir('qed-loose-board-'), 'chats');
    ensureLooseRoot(loose);
    const lr = await runHook('session-start', hookPayload('session-start', { cwd: loose }), env({ QED_SESSION: SID }));
    const llines = (JSON.parse(lr.stdout).hookSpecificOutput.additionalContext as string).split('\n');
    expect(llines.at(-1)).toBe(BOARD_CHAT_CLOSE_RULE);
    expect(looseChatHint(loose, false)).not.toContain(BOARD_CHAT_CLOSE_RULE);
    expect(looseChatHint(loose, true).split('\n').at(-1)).toBe(BOARD_CHAT_CLOSE_RULE);
  });

  it('a chat without a project (T-200): its folder is a root, the hint names no project, tasks or records; the session file is written, a prompt reads no records', async () => {
    const loose = path.join(tmpDir('qed-loose-'), 'chats');
    ensureLooseRoot(loose);
    ensureLooseRoot(loose); // again: what is there stays
    expect(isLooseRoot(loose)).toBe(true);
    const hookEnv = env();
    const r = await runHook('session-start', hookPayload('session-start', { cwd: loose }), hookEnv);
    const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    const expectedStorage = storageRule(storageContextOf(hookEnv));
    expect(ctx).toBe(looseChatHint(loose, false, undefined, false, storageContextOf(hookEnv)));
    expect(ctx.split('\n')).toEqual([
      `QED: чат без проекта — ты работаешь в папке ${loose}: задач, записей решений и git здесь нет.`,
      'Нужен проект — человек перетащит строку этого чата в «Сессиях» доски на нужный проект: разговор продолжится в его папке.',
      LOOSE_TASK_RULE,
      consentRule(),
      ASK_RULE,
      FILE_RULE,
      expectedStorage,
    ]);
    // T-225: a project's task is made and opened with --repo, its work goes on in its own session
    expect(LOOSE_TASK_RULE).toContain('qed new --repo <папка проекта>, затем qed open T-NNN --repo <папка проекта>');
    expect(claimsDone(ctx)).toBe(false);
    expect(r.stderr).toBe('');
    expect(readSession(loose, SID)).toMatchObject({ task: null, state: 'running', cwd: loose });
    const p = await runHook('user-prompt-submit', JSON.stringify({ session_id: SID, cwd: loose, hook_event_name: 'UserPromptSubmit', prompt: 'привет' }), env());
    expect(p.stderr).toBe('');
    expect(readSession(loose, SID)?.state).toBe('running');
    // a project is no such folder
    expect(isLooseRoot(fixtureRepo({ git: false }))).toBe(false);
  });

  it('the hint says «В работе ничего.» with nothing in work and counts tasks over the cap', () => {
    const root = fixtureRepo({ git: false });
    const tasks = listTasks(root);
    expect(sessionStartHint(root, tasks.filter((t) => t.status !== 'doing')).split('\n')[1]).toBe('В работе ничего.');
    for (let i = 0; i < HINT_MAX_TASKS + 1; i++) setTaskStatus(root, newTask(root, { title: `Задача ${i + 1}` }).id, 'doing');
    const line = sessionStartHint(root, listTasks(root)).split('\n')[1];
    expect(line).toMatch(/^В работе: T-002 «Кэш ответов API», T-004 «Задача 1», .+ и ещё 2\.$/);
    expect(line.match(/«/g)).toHaveLength(HINT_MAX_TASKS);
  });

  it('consentRule: one line — what to ask before subagents and `qed new`, how many by kind, when not to ask; never a claim of closing', () => {
    const [analysis, task, both] = [consentRule('analysis'), consentRule('task'), consentRule()];
    for (const rule of [analysis, task, both]) {
      expect(rule).not.toContain('\n');
      expect(rule).toContain('даже одного');
      expect(rule).toContain('перед `qed new` — какую задачу, какого вида и зачем');
      expect(rule).toContain('строка «Тебе: …» и ждать ответа');
      expect(rule).toContain('«без вопросов»');
      expect(claimsDone(rule), rule).toBe(false); // Claude may repeat it: the Stop handler must not take it for closing
    }
    expect(analysis).toContain('вид «анализ» — по одному на независимый вопрос или вариант');
    expect(analysis).not.toContain('вид «реализация»');
    expect(task).toContain('вид «реализация» — обычно ни одного');
    expect(task).not.toContain('вид «анализ»');
    expect(both).toContain('вид «анализ» — по одному');
    expect(both).toContain('вид «реализация» — обычно ни одного');
    // the skill sections the rules send Claude to are there
    const skill = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../skills/qed-task/SKILL.md'), 'utf8');
    expect(skill).toContain(`\n## ${/«([^»]+)»\)\.$/.exec(both)![1]} — `);
    expect(skill).toContain('\n## Как заводить задачи\n');
    // T-276: quiet start in «СДВГ» and showing the plan before «Тебе: заводим?»
    expect(skill).toContain('В стиле «СДВГ» (тихий старт)');
    expect(skill).toContain('6-строчную анкету ниже не писать');
    expect(skill).toContain('перед «Тебе: заводим?» дай саму суть решения в 2–4 пунктах по строке до 15 слов');
  });

  it('appends the session id to the card once', async () => {
    const root = fixtureRepo();
    const payload = hookPayload('session-start', { cwd: root, session_id: SID2 });
    await runHook('session-start', payload, env({ QED_TASK: 'T-003' }));
    expect(readTask(root, 'T-003').sessions).toEqual([SID2]);
    await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, session_id: SID2 }), env({ QED_TASK: 'T-003' }));
    expect(readTask(root, 'T-003').sessions).toEqual([SID2]);
  });

  it('at most 15 candidates, the rest counted; a long card keeps their room, the candidates past it give way', async () => {
    const root = fixtureRepo();
    const long = 'длинная строка решения '.repeat(14).trim();
    for (let i = 1; i <= 15; i++) {
      makeRecord(root, {
        id: `D-2026-10-01-T001-${i + 1}`,
        task: 'T-001',
        title: `Решение номер ${i}`,
        body: `## Решение\n${long}\n${long}\n${long}\n\n## Доказательства\ntest: x → exit 0\n`,
      });
    }
    const start = async () => JSON.parse((await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }))).stdout).hookSpecificOutput.additionalContext as string;
    let ctx = await start();
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(ctx).toContain('## Заметки');
    const lines = (s: string) => s.split('\n').filter((l) => /^- 20\d\d-/.test(l));
    expect(lines(ctx)).toHaveLength(LIMITS.startCandidates);
    expect(ctx).toContain('\n… и ещё 1 — в полном оглавлении\n\nПолное оглавление решений: .qed/INDEX.md\n');
    // a long card: its notes give way down to the candidates' room, then the candidates past the room are counted
    const notes = Array.from({ length: 140 }, (_, i) => `заметка номер ${i + 1} о ходе работы над кэшем ответов`).join('\n');
    const t = readTask(root, 'T-002');
    writeTask(root, { ...t, body: t.body.replace('## Заметки\n', `## Заметки\n${notes}\n`) });
    ctx = await start();
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(ctx).toContain('## Задача\nОтветы внешнего API кэшировать на 60 секунд, чтобы не упираться в лимит запросов.\n');
    expect(ctx).toContain('заметка номер 1 о ходе работы');
    expect(ctx).not.toContain('заметка номер 140 ');
    const kept = lines(ctx);
    expect(kept.length).toBeGreaterThan(3);
    expect(kept.length).toBeLessThan(LIMITS.startCandidates);
    expect(kept.join('\n').length).toBeLessThanOrEqual(CANDIDATES_RESERVE_CHARS);
    expect(ctx).toContain(`\n… и ещё ${16 - kept.length} — в полном оглавлении\n`);
  });

  it('renderCard: every field under its Russian label, links once in «Связи» with titles, the body', () => {
    const root = fixtureRepo({ git: false });
    const titleOf = titleLookup(listTasks(root), listRecords(root));
    const card = renderCard(readTask(root, 'T-003'), titleOf);
    const L = TASK_FIELD_LABEL;
    for (const k of ['id', 'title', 'kind', 'status', 'created', 'updated', 'tags', 'files', 'decisions', 'sessions', 'linked', 'merge'] as const) {
      expect(card).toMatch(new RegExp(`^${L[k]}: `, 'm'));
    }
    expect(card).toContain('номер: T-003\nназвание: Инвалидация кэша по вебхуку\nвид: реализация\nстатус: в очереди\n');
    expect(card).toContain('файлы: —');
    expect(card).toContain('связи найдены: нет');
    expect(card).toContain('слияние ветки: —');
    // parent + depends_on of one task → one line; no reasons written for this card yet
    expect(card).toContain('## Связи\n- входит в и зависит от T-002 «Кэш ответов API»\n- связана с T-001 «Хранилище задач и решений в репо»\n');
    expect(card).not.toMatch(/depends_on|parent|linked|merge/);
    expect(card).toContain('## Критерии готовности');
  });

  it('renderCard shows link_reasons / link_conflicts, keeps hand-written lines, survives dangling ids', () => {
    const root = fixtureRepo({ git: false });
    const t = readTask(root, 'T-003');
    const card = renderCard(
      {
        ...t,
        related: ['T-001', 'T-404'],
        merge: 'pending',
        link_reasons: { 'T-002': 'тот же кэш → сначала он' },
        link_conflicts: [{ decision: 'D-2026-10-18-T002', reason: 'кэш в памяти → вебхук его не сбросит' }],
        body: t.body.replace('## Связи\n', '## Связи\n- связана с T-001 — старая строка\n- см. обсуждение в чате\n'),
      },
      titleLookup(listTasks(root), listRecords(root)),
    );
    expect(card).toContain(
      [
        '## Связи',
        '- противоречит решению D-2026-10-18-T002 «Map с TTL внутри процесса вместо Redis» — кэш в памяти → вебхук его не сбросит',
        '- входит в и зависит от T-002 «Кэш ответов API» — тот же кэш → сначала он',
        '- связана с T-001 «Хранилище задач и решений в репо»',
        '- связана с T-404',
        '- см. обсуждение в чате',
        '',
      ].join('\n'),
    );
    expect(card).toContain('слияние ветки: ветка не влита');
    expect(card).not.toContain('старая строка');
    expect(renderCard(t)).toContain('- входит в и зависит от T-002\n'); // no titles known → numbers alone
  });
});

describe('hook: the task kind, an analysis, what the task builds on (T-025)', () => {
  const NOTICE_ANALYSIS = 'QED: вид задачи T-002 «Кэш ответов API» сменился: теперь анализ — код проекта не меняй, выводы пиши сразу в .qed/analysis/T-002.md.';
  const NOTICE_TASK = 'QED: вид задачи T-002 «Кэш ответов API» сменился: теперь реализация — правила анализа больше не действуют, код менять можно.';
  /** «Сделать анализом» / «Сделать реализацией» from the board */
  const setKind = (root: string, kind: 'analysis' | undefined) => writeTask(root, { ...readTask(root, 'T-002'), kind, kind_manual: true });
  const ctxOf = (r: HookResult): string => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  const writeUp = (root: string, text: string) => {
    fs.mkdirSync(path.join(root, '.qed', 'analysis'), { recursive: true });
    fs.writeFileSync(path.join(root, '.qed', 'analysis', 'T-002.md'), text, 'utf8');
  };
  /** An accepted analysis record of T-001 with «Не проверено» and its write-up among the files. */
  const analysisRecord = (root: string, id: string) =>
    makeRecord(root, {
      id,
      task: 'T-001',
      class: 1,
      title: 'Формат хранения — markdown',
      files: ['.qed/analysis/T-001.md'],
      body: '## Решение\nMarkdown на сущность.\nвторая строка\nтретья строка\nчетвёртая строка\n\n## Не проверено\nскорость на HDD\n\n## Доказательства\ntest: x → exit 0\n',
    });

  it('an analysis card: the kind after the title, the rule of the session, «Суть» of its write-up before past decisions', async () => {
    const root = fixtureRepo();
    setKind(root, 'analysis');
    writeUp(root, '# T-002 «Кэш ответов API» — разбор\n\n## Суть\n- **Выбор:** кэш в памяти процесса\n- второй вывод\n\n## Факты из кода\nэтого в контексте нет\n');
    const hookEnv = env({ QED_TASK: 'T-002' });
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), hookEnv);
    expect(r.stderr).toBe('');
    const ctx = ctxOf(r);
    expect(ctx).toContain('название: Кэш ответов API\nвид: анализ\nстатус: в работе\n');
    expect(ctx).toContain(
      'слияние ветки: —\nВид «анализ»: код проекта не меняют; выводы — сразу в .qed/analysis/T-002.md, первым разделом «## Суть»; ' +
        `в конце — предложить задачи реализации и завести их после согласия пользователя (навык qed-task, «Как заводить задачи»).\n${consentRule('analysis')}\n${ASK_RULE}\n${FILE_RULE}\n${storageRule(storageContextOf(hookEnv))}\n\n## Задача\n`,
    );
    expect(ctx).toContain('## Заметки\n\n# Разбор .qed/analysis/T-002.md — Суть\n- **Выбор:** кэш в памяти процесса\n- второй вывод\n\n# Может касаться задачи');
    expect(ctx).not.toContain('этого в контексте нет');
    expect(claimsDone(ctx.split('\n').find((l) => l.startsWith('Вид «анализ»'))!)).toBe(false);
    expect(readSession(root, SID)!.kind).toBe('analysis');
  });

  it('«Суть» is cut by whole lines to LIMITS.analysisGistChars with « …»; no write-up, no «Суть» or not an analysis — no block', async () => {
    const root = fixtureRepo();
    setKind(root, 'analysis');
    const lines = Array.from({ length: 100 }, (_, i) => `- вывод номер ${i + 1}: короткая строка про кэш`);
    writeUp(root, `## Суть\n${lines.join('\n')}\n`);
    const start = async () => ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    const ctx = await start();
    const block = ctx.slice(ctx.indexOf('# Разбор .qed/analysis/T-002.md — Суть\n') + '# Разбор .qed/analysis/T-002.md — Суть\n'.length, ctx.indexOf('\n\n# Может касаться задачи'));
    expect(block.length).toBeLessThanOrEqual(LIMITS.analysisGistChars);
    expect(block.endsWith(' …')).toBe(true);
    const got = block.slice(0, -2).split('\n');
    expect(got).toEqual(lines.slice(0, got.length)); // whole lines, from the first
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    writeUp(root, '# разбор без сути\n\n## Факты\nчто-то\n');
    expect(await start()).not.toContain('# Разбор');
    fs.rmSync(path.join(root, '.qed', 'analysis', 'T-002.md'));
    expect(await start()).not.toContain('# Разбор');
    // an implementation reads no write-up, even when one lies there
    writeUp(root, '## Суть\n- выводы\n');
    setKind(root, undefined);
    const plain = await start();
    expect(plain).toContain('вид: реализация\n');
    expect(plain).not.toContain('# Разбор');
    expect(plain).not.toContain('Вид «анализ»');
  });

  it('the records the task disputes come in a block with the point and its basis; one a footing has revised — settled, in a line (T-177)', async () => {
    const root = fixtureRepo();
    makeRecord(root, {
      id: 'D-2026-10-19-T001',
      task: 'T-001',
      title: 'Кэш в памяти процесса',
      body: '## Решение\nКэш в памяти.\n\n## На чём стоит\n- факт: один процесс приложения (код)\n',
    });
    const conflicts = [
      { decision: 'D-2026-10-19-T001', reason: 'кэш в памяти → тут два процесса', point: 'один процесс приложения', basis: 'fact' as const, source: 'код' },
      { decision: 'D-2026-10-15-T001', reason: 'хранилище в файлах → тут база' },
    ];
    writeTask(root, { ...readTask(root, 'T-002'), link_conflicts: conflicts });
    const start = async () => ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    const ctx = await start();
    expect(ctx).toContain('## Связи\n- противоречит решению D-2026-10-19-T001 «Кэш в памяти процесса» · спорит с фактом — кэш в памяти → тут два процесса\n- противоречит решению D-2026-10-15-T001');
    expect(ctx).toContain(
      [
        '# Спорит с решениями — записи, с которыми задача спорит',
        'Ответь на спор по основе пункта (навык qed-task, «Спор с прошлым решением»): спорит с фактом — до правки строка «раньше так, потому что …; сохраню …»; проверит догадку — сделай и проверь её по ходу; меняет твой выбор — сделай и скажи строкой. Основа не записана — выведи её из записи. Снятое не поднимай.',
        '- D-2026-10-19-T001 «Кэш в памяти процесса» · 19.10.2026 · действует — кэш в памяти → тут два процесса',
        '  спорит с фактом — факт: один процесс приложения (код)',
        '  запись: .qed/decisions/D-2026-10-19-T001.md',
        '- D-2026-10-15-T001 «',
      ].join('\n'),
    );
    expect(ctx).toContain('  основа не записана — выведи её из «Что опровергнет решение», `revisit_when` и «Не проверено» записи\n');
    // the task comes to build on a record that revised the first one: settled, in «Связи» and the block alike
    makeRecord(root, { id: 'D-2026-10-21-T001', task: 'T-001', title: 'Кэш общий', body: '## Решение\nОбщий кэш.\n\n## Пересматривает\n- D-2026-10-19-T001: кэш общий для процессов\n' });
    writeTask(root, { ...readTask(root, 'T-002'), builds_on: [{ decision: 'D-2026-10-21-T001', reason: '' }] });
    const after = await start();
    expect(after).toContain('- противоречит решению D-2026-10-19-T001 «Кэш в памяти процесса» · уже пересмотрено в D-2026-10-21-T001 «Кэш общий» — кэш в памяти');
    expect(after).toContain('- D-2026-10-19-T001 «Кэш в памяти процесса» · уже пересмотрено в D-2026-10-21-T001 «Кэш общий»: тревога снята — кэш в памяти → тут два процесса\n');
    expect(after).not.toContain('  спорит с фактом — факт: один процесс');
    expect(after.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
  });

  it('the records the task builds on come as footings: a few lines each, read whole by the session; the card shows them in «Связи»', async () => {
    const root = fixtureRepo();
    analysisRecord(root, 'D-2026-10-20-T001');
    writeTask(root, { ...readTask(root, 'T-002'), builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат уже выбран' }] });
    const ctx = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    expect(ctx).toContain('## Связи\n- опирается на D-2026-10-20-T001 «Формат хранения — markdown» — формат уже выбран\n- входит в T-001');
    expect(ctx).toContain(
      [
        '# Опоры — записи, на которые задача опирается',
        'Прочитай каждую целиком до работы: там выбор, отвергнутые варианты и что не проверено.',
        '- D-2026-10-20-T001 «Формат хранения — markdown» · 20.10.2026 · действует — Markdown на сущность.',
        '  почему опирается: формат уже выбран',
        '  запись: .qed/decisions/D-2026-10-20-T001.md · разбор: .qed/analysis/T-001.md',
        '',
        '# Может касаться задачи',
      ].join('\n'),
    );
    // the footing is not a candidate again; the other record of T-001 is
    expect(ctx.slice(ctx.indexOf('# Может касаться задачи'))).not.toContain('D-2026-10-20-T001');
    expect(ctx).toContain('· D-2026-10-15-T001 «');
  });

  it('a card of ~8.5k gives up the end of «Заметки» so the record it builds on stays in full; fields and «Связи» whole', async () => {
    const root = fixtureRepo();
    analysisRecord(root, 'D-2026-10-20-T001');
    const t = readTask(root, 'T-002');
    const notes = Array.from({ length: 87 }, (_, i) => `23.10.2026 12:${String(i % 60).padStart(2, '0')} — заметка номер ${i + 1} о ходе работы над кэшем`).join('\n\n');
    writeTask(root, { ...t, builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат уже выбран' }], body: t.body.replace('## Заметки\n', `## Заметки\n${notes}\n`) });
    const titleOf = titleLookup(listTasks(root), listRecords(root));
    const whole = renderCard(readTask(root, 'T-002'), titleOf);
    expect(whole.length).toBeGreaterThan(8400);
    expect(whole.length).toBeLessThan(8800);
    const ctx = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(ctx).toContain('название: Кэш ответов API\nвид: реализация\nстатус: в работе\n');
    expect(ctx).toContain('## Задача\nОтветы внешнего API кэшировать на 60 секунд, чтобы не упираться в лимит запросов.\n');
    expect(ctx).toContain('## Связи\n- опирается на D-2026-10-20-T001 «Формат хранения — markdown» — формат уже выбран\n- входит в T-001');
    expect(ctx).toContain('## Критерии готовности\n- [ ] повторный запрос в пределах 60 с не ходит в сеть\n');
    // the notes: their start, cut from the end with « …»
    expect(ctx).toContain('## Заметки\n23.10.2026 12:00 — заметка номер 1 о ходе работы над кэшем\n');
    const lastNote = (c: string): number => Math.max(...[...c.matchAll(/заметка номер (\d+) /g)].map((m) => Number(m[1])));
    expect(lastNote(ctx)).toBeLessThan(87);
    expect(ctx).toMatch(/над кэшем …\n\n# Опоры — записи, на которые задача опирается\n/);
    // the footing — whole, and the candidate after it
    expect(ctx).toContain('  почему опирается: формат уже выбран\n  запись: .qed/decisions/D-2026-10-20-T001.md · разбор: .qed/analysis/T-001.md\n');
    expect(ctx).toContain('· D-2026-10-15-T001 «');
    // without what it builds on the card keeps more of its notes
    writeTask(root, { ...readTask(root, 'T-002'), builds_on: undefined });
    const plain = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    expect(plain.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(lastNote(plain)).toBeGreaterThan(lastNote(ctx));
  });

  it('when the notes are not enough, the end of the description gives way too', async () => {
    const root = fixtureRepo();
    analysisRecord(root, 'D-2026-10-20-T001');
    const t = readTask(root, 'T-002');
    const text = Array.from({ length: 140 }, (_, i) => `строка описания номер ${i + 1}: кэшировать ответы внешнего API`).join('\n');
    writeTask(root, {
      ...t,
      builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат уже выбран' }],
      body: t.body.replace('Ответы внешнего API кэшировать на 60 секунд, чтобы не упираться в лимит запросов.', text).replace('## Заметки\n', '## Заметки\nодна заметка\n'),
    });
    const ctx = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(ctx).toContain('## Задача\nстрока описания номер 1: кэшировать ответы внешнего API\n');
    expect(ctx).not.toContain('строка описания номер 140:');
    expect(ctx).toMatch(/внешнего API …\n\n## Связи\n- опирается на D-2026-10-20-T001/);
    expect(ctx).toContain('## Заметки\n…\n\n# Опоры'); // gone first, wholly
    expect(ctx).toContain('  почему опирается: формат уже выбран\n');
  });

  it('«Связи» of the session context mark a linked analysis not closed yet; the card file does not', async () => {
    const root = fixtureRepo();
    const mk = (title: string, over: Partial<Task>) => writeTask(root, { ...newTask(root, { title }), ...over });
    mk('Выяснить, где хранить кэш', { kind: 'analysis', status: 'doing' }); // T-004
    mk('Сравнить очереди', { kind: 'analysis' }); // T-005, in the queue
    mk('Выбрать формат', { kind: 'analysis', status: 'done' }); // T-006
    mk('Обычная задача', { status: 'doing' }); // T-007
    writeTask(root, { ...readTask(root, 'T-002'), related: ['T-004', 'T-005', 'T-006'], depends_on: ['T-007'], link_reasons: { 'T-004': 'тот же кэш → смотреть вместе' } });
    const ctx = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' })));
    expect(ctx).toContain('- зависит от T-007 «Обычная задача»\n');
    expect(ctx).toContain('- связана с T-004 «Выяснить, где хранить кэш» (анализ, в работе) — тот же кэш → смотреть вместе\n');
    expect(ctx).toContain('- связана с T-005 «Сравнить очереди» (анализ, в очереди)\n');
    expect(ctx).toContain('- связана с T-006 «Выбрать формат»\n');
    expect(readTask(root, 'T-002').body).not.toContain('(анализ');
    expect(renderCard(readTask(root, 'T-002'))).not.toContain('(анализ'); // the card alone, without the live notes
  });

  it('the mark comes from the live card: in a task worktree through the main checkout', async () => {
    const main = fixtureRepo();
    writeTask(main, { ...newTask(main, { title: 'Выяснить, где хранить кэш' }), kind: 'analysis' }); // T-004, in the queue
    commitAt(main, 'T-004: анализ', '2026-10-21T12:00:00+03:00');
    const wt = taskWorktree(main, 'T-002');
    writeTask(main, { ...readTask(main, 'T-004'), status: 'doing' }); // started meanwhile; the copy in the worktree still says «в очереди»
    writeTask(wt, { ...readTask(wt, 'T-002'), related: ['T-004'] });
    const ctx = ctxOf(await runHook('session-start', hookPayload('session-start', { cwd: wt }), env({ QED_TASK: 'T-002' })));
    expect(ctx).toContain('- связана с T-004 «Выяснить, где хранить кэш» (анализ, в работе)\n');
  });

  it('in a task worktree the records of the main checkout it builds on come in too', async () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-002');
    analysisRecord(main, 'D-2026-10-21-T001'); // closed after the worktree was made
    writeTask(wt, { ...readTask(wt, 'T-002'), builds_on: [{ decision: 'D-2026-10-21-T001', reason: 'формат уже выбран' }] });
    const r = await runHook('session-start', hookPayload('session-start', { cwd: wt }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toBe('');
    const ctx = ctxOf(r);
    expect(ctx).toContain('- опирается на D-2026-10-21-T001 «Формат хранения — markdown» — формат уже выбран\n');
    expect(ctx).toContain('- D-2026-10-21-T001 «Формат хранения — markdown» · 21.10.2026 · действует — Markdown на сущность.\n');
    // only the main checkout has it: the whole path to read it there
    expect(ctx).toContain(`  запись: ${path.join(main, '.qed', 'decisions', 'D-2026-10-21-T001.md')} · разбор: .qed/analysis/T-001.md (в основной папке)\n`);
    expect(ctx).toContain(`Полное оглавление решений: ${path.join(main, '.qed', 'INDEX.md')}\n`);
    expect(readSession(wt, SID)!.kind).toBe('task');
  });

  it('the session is told the kind at its start; after a change the user’s next prompt carries the new rules once; a report of background work does not', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const prompt = () => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: 'продолжай' }), e);
    const report = () => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n<task-id>a1</task-id>\n</task-notification>' }), e);
    await runHook('session-start', hookPayload('session-start', { cwd: root }), e);
    expect(readSession(root, SID)!.kind).toBe('task');
    expect((await prompt()).stdout).toBe('');
    setKind(root, 'analysis');
    // a turn Claude Code started because a subagent reported back is no prompt of the user: the change waits
    expect((await report()).stdout).toBe('');
    expect(readSession(root, SID)!.kind).toBe('task');
    let r = await prompt();
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: NOTICE_ANALYSIS } });
    expect(readSession(root, SID)).toMatchObject({ kind: 'analysis', state: 'running' });
    expect((await prompt()).stdout).toBe(''); // told once
    // other events keep what the session was told
    await runHook('stop', hookPayload('stop', { cwd: root }), e);
    await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
    expect(readSession(root, SID)!.kind).toBe('analysis');
    setKind(root, undefined);
    r = await prompt();
    expect(ctxOf(r)).toBe(NOTICE_TASK);
    expect(readSession(root, SID)!.kind).toBe('task');
    for (const n of [NOTICE_ANALYSIS, NOTICE_TASK]) expect(claimsDone(n)).toBe(false);
    // a new start (/clear) tells the current kind with the card: no notice after it
    setKind(root, 'analysis');
    await runHook('session-start', hookPayload('session-start', { cwd: root, source: 'clear' }), e);
    expect(readSession(root, SID)!.kind).toBe('analysis');
    expect((await prompt()).stdout).toBe('');
  });

  it('a session never told a kind (started before this version) hears the rules of an analysis once, an implementation silently; an unreadable card changes nothing', async () => {
    const root = fixtureRepo();
    writeSession(root, { session_id: SID, task: 'T-002', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: root });
    const e = env({ QED_TASK: 'T-002' });
    expect((await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e)).stdout).toBe('');
    expect(readSession(root, SID)!.kind).toBe('task');
    writeSession(root, { session_id: SID, task: 'T-002', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: root });
    setKind(root, 'analysis');
    const first = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
    expect(ctxOf(first)).toBe('QED: задача T-002 «Кэш ответов API» — анализ: код проекта не меняй, выводы пиши сразу в .qed/analysis/T-002.md.');
    expect(claimsDone(ctxOf(first))).toBe(false);
    expect(readSession(root, SID)!.kind).toBe('analysis');
    expect((await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e)).stdout).toBe(''); // told once
    fs.writeFileSync(path.join(root, '.qed', 'tasks', 'T-002.md'), 'no frontmatter', 'utf8');
    expect((await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e)).stdout).toBe('');
    expect(readSession(root, SID)!.kind).toBe('analysis');
    // a chat without a task: nothing to tell
    const chat = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, session_id: SID2 }), env());
    expect(chat.stdout).toBe('');
    expect(readSession(root, SID2)!.kind).toBeUndefined();
    // a kind told about another task is no kind of this one: no «сменился» when the session is bound to T-003
    writeSession(root, { ...readSession(root, SID2)!, task: 'T-002', kind: 'analysis' });
    const bound = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, session_id: SID2 }), env({ QED_TASK: 'T-003' }));
    expect(bound.stdout).toBe('');
    expect(readSession(root, SID2)).toMatchObject({ task: 'T-003', kind: 'task' });
  });

  it('the model profile the board launched the session on (T-081) and its style of answers (T-223) outlive every rewrite of its file by a hook', async () => {
    const root = fixtureRepo();
    writeSession(root, { session_id: SID, task: 'T-002', state: 'waiting', started: nowIso(), updated: nowIso(), cwd: root, profile: 'a1b2c3d4', prompt_fresh: true, answer_style: 'adhd' });
    const e = env({ QED_TASK: 'T-002' });
    await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
    expect(readSession(root, SID)).toMatchObject({ state: 'running', profile: 'a1b2c3d4', prompt_fresh: true, answer_style: 'adhd' });
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: 'Вот так.' }), e);
    expect(readSession(root, SID)).toMatchObject({ state: 'waiting', profile: 'a1b2c3d4', prompt_fresh: true, answer_style: 'adhd' });
    // a session the board launched on no profile gets none from a hook
    await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, session_id: SID2 }), e);
    expect(readSession(root, SID2)!.profile).toBeUndefined();
  });
});

describe('hook: tasks in work nearby, records closed since the start, no git (T-059)', () => {
  const ctxOf = (r: HookResult): string => JSON.parse(r.stdout).hookSpecificOutput.additionalContext;

  it('tasks in work linked either way: the link written in the other card counts; done ones and unlinked ones do not', () => {
    const root = fixtureRepo();
    const mk = (title: string, over: Partial<Task>) => writeTask(root, { ...newTask(root, { title }), ...over });
    mk('Сброс кэша по таймеру', { status: 'doing', related: ['T-002'], body: '## Задача\nСброс кэша по таймеру\nсбрасывать кэш раз в минуту по таймеру\n' }); // T-004
    mk('Часть кэша', { status: 'doing', parent: 'T-002' }); // T-005
    mk('Закрытая связанная', { status: 'done', related: ['T-002'] }); // T-006
    mk('Не связана', { status: 'doing' }); // T-007
    makeRecord(root, { id: 'D-2026-10-20-T001', task: 'T-001' });
    mk('Тот же формат', { status: 'doing', builds_on: [{ decision: 'D-2026-10-20-T001', reason: '' }] }); // T-008
    writeTask(root, { ...readTask(root, 'T-002'), builds_on: [{ decision: 'D-2026-10-20-T001', reason: 'формат' }] });
    const t = readTask(root, 'T-002');
    const near = nearbyTasks(t, liveTasks(root, t), root);
    expect(near.map((n) => [n.task.id, n.how])).toEqual([
      ['T-005', 'входит в эту задачу'],
      ['T-004', 'связана с ней'],
      ['T-008', 'опирается на ту же запись D-2026-10-20-T001'],
    ]);
    expect(renderNearby(near[1])).toBe('- T-004 «Сброс кэша по таймеру» — связана с ней\n  сбрасывать кэш раз в минуту по таймеру');
    // the context block
    const ctx = sessionStartContext(root, 'T-002', { stdout: '', stderr: '' });
    expect(ctx).toContain('# В работе рядом\nЭти задачи сейчас в работе и связаны с этой: прежде чем менять общие файлы, посмотри их правки.\n- T-005 «Часть кэша» — входит в эту задачу\n');
    expect(ctx).not.toContain('T-006 «Закрытая');
    expect(ctx).not.toContain('T-007 «Не связана»');
  });

  it('T-094: the pictures of the task — absolute paths in the main checkout from its worktree, right after the card; none — no block', () => {
    const main = fixtureRepo();
    const wt = taskWorktree(main, 'T-002');
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(sessionStartContext(wt, 'T-002', { stdout: '', stderr: '' })).not.toContain(IMAGES_HEADER);
    // the server writes them into the main checkout when the task is made; a stray file there is not a picture of it
    expect(addTaskImages(main, 'T-002', [{ ext: 'png', bytes: png }, { ext: 'jpg', bytes: png }])).toEqual(['1.png', '2.jpg']);
    fs.writeFileSync(path.join(main, '.qed', 'images', 'T-002', 'заметка.txt'), 'x');
    const dir = path.join(main, '.qed', 'images', 'T-002');
    const ctx = sessionStartContext(wt, 'T-002', { stdout: '', stderr: '' });
    const block = `${IMAGES_HEADER}
${IMAGES_RULE}
- ${path.join(dir, '1.png')}
- ${path.join(dir, '2.jpg')}`;
    expect(ctx).toContain(block);
    expect(ctx).not.toContain('заметка.txt');
    // before the past decisions: the person's own material comes with the card
    expect(ctx.indexOf(IMAGES_HEADER)).toBeLessThan(ctx.indexOf('Полное оглавление решений'));
    expect(IMAGES_RULE).not.toMatch(DONE_MARKER_RE);
    // a huge description gives way, the pictures do not
    writeTask(wt, { ...readTask(wt, 'T-002'), body: `## Задача
${'длинное описание задачи '.repeat(800)}
` });
    const big = sessionStartContext(wt, 'T-002', { stdout: '', stderr: '' });
    expect(big.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
    expect(big).toContain(block);
  });

  it('a task in work with its own worktree: its live card there, its folder named', () => {
    const main = fixtureRepo();
    writeTask(main, { ...newTask(main, { title: 'Параллельная задача' }), status: 'doing' }); // T-004
    commitAt(main, 'T-004: карточка', '2026-10-21T12:00:00+03:00');
    const wt4 = taskWorktree(main, 'T-004');
    const wt2 = taskWorktree(main, 'T-002');
    // the link is written in T-004's live card only — in its worktree
    writeTask(wt4, { ...readTask(wt4, 'T-004'), related: ['T-002'] });
    const t = readTask(wt2, 'T-002');
    const near = nearbyTasks(t, liveTasks(wt2, t), wt2);
    expect(near.map((n) => [n.task.id, n.folder])).toEqual([['T-004', path.join(main, '.qed', 'wt', 'T-004')]]);
    expect(renderNearby(near[0])).toBe(`- T-004 «Параллельная задача» — связана с ней; рабочая копия: ${path.join(main, '.qed', 'wt', 'T-004')}`);
  });

  it('the user\'s prompt is told the records of other tasks closed since the session last heard, once; its own and old rewritten ones never', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    await runHook('session-start', hookPayload('session-start', { cwd: root }), e);
    const heard = readSession(root, SID)!.records_told_at!;
    expect(Date.parse(heard)).toBeGreaterThan(0);
    const prompt = () => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: 'продолжай' }), e);
    expect((await prompt()).stdout).toBe('');
    // later: T-001 closes a record today; T-002 (this task) writes its own; an old record is rewritten by a merge
    const today = nowIso().slice(0, 10);
    makeRecord(root, { id: `D-${today}-T001`, task: 'T-001', title: 'Новый формат', body: '## Решение\nJSON вместо markdown: читать быстрее.\n' });
    makeRecord(root, { id: `D-${today}-T002`, task: 'T-002', title: 'Своё' });
    writeRecord(root, { ...readRecord(root, 'D-2026-10-15-T001') });
    makeRecord(root, { id: `D-${today}-T001-2`, task: 'T-001', title: 'Черновик', status: 'draft' });
    const r = await prompt();
    expect(r.stderr).toBe('');
    expect(ctxOf(r)).toBe(
      [
        'QED: с начала сессии закрыты задачи — их записи решений могут касаться твоей работы:',
        `- D-${today}-T001 «Новый формат» · T-001 «Хранилище задач и решений в репо» — JSON вместо markdown: читать быстрее. (запись: .qed/decisions/D-${today}-T001.md)`,
      ].join('\n'),
    );
    expect(claimsDone(ctxOf(r))).toBe(false);
    expect(Date.parse(readSession(root, SID)!.records_told_at!)).toBeGreaterThan(Date.parse(heard));
    expect((await prompt()).stdout).toBe(''); // told once
    // a report of background work is no prompt of the user: the news waits for one
    makeRecord(root, { id: `D-${today}-T001-3`, task: 'T-001', title: 'Ещё одно' });
    const report = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n</task-notification>' }), e);
    expect(report.stdout).toBe('');
    expect(ctxOf(await prompt())).toContain(`- D-${today}-T001-3 «Ещё одно»`);
    // the notice alone, without a session: nothing before the time, more than five are counted
    expect(closedSinceNotice(root, 'T-002', 'не время')).toBe('');
    for (let i = 4; i <= 9; i++) makeRecord(root, { id: `D-${today}-T001-${i}`, task: 'T-001', title: `Запись ${i}` });
    const many = closedSinceNotice(root, 'T-002', heard);
    expect(many.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(LIMITS.closedNoticeRecords);
    expect(many).toMatch(/\n… и ещё 3 — в оглавлении \.qed\/INDEX\.md$/);
  });

  it('T-203: a user asking for a second opinion after work gets the board command', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    await runHook('session-start', hookPayload('session-start', { cwd: root }), e);
    for (const prompt of ['спроси второе мнение после работы', 'ВТОРОЕ МНЕНИЕ ПОСЛЕ РАБОТЫ!', 'второе мнение\nпосле работы']) {
      const ctx = ctxOf(await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt }), e));
      expect(ctx, prompt).toContain('`qed review T-002 --after`');
      expect(ctx).toContain('`qed review T-002` сразу');
      expect(claimsDone(ctx)).toBe(false);
    }
    for (const prompt of ['проверь контакты', 'второе мнение сейчас', 'посмотри второе мнение после выходных', 'второе мнение после работы_1']) {
      expect((await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt }), e)).stdout, prompt).toBe('');
    }
    // a report of background work is no prompt of the person
    expect((await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>второе мнение после работы</task-notification>' }), e)).stdout).toBe('');
  });

  it('the kind notice and the closed records ride together on one prompt', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    await runHook('session-start', hookPayload('session-start', { cwd: root }), e);
    writeTask(root, { ...readTask(root, 'T-002'), kind: 'analysis', kind_manual: true });
    makeRecord(root, { id: `D-${nowIso().slice(0, 10)}-T001`, task: 'T-001', title: 'Новый формат' });
    const ctx = ctxOf(await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e));
    expect(ctx).toMatch(/^QED: вид задачи T-002 «Кэш ответов API» сменился: теперь анализ — .+\n\nQED: с начала сессии закрыты задачи — /s);
  });

  it('the session start runs no git: the selection code imports none, and the start is fast on a large board', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const related = fs.readFileSync(path.join(here, 'related.ts'), 'utf8');
    expect(related).not.toMatch(/from '\.\.\/shared\/git\.js'/);
    expect(related).not.toMatch(/GitTimes|isStale|diffNames/);
    const root = fixtureRepo();
    for (let i = 4; i <= 80; i++) newTask(root, { title: `Задача номер ${i} про кэш, сессии и записи` });
    for (let i = 1; i <= 80; i++) makeRecord(root, { id: `D-2026-10-${String((i % 28) + 1).padStart(2, '0')}-T${String(i + 100).padStart(3, '0')}`, task: `T-${String(i + 100).padStart(3, '0')}`, title: `Решение ${i} про кэш`, files: ['src/a.ts', 'src/b.ts'] });
    const t0 = performance.now();
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    // 160 synchronous file reads under parallel full-suite load on Windows can exceed 1 s; 5 s still catches per-record git spawns
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(ctxOf(r).length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
  });
});

describe('hook session state', () => {
  it('maps events to states', () => {
    expect(stateFor('user-prompt-submit', {})).toBe('running');
    expect(stateFor('stop', {})).toBe('waiting');
    expect(stateFor('session-end', {})).toBe('ended');
    expect(stateFor('notification', { notification_type: 'permission_prompt' })).toBe('needs_input');
    expect(stateFor('notification', { notification_type: 'elicitation_dialog' })).toBe('needs_input');
    expect(stateFor('notification', { notification_type: 'agent_needs_input' })).toBe('needs_input');
    expect(stateFor('notification', { notification_type: 'idle_prompt' })).toBe('waiting');
    expect(stateFor('notification', { notification_type: 'auth_success' })).toBeUndefined();
  });

  it('T-119: SessionStart by its source — a launch works, /clear and a switch by /resume wait, a compaction keeps what was', () => {
    expect(stateFor('session-start', {})).toBe('running');
    expect(stateFor('session-start', { source: 'startup' })).toBe('running');
    expect(stateFor('session-start', { source: 'resume' }, { state: 'ended' })).toBe('running');
    expect(stateFor('session-start', { source: 'resume' }, { state: 'running' }, true)).toBe('waiting');
    expect(stateFor('session-start', { source: 'fork' }, null, true)).toBe('waiting');
    expect(stateFor('session-start', { source: 'clear' })).toBe('waiting');
    expect(stateFor('session-start', { source: 'clear' }, { state: 'waiting' })).toBe('waiting');
    // a prompt of the new conversation got there before its start
    expect(stateFor('session-start', { source: 'clear' }, { state: 'running' })).toBe('running');
    for (const state of ['running', 'waiting', 'background', 'limit', 'needs_input'] as const) expect(stateFor('session-start', { source: 'compact' }, { state })).toBe(state);
    expect(stateFor('session-start', { source: 'compact' })).toBe('waiting');
    expect(stateFor('session-start', { source: 'compact' }, { state: 'ended' })).toBe('waiting');
  });

  it('T-209: a compaction inside a subagent (its own worktree with .qed/) is no event of the session — no file, no card, no context', async () => {
    // subagent worktree under .claude/worktrees, the session's id, agent_id
    const agentCopy = fixtureRepo();
    const sessions = readTask(agentCopy, 'T-002').sessions;
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port), QED_SESSION: SID });
      const r = await runHook('session-start', hookPayload('session-start', { cwd: agentCopy, source: 'compact', agent_id: 'a07b4f56cb1b6c577', agent_type: 'general-purpose' }), e);
      expect(r.stdout).toBe('');
    });
    expect(bodies).toEqual([]);
    expect(readSession(agentCopy, SID)).toBeNull();
    expect(readTask(agentCopy, 'T-002').sessions).toEqual(sessions);
    // the session's own compaction (no agent_id) still counts
    await runHook('session-start', hookPayload('session-start', { cwd: agentCopy, source: 'compact' }), env({ QED_TASK: 'T-002' }));
    expect(readSession(agentCopy, SID)).not.toBeNull();
  });

  it('T-119: after /compact, a compaction while idle, /clear and /resume of another conversation the session waits, as the terminal does', async () => {
    const root = fixtureRepo();
    const SID3 = '3c4d5e6f-7081-4b9c-8d1e-2f3a4b5c6d7f';
    const bodies = await withHookServer(async (port) => {
      // the board's terminal: QED_SESSION is the id it was started with
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port), QED_SESSION: SID });
      const run = (event: string, fixture: string, patch: Record<string, unknown> = {}) => runHook(event, hookPayload(fixture, { cwd: root, ...patch }), e);
      const stateOf = (sid: string) => readSession(root, sid)!.state;
      await run('session-start', 'session-start');
      await run('user-prompt-submit', 'user-prompt-submit', { prompt: 'сделай кэш' });
      // compacted mid-turn: Claude works on
      await run('session-start', 'session-start', { source: 'compact' });
      expect(stateOf(SID)).toBe('running');
      await run('stop', 'stop', { last_assistant_message: 'Кэш на месте, тесты зелёные.' });
      // /compact, or «Compacted while idle»: PreCompact, SessionStart compact, PostCompact — no prompt, no Stop (2.1.314)
      await run('session-start', 'session-start', { source: 'compact' });
      expect(stateOf(SID)).toBe('waiting');
      // /clear: SessionEnd clear, then the new conversation's SessionStart under a new id — no prompt, no Stop
      await run('session-end', 'session-end', { reason: 'clear' });
      await run('session-start', 'session-start', { source: 'clear', session_id: SID2 });
      expect(stateOf(SID2)).toBe('waiting');
      // /resume of another conversation in the same terminal
      await run('session-end', 'session-end', { reason: 'resume', session_id: SID2 });
      await run('session-start', 'session-start', { source: 'resume', session_id: SID3 });
      expect(stateOf(SID3)).toBe('waiting');
      // the board goes on with the terminal's own conversation (`claude --resume`): its first message comes with it
      await run('session-start', 'session-start', { source: 'resume' });
      expect(stateOf(SID)).toBe('running');
    });
    expect(bodies.filter((b) => b.event === 'session-start').map((b) => [(b.payload as Record<string, unknown>).source, b.state])).toEqual([
      ['startup', 'running'],
      ['compact', 'running'],
      ['compact', 'waiting'],
      ['clear', 'waiting'],
      ['resume', 'waiting'],
      ['resume', 'running'],
    ]);
  });

  it('a turn that ends with background work still running waits for it, not for the user', () => {
    expect(stateFor('stop', JSON.parse(hookPayload('stop-background')))).toBe('background');
    // a question asked meanwhile does not call while the work runs (T-209)
    expect(stateFor('stop', JSON.parse(hookPayload('stop-background', { last_assistant_message: ASK })))).toBe('background');
    expect(stateFor('stop', JSON.parse(hookPayload('stop', { background_tasks: [] })))).toBe('waiting');
    // the idle notice a minute later keeps the wait whatever runs: the Stop counted only work that reports back by
    // itself, a server left running is no wait (T-077)
    const idle = { notification_type: 'idle_prompt' };
    expect(stateFor('notification', idle, { state: 'background', background_kinds: ['subagent', 'shell'] })).toBeUndefined();
    expect(stateFor('notification', idle, { state: 'background', background_kinds: ['MCP task'] })).toBeUndefined();
    expect(stateFor('notification', idle, { state: 'background', background_kinds: ['shell', 'monitor'] })).toBeUndefined();
    expect(stateFor('notification', idle, { state: 'background' })).toBeUndefined();
    expect(stateFor('notification', idle, { state: 'running' })).toBe('waiting');
    expect(stateFor('notification', { notification_type: 'permission_prompt' }, { state: 'background', background_kinds: ['subagent'] })).toBe('needs_input');
  });

  it('T-077: a dev server left in the background is no wait — Claude waits for the user at once', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const server = { id: 'b1', type: 'shell', status: 'running', description: 'Сервер интерфейса', command: 'npm run dev:ui' };
    await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [server], last_assistant_message: 'Поднял сервер интерфейса на 5173.' }), e);
    const s = readSession(root, SID)!;
    expect(s.state).toBe('waiting');
    expect(s.background_kinds).toBeUndefined();
  });

  it('T-077: a command Claude waits for keeps the wait through the idle notice, «Тебе: пока ничего» asks nothing; it reports back → running', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      const run = { id: 'b1', type: 'shell', status: 'running', description: 'Прогон на сервере', command: `ssh root@203.0.113.7 'until grep -q END run.log; do sleep 15; done'` };
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [run], last_assistant_message: 'Жду конец прогона (09:43).\n\nТебе: пока ничего.' }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'background', background_kinds: ['shell'] });
      expect(readSession(root, SID)!.last_ask).toBeUndefined();
      await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'background', background_kinds: ['shell'] });
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' }), e);
      expect(readSession(root, SID)!.state).toBe('running');
      expect(readSession(root, SID)!.background_kinds).toBeUndefined();
    });
    expect(bodies.map((b) => [b.event, b.state, b.background_kinds])).toEqual([
      ['stop', 'background', ['shell']],
      ['notification', 'background', ['shell']],
      ['user-prompt-submit', 'running', undefined],
    ]);
  });

  it('T-215: a page published with Artifact is no wait — the question calls at once; the session file shows what the Stop listed', async () => {
    const root = fixtureRepo();
    // the subscription Claude Code 2.1.319 keeps to the page till the session ends (T-011)
    const watch = { id: 's7k2m9q4x', type: 'monitor', status: 'running', description: 'live updates for artifact https://example.invalid/code/artifact/0b1c2d (watch)' };
    const QUESTION = 'Тебе: выкладываю исправления полноты сейчас?';
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [watch], last_assistant_message: `Схема — на странице.\n\n${QUESTION}` }), e);
      const s = readSession(root, SID)!;
      expect(s).toMatchObject({ state: 'waiting', last_ask: QUESTION });
      expect(s.background_kinds).toBeUndefined();
      expect(s.background_tasks).toEqual([{ ...watch, seen: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), kind: 'watch' }]);
      // the next events keep the diagnostics of the last Stop
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: 'да' }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'running', background_tasks: s.background_tasks });
    });
    expect(bodies.map((b) => [b.event, b.state, b.last_ask, b.background_kinds])).toEqual([
      ['stop', 'waiting', QUESTION, undefined],
      ['user-prompt-submit', 'running', '', undefined],
    ]);
  });

  it('T-215: a monitor the Stops list longer than any monitor of Claude lives ends the wait — the question held since then calls', async () => {
    const root = fixtureRepo();
    // an MCP-less monitor whose description QED does not know: a monitor of Claude's would have expired within an hour
    const ws = { id: 's1', type: 'monitor', status: 'running', description: 'деплой: события' };
    const QUESTION = 'Тебе: выкладываю сейчас?';
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      // T-209: while a monitor of Claude's may run, the question waits
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [ws], last_assistant_message: `Жду события деплоя.\n\n${QUESTION}` }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'background', background_kinds: ['monitor'], last_ask: QUESTION });
      // two hours on: the same entry, first listed then
      const s = readSession(root, SID)!;
      const then = new Date(Date.now() - 2 * 3600_000).toISOString();
      writeSession(root, { ...s, background_tasks: s.background_tasks!.map((x) => ({ ...x, seen: then })) });
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n<task-id>s1</task-id>\n<summary>Monitor event</summary>\n</task-notification>' }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [ws], last_assistant_message: 'Событие без последствий.' }), e);
      const after = readSession(root, SID)!;
      expect(after).toMatchObject({ state: 'waiting', last_ask: QUESTION });
      expect(after.background_tasks).toEqual([{ ...ws, seen: then, kind: 'watch' }]);
    });
    expect(bodies.map((b) => [b.event, b.state, b.last_ask])).toEqual([
      ['stop', 'background', QUESTION],
      ['user-prompt-submit', 'running', QUESTION],
      ['stop', 'waiting', QUESTION],
    ]);
  });

  it('T-132: the offer to close the task while an agent runs is no call — the session waits for the agent; at the end of the work it calls', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    // a fork agent in the background, «Готово и запущено» blocked by QED, then
    // the answer to the block ends with the offer to close the task
    const fork = { id: 'a84b5c313719e7714', type: 'subagent', status: 'running', description: 'Редизайн: мгновенная подмена токена', agent_type: 'fork' };
    const CLOSE = 'Тебе: закрыть задачу — кнопка «Готово» или «закрой задачу»; иначе держу открытой, как просил.';
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      const stop = (patch: Record<string, unknown>) => runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [fork], ...patch }), e);
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: 'делай' }), e);
      const blocked = await stop({ last_assistant_message: 'Готово и запущено: субагент строит новую систему.\n\nТебе: ничего прямо сейчас; задачу не закрываю.' });
      expect(JSON.parse(blocked.stdout).decision).toBe('block');
      await stop({ stop_hook_active: true, last_assistant_message: `Осталось по T-002: дождаться субагента. Жду фоновый субагент.\n\n${CLOSE}` });
      expect(readSession(root, SID)).toMatchObject({ state: 'background', background_kinds: ['subagent'] });
      expect(readSession(root, SID)!.last_ask).toBeUndefined();
      // the agent reports back; the work is over — now the offer calls
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n<task-id>a84b5c313719e7714</task-id>\n</task-notification>' }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [], last_assistant_message: `Новая система на тесте, замер — 0 пауз.\n\n${CLOSE}` }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'waiting', last_ask: CLOSE });
    });
    expect(bodies.map((b) => [b.event, b.state, b.last_ask])).toEqual([
      ['user-prompt-submit', 'running', ''],
      ['stop', 'running', ''],
      ['stop', 'background', ''],
      ['user-prompt-submit', 'running', ''],
      ['stop', 'waiting', CLOSE],
    ]);
  });

  it('T-100: a turn cut by the limit (StopFailure rate_limit) is «кончился лимит», not «Claude работает»; the idle notice keeps it; the next prompt → running', async () => {
    const root = fixtureRepo();
    const LIMIT_LINE = 'Claude Code: кончился лимит на 5 часов, сброс — 18:20 (UTC)';
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
      // Claude Code reads no output of this hook: the hook prints nothing
      expect(await runHook('stop-failure', hookPayload('stop-failure', { cwd: root }), e)).toEqual({ stdout: '', stderr: '' });
      expect(readSession(root, SID)).toMatchObject({ state: 'limit', last_message: LIMIT_LINE });
      await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
      expect(readSession(root, SID)!.state).toBe('limit');
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: 'продолжай' }), e);
      expect(readSession(root, SID)!.state).toBe('running');
    });
    expect(bodies.map((b) => [b.event, b.state])).toEqual([
      ['user-prompt-submit', 'running'],
      ['stop-failure', 'limit'],
      ['notification', 'limit'],
      ['user-prompt-submit', 'running'],
    ]);
    expect(bodies[1].last_message).toBe(LIMIT_LINE);
    // the error is no question: the hook leaves the open question to the server as it is
    expect('last_ask' in bodies[1]).toBe(false);
  });

  it('T-100: another API error ends the turn too — the user is waited for, the card says the error in Russian', async () => {
    expect(stateFor('stop-failure', { error: 'rate_limit' })).toBe('limit');
    expect(stateFor('stop-failure', { error: 'overloaded' })).toBe('waiting');
    expect(stateFor('stop-failure', { error: 'authentication_failed' })).toBe('waiting');
    expect(stateFor('stop-failure', {})).toBe('waiting');
    expect(stopFailureMessage({ error: 'rate_limit' })).toBe('Claude Code: кончился лимит');
    expect(stopFailureMessage({ error: 'server_error', last_assistant_message: '' })).toBe('Ошибка Claude Code: server_error');
    const root = fixtureRepo();
    const payload = hookPayload('stop-failure', { cwd: root, error: 'overloaded', last_assistant_message: 'API Error: 529 Overloaded. This is a server-side issue' });
    await runHook('stop-failure', payload, env({ QED_TASK: 'T-002' }));
    expect(readSession(root, SID)).toMatchObject({ state: 'waiting', last_message: 'Ошибка Claude Code: серверы Anthropic перегружены' });
  });

  it('T-222: a subagent whose turn the safeguards refused is no failure of the session — Claude works on, no «ждёт тебя», no POST', async () => {
    // a background subagent two levels deep, refused while the session's own turn ran on —
    // StopFailure under the session's id with the subagent's agent_id, while the session's own turn ran on
    const root = fixtureRepo();
    const refused = {
      cwd: root,
      error: 'invalid_request',
      last_assistant_message: "API Error: Opus 5.5's safeguards flagged this session (https://www.anthropic.com/legal/aup).",
    };
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port), QED_SESSION: SID });
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
      const before = readSession(root, SID);
      expect(before!.state).toBe('running');
      const r = await runHook('stop-failure', hookPayload('stop-failure', { ...refused, agent_id: 'ad098a95d2fc3fb57', agent_type: 'general-purpose' }), e);
      expect(r).toEqual({ stdout: '', stderr: '' });
      expect(readSession(root, SID)).toEqual(before);
      // the session's own refusal (no agent_id) still ends its turn
      await runHook('stop-failure', hookPayload('stop-failure', refused), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'waiting', last_message: 'Ошибка Claude Code: защита модели отклонила запрос' });
    });
    expect(bodies.map((b) => [b.event, b.state])).toEqual([
      ['user-prompt-submit', 'running'],
      ['stop-failure', 'waiting'],
    ]);
  });

  it('T-209: a question asked while background work runs waits with it, stays through its reports and calls once nothing is left', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      const report = (id: string) => hookPayload('user-prompt-submit', { cwd: root, prompt: `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>` });
      await runHook('stop', hookPayload('stop-background', { cwd: root, last_assistant_message: `Запустил двух субагентов.\n${ASK}` }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'background', background_kinds: ['subagent', 'shell'], last_ask: ASK });
      await runHook('user-prompt-submit', report('a1'), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'running', last_ask: ASK });
      // the next turn asks nothing new and one subagent still runs: the question is still open, the wait goes on
      await runHook('stop', hookPayload('stop-background', { cwd: root, last_assistant_message: 'Первый вернулся, жду второго.' }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'background', last_ask: ASK });
      await runHook('user-prompt-submit', report('a2'), e);
      // the last one is back, the turn asks nothing new: the open question calls now
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [], last_assistant_message: 'Второй вернулся, итог в разборе.' }), e);
      expect(readSession(root, SID)).toMatchObject({ state: 'waiting', last_ask: ASK });
      // the user answers: the question is gone
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '60 с' }), e);
      expect(readSession(root, SID)!.last_ask).toBeUndefined();
      await runHook('stop', hookPayload('stop-background', { cwd: root, last_assistant_message: 'Поставил 60 с, жду третьего субагента.' }), e);
      expect(readSession(root, SID)!.state).toBe('background');
    });
    expect(bodies.map((b) => [b.event, b.state, b.last_ask])).toEqual([
      ['stop', 'background', ASK],
      ['user-prompt-submit', 'running', ASK],
      ['stop', 'background', ASK],
      ['user-prompt-submit', 'running', ASK],
      ['stop', 'waiting', ASK],
      ['user-prompt-submit', 'running', ''],
      ['stop', 'background', ''],
    ]);
  });

  it('waits for its subagents until the last one reports back', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      await runHook('stop', hookPayload('stop-background', { cwd: root }), e);
      let s = readSession(root, SID)!;
      expect(s).toMatchObject({ state: 'background', background_kinds: ['subagent', 'shell'], last_message: expect.stringContaining('Жду их ответов') });
      expect(s.last_ask).toBeUndefined();
      await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
      expect(readSession(root, SID)!.state).toBe('background');
      // a subagent reports back: Claude Code starts the turn by itself
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: '<task-notification>\n<task-id>ada00000000500002</task-id>\n</task-notification>' }), e);
      expect(readSession(root, SID)!.state).toBe('running');
      // the last one is back: nothing in the background, Claude asks the user
      await runHook('stop', hookPayload('stop', { cwd: root, background_tasks: [], session_crons: [] }), e);
      s = readSession(root, SID)!;
      expect(s).toMatchObject({ state: 'waiting', last_ask: ASK });
    });
    expect(bodies.map((b) => [b.event, b.state])).toEqual([
      ['stop', 'background'],
      ['notification', 'background'],
      ['user-prompt-submit', 'running'],
      ['stop', 'waiting'],
    ]);
  });

  it('walks a session through the fixture payloads', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    let r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
    expect(r.stdout).toBe('');
    expect(readSession(root, SID)!.state).toBe('running');

    r = await runHook('stop', hookPayload('stop', { cwd: root }), e);
    expect(r.stdout).toBe('');
    let s = readSession(root, SID)!;
    expect(s.state).toBe('waiting');
    expect(s.last_message).toContain('Посмотрел кэш');
    expect(s.last_ask).toBe(ASK);

    r = await runHook('notification', hookPayload('notification-permission', { cwd: root }), e);
    expect(r.stdout).toBe('');
    expect(readSession(root, SID)!.state).toBe('needs_input');

    r = await runHook('notification', hookPayload('notification-permission', { cwd: root, notification_type: 'auth_success' }), e);
    expect(readSession(root, SID)!.state).toBe('needs_input');

    r = await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
    expect(readSession(root, SID)!.state).toBe('waiting');

    r = await runHook('session-end', hookPayload('session-end', { cwd: root }), e);
    expect(r.stdout).toBe('');
    s = readSession(root, SID)!;
    expect(s.state).toBe('ended');
    expect(s.end_reason).toBe('prompt_input_exit');
    expect(s.ended).toBeTruthy();
    expect(s.last_message).toContain('Посмотрел кэш');
    expect(s.last_ask).toBe(ASK); // notifications and the end keep the open question
  });

  it('last_ask: Stop sets it from the message, a message without a question removes it, the user prompt clears it', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    await runHook('stop', hookPayload('stop', { cwd: root }), e);
    expect(readSession(root, SID)!.last_ask).toBe(ASK);
    // Stop without the message field (older Claude Code): nothing known → kept, like last_message
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: undefined }), e);
    expect(readSession(root, SID)!.last_ask).toBe(ASK);
    await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
    let raw = JSON.parse(fs.readFileSync(sessionPath(root, SID), 'utf8'));
    expect('last_ask' in raw).toBe(false);
    expect(raw.last_message).toContain('Посмотрел кэш');

    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: '**Тебе:** выбрать срок — 30 или 60 с.\nПодробности ниже.' }), e);
    expect(readSession(root, SID)!.last_ask).toBe('Тебе: выбрать срок — 30 или 60 с.');
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: 'Тесты зелёные, коммит сделан.' }), e);
    raw = JSON.parse(fs.readFileSync(sessionPath(root, SID), 'utf8'));
    expect('last_ask' in raw).toBe(false);
    const long = `Вопрос: ${'очень длинный вопрос '.repeat(30)}?`;
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: long }), e);
    expect(readSession(root, SID)!.last_ask!.length).toBeLessThanOrEqual(LIMITS.askChars);
  });

  it('last_ask is dropped when /clear or /resume replaces the conversation, kept on a plain resume or exit', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const ask = async () => readSession(root, SID)!.last_ask;
    await runHook('stop', hookPayload('stop', { cwd: root }), e);
    await runHook('session-start', hookPayload('session-start', { cwd: root, source: 'resume' }), e);
    expect(await ask()).toBe(ASK);
    await runHook('session-start', hookPayload('session-start', { cwd: root, source: 'clear' }), e);
    expect(await ask()).toBeUndefined();
    for (const reason of ['clear', 'resume']) {
      await runHook('stop', hookPayload('stop', { cwd: root }), e);
      await runHook('session-end', hookPayload('session-end', { cwd: root, reason }), e);
      expect(await ask()).toBeUndefined();
    }
    await runHook('stop', hookPayload('stop', { cwd: root }), e);
    await runHook('session-end', hookPayload('session-end', { cwd: root, reason: 'logout' }), e);
    expect(await ask()).toBe(ASK);
  });

  it('T-375: a late session-end hook never overwrites QED-managed end reasons or crashed on disk', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const stamp = '2026-12-24T19:41:37.000Z';

    expect(stateFor('session-end', { reason: 'other' }, { state: 'crashed', end_reason: 'exit 1' })).toBe('crashed');
    expect(stateFor('session-end', { reason: 'other' }, { state: 'ended', end_reason: END_REASON_CHAT_CLOSED })).toBe('ended');

    const protectedCases: Array<{ state: 'ended' | 'crashed'; end_reason: string }> = [
      { state: 'ended', end_reason: END_REASON_TASK_CLOSED },
      { state: 'ended', end_reason: END_REASON_CHAT_CLOSED },
      { state: 'ended', end_reason: END_REASON_IDLE },
      { state: 'ended', end_reason: END_REASON_KILLED },
      { state: 'ended', end_reason: END_REASON_SHUTDOWN },
      { state: 'crashed', end_reason: 'exit 1' },
    ];

    for (const c of protectedCases) {
      const written = writeSession(root, {
        session_id: SID,
        task: 'T-002',
        state: c.state,
        started: stamp,
        updated: stamp,
        ended: stamp,
        end_reason: c.end_reason,
        cwd: root,
      });
      for (const lateReason of ['other', 'prompt_input_exit', 'clear']) {
        const r = await runHook('session-end', hookPayload('session-end', { cwd: root, reason: lateReason }), e);
        expect(r.stderr).toBe('');
        expect(readSession(root, SID)).toMatchObject({
          state: c.state,
          end_reason: c.end_reason,
          ended: stamp,
          updated: written.updated,
        });
      }
    }

    // Live sessions and non-QED ended reasons still accept session-end updates normally
    writeSession(root, {
      session_id: SID,
      task: 'T-002',
      state: 'waiting',
      started: stamp,
      updated: stamp,
      cwd: root,
    });
    await runHook('session-end', hookPayload('session-end', { cwd: root, reason: 'prompt_input_exit' }), e);
    expect(readSession(root, SID)).toMatchObject({ state: 'ended', end_reason: 'prompt_input_exit' });

    await runHook('session-end', hookPayload('session-end', { cwd: root, reason: 'logout' }), e);
    expect(readSession(root, SID)).toMatchObject({ state: 'ended', end_reason: 'logout' });
  });

  it('truncates last_message to the limit and keeps the previous one when the field is missing', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const big = 'а'.repeat(1000);
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: big }), e);
    expect(readSession(root, SID)!.last_message).toHaveLength(LIMITS.lastMessageChars);
    const r = await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: undefined }), e);
    expect(r.stdout).toBe('');
    expect(readSession(root, SID)!.last_message).toHaveLength(LIMITS.lastMessageChars);
  });

  it('rewrites a broken session file', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(sessionPath(root, SID), '{not json', 'utf8');
    const r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toBe('');
    expect(readSession(root, SID)).toMatchObject({ task: 'T-002', state: 'running' });
  });

  it('keeps sessions of two doing tasks apart', async () => {
    const root = fixtureRepo();
    setTaskStatus(root, 'T-003', 'doing');
    await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID2 }), env({ QED_TASK: 'T-003' }));
    expect(readSession(root, SID)!.task).toBe('T-002');
    expect(readSession(root, SID2)!.task).toBe('T-003');
    expect(readTask(root, 'T-002').sessions).toEqual([SID]);
    expect(readTask(root, 'T-003').sessions).toEqual([SID2]);
    fs.writeFileSync(path.join(root, 'dirty.txt'), 'x');
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root, session_id: SID2 }), env({ QED_TASK: 'T-003' }));
    expect(JSON.parse(r.stdout).reason).toContain('T-003');
    expect(readSession(root, SID)!.state).toBe('running');
  });
});

// Transcript lines in the shape Claude Code 2.1.310 writes them (key order included): checked on live runs, T-050.
const TURN = 'dddddddd-0000-4000-8000-000000500080'; // the turn the user typed into
const NEXT = 'dddddddd-0000-4000-8000-000000500081'; // the turn Claude Code started from the queue
const at = (s: number): string => new Date(Date.UTC(2026, 9, 24, 15, 2, 0) + s * 1000).toISOString();
const line = {
  user: (promptId: string, content: unknown, s = 0) => ({ parentUuid: null, isSidechain: false, promptId, type: 'user', message: { role: 'user', content }, uuid: `u${s}`, timestamp: at(s) }),
  said: (text: string, s = 0) => ({ parentUuid: 'p', isSidechain: false, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, uuid: `a${s}`, timestamp: at(s) }),
  tool: (s = 0) => ({ parentUuid: 'p', isSidechain: false, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 20' } }] }, uuid: `t${s}`, timestamp: at(s) }),
  queue: (operation: 'enqueue' | 'remove' | 'dequeue', content?: string, s = 0, extra: Record<string, unknown> = {}) => ({ type: 'queue-operation', operation, timestamp: at(s), sessionId: SID, ...(content === undefined ? {} : { content }), ...extra }),
  stopped: (s = 0) => ({ parentUuid: 'p', isSidechain: false, type: 'system', subtype: 'stop_hook_summary', hookCount: 1, hookErrors: [], preventedContinuation: false, timestamp: at(s) }),
};

function transcriptFile(lines: object[]): string {
  const file = path.join(tmpDir('qed-transcript-'), `${SID}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return file;
}

const stopAt = (file: string, promptId?: string) => ({ transcript_path: file, ...(promptId ? { prompt_id: promptId } : {}) });

describe('hook: the turn runs the closing by the person’s words (T-140)', () => {
  const said = (content: object[], s = 1, extra: Record<string, unknown> = {}) => ({ ...line.tool(s), message: { role: 'assistant', content }, ...extra });
  const skill = (name: string) => ({ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: name } });
  const shell = (tool: string, command: string) => ({ type: 'tool_use', id: 'b1', name: tool, input: { command } });
  const run = (lines: Array<object | string>, promptId = TURN) => {
    const text = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
    return closingInTranscript(text, true, promptId);
  };

  it('the skill qed-done, a plugin’s one, or a step of the closing in Bash or PowerShell', () => {
    expect(run([line.user(TURN, 'закрой задачу'), said([skill('qed-done')])])).toBe(true);
    expect(run([line.user(TURN, 'закрой задачу'), said([skill('qed:qed-done')])])).toBe(true);
    expect(run([line.user(TURN, 'закрывай'), said([shell('Bash', 'cd /c/x && qed draft T-002')])])).toBe(true);
    expect(run([line.user(TURN, 'закрывай'), said([shell('PowerShell', 'qed.cmd done T-002')])])).toBe(true);
    expect(run([line.user(TURN, 'закрывай'), said([shell('Bash', 'PYTHONIOENCODING=utf-8 qed validate D-2026-11-01-T002 --run')])])).toBe(true);
    expect(run([line.user(TURN, 'закрывай'), said([shell('Bash', 'qed release show\nqed class T-002; echo "exit=$?"')])])).toBe(true);
  });

  it('the words of a step inside a string are no step: grep, a commit message, a test name', () => {
    expect(run([line.user(TURN, 'ищи'), said([shell('Bash', 'grep -n "qed done T-" SPEC.md')])])).toBe(false);
    expect(run([line.user(TURN, 'коммить'), said([shell('Bash', 'git commit -m "core: qed done T-042 пишет ответ"')])])).toBe(false);
    expect(run([line.user(TURN, 'прогони'), said([shell('Bash', 'npx vitest run src/core/done.test.ts -t "qed done"')])])).toBe(false);
    expect(run([line.user(TURN, 'справка'), said([shell('Bash', 'qed done --help')])])).toBe(false);
  });

  it('other work is not the closing: another skill or command, an agent’s call, the skills list, an earlier turn', () => {
    expect(run([line.user(TURN, 'заведи задачу'), said([skill('qed-task')]), said([shell('Bash', 'qed new --stdin')], 2)])).toBe(false);
    expect(run([line.user(TURN, 'прогони'), said([shell('Bash', 'npx vitest run src/core/done.test.ts')])])).toBe(false);
    expect(run([line.user(TURN, 'прогони'), said([skill('qed-done')], 1, { isSidechain: true })])).toBe(false);
    const shape = { type: 'api-request-shape', shape: { tools: [{ type: 'tool_use', name: 'Skill', description: 'qed-done: Закрытие задачи' }] } };
    expect(run([line.user(TURN, 'прогони'), shape])).toBe(false);
    // the closing ran in the turn before; this turn is the person's next word
    expect(run([line.user(NEXT, 'закрой'), said([skill('qed-done')]), line.stopped(2), line.user(TURN, 'нет, сначала поправь', 3), line.said('Поправил.', 4)])).toBe(false);
    expect(run([line.user(TURN, 'x'), '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"qed-d'])).toBe(false);
  });
});

describe('hook: a message the user typed while Claude worked (T-050)', () => {
  it('waits in the queue when the turn ends without taking it in — Claude Code starts the next turn with it', () => {
    // typed during the final answer: no tool call is left to take it in between
    const file = transcriptFile([
      line.user(TURN, 'Напиши список из 120 фактов о горах.'),
      line.queue('enqueue', 'Ответь одним словом ONE.', 3),
      line.queue('enqueue', 'Ответь одним словом TWO.', 5),
      line.said('1. Эверест — самая высокая вершина…', 95),
    ]);
    expect(queuedPrompts(stopAt(file, TURN))).toBe(2);
  });

  it('a message taken into the running turn between tool calls waits no more', () => {
    const file = transcriptFile([
      line.user(TURN, 'Запусти sleep 20 и ответь OK1.'),
      line.tool(3),
      line.queue('enqueue', 'Ответь одним словом PONG.', 7),
      line.user(TURN, [{ type: 'tool_result', tool_use_id: 't1', content: '' }], 25),
      line.queue('remove', 'Ответь одним словом PONG.', 25, { reason: 'absorbed_mid_turn', commandUuid: 'c1', deliveryId: 'd1' }),
      line.said('PONG', 26),
    ]);
    expect(queuedPrompts(stopAt(file, TURN))).toBe(0);
  });

  it('the turn started from the queue counts only what was typed during it', () => {
    const lines = [
      line.user(TURN, 'Напиши список из 120 фактов о горах.'),
      line.queue('enqueue', 'Ответь одним словом ONE.', 3),
      line.queue('enqueue', 'Ответь одним словом TWO.', 5),
      line.said('1. Эверест…', 95),
      line.queue('dequeue', undefined, 96),
      line.queue('dequeue', undefined, 96),
      line.stopped(95),
      line.user('bc1b43bf-0000-4000-8000-000000000001', 'Ответь одним словом ONE.', 96),
      line.user(NEXT, 'Ответь одним словом TWO.', 96),
      line.said('ONE\nTWO', 99),
    ];
    expect(queuedPrompts(stopAt(transcriptFile(lines), NEXT))).toBe(0);
    expect(queuedPrompts(stopAt(transcriptFile([...lines.slice(0, -1), line.queue('enqueue', 'И ещё THREE.', 98), lines.at(-1)!]), NEXT))).toBe(1);
  });

  it('reports of background work, messages of other sessions and slash commands are not counted: their turns make themselves known', () => {
    // a skill taken from the queue fires UserPromptSubmit itself; a command of Claude Code (/model) starts no turn
    const file = transcriptFile([
      line.user(TURN, 'Запусти двух агентов.'),
      line.queue('enqueue', '<task-notification>\n<task-id>a1</task-id>\n</task-notification>', 3),
      line.queue('enqueue', '<agent-message from="docs">\nготово\n</agent-message>', 4),
      line.queue('enqueue', '<cross-session-message from="uds:x">\nпривет\n</cross-session-message>', 5),
      line.queue('enqueue', '/qed-done T-050', 6),
      line.queue('enqueue', '/model', 7),
      line.said('Жду агентов.', 9),
    ]);
    expect(queuedPrompts(stopAt(file, TURN))).toBe(0);
    // the user's message that starts with pasted text, an image without text — the user's
    const mine = transcriptFile([
      line.user(TURN, 'Запусти двух агентов.'),
      line.queue('enqueue', '<pasted_content id="1">\nлог\n</pasted_content id="1">\nчто тут?', 3),
      line.queue('enqueue', undefined, 4),
      line.said('Жду агентов.', 9),
    ]);
    expect(queuedPrompts(stopAt(mine, TURN))).toBe(2);
  });

  it('remove and ↑ (popAll, popOne) drop the message with the same text, dequeue the oldest', () => {
    const file = (ops: object[]) => transcriptFile([line.user(TURN, 'Начни.'), ...ops, line.said('Готов ответ.', 9)]);
    expect(queuedPrompts(stopAt(file([line.queue('enqueue', 'A', 1), line.queue('enqueue', 'B', 2), line.queue('remove', 'B', 3, { reason: 'absorbed_mid_turn' })]), TURN))).toBe(1);
    // ↑ pulls the queued messages back into the input line: nothing waits any more
    const pulled = [line.queue('enqueue', 'A', 1), line.queue('enqueue', 'B', 2), { type: 'queue-operation', operation: 'popAll', timestamp: at(3), sessionId: SID, content: 'A' }, { type: 'queue-operation', operation: 'popOne', timestamp: at(3), sessionId: SID, content: 'B' }];
    expect(queuedPrompts(stopAt(file(pulled), TURN))).toBe(0);
    expect(queuedPrompts(stopAt(file([line.queue('enqueue', 'A', 1), line.queue('remove', 'C', 2, { reason: 'absorbed_mid_turn' })]), TURN))).toBe(1);
    expect(queuedPrompts(stopAt(file([line.queue('enqueue', 'A', 1), line.queue('enqueue', 'B', 2), line.queue('dequeue', undefined, 3)]), TURN))).toBe(1);
    expect(queuedPrompts(stopAt(file([line.queue('remove', 'A', 1, { reason: 'absorbed_mid_turn' }), line.queue('dequeue', undefined, 2)]), TURN))).toBe(0);
  });

  it('messages of earlier turns are not this turn’s: from the turn’s first line, without prompt_id from the previous Stop', () => {
    // a message left from an earlier run (the queue lives in memory and dies with the process) — before this turn
    const lines = [line.user('11111111-0000-4000-8000-000000000000', 'Раньше.'), line.queue('enqueue', 'Забытое.', 1), line.said('Ок.', 2), line.stopped(2), line.user(TURN, 'Теперь.', 10)];
    expect(queuedPrompts(stopAt(transcriptFile([...lines, line.said('Ок.', 12)]), TURN))).toBe(0);
    expect(queuedPrompts(stopAt(transcriptFile([...lines, line.said('Ок.', 12)])))).toBe(0);
    expect(queuedPrompts(stopAt(transcriptFile([...lines, line.queue('enqueue', 'Новое.', 11), line.said('Ок.', 12)])))).toBe(1);
  });

  it('reads only the end of a long transcript: a turn that began before it counts from there', () => {
    const filler = line.user(TURN, [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(TRANSCRIPT_TAIL_BYTES) }], 2);
    const file = transcriptFile([line.user(TURN, 'Начни.'), line.queue('enqueue', 'До хвоста.', 1), filler, line.queue('enqueue', 'В хвосте.', 3), line.said('Ок.', 9)]);
    expect(fs.statSync(file).size).toBeGreaterThan(TRANSCRIPT_TAIL_BYTES);
    expect(queuedPrompts(stopAt(file, TURN))).toBe(1);
  });

  it('no transcript, a relative path, a missing or broken file — nothing waits', () => {
    expect(queuedPrompts({})).toBe(0);
    expect(queuedPrompts({ transcript_path: 'projects/x.jsonl', prompt_id: TURN })).toBe(0);
    expect(queuedPrompts(stopAt(path.join(tmpDir(), 'нет.jsonl'), TURN))).toBe(0);
    const broken = path.join(tmpDir(), 'broken.jsonl');
    fs.writeFileSync(broken, `${JSON.stringify(line.user(TURN, 'Начни.'))}\n{"type":"queue-operation","operation":"enqueue","content":"обрыв\n`);
    expect(queuedPrompts(stopAt(broken, TURN))).toBe(0);
  });

  it('the session keeps «Claude работает» from that Stop until the turn the queue started ends', async () => {
    const root = fixtureRepo();
    const queued = [
      line.user(TURN, 'Напиши список из 120 фактов о горах.'),
      line.queue('enqueue', 'Ответь одним словом ONE.', 3),
      line.said(`1. Эверест…\n${ASK}`, 95),
    ];
    const file = transcriptFile(queued);
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt_id: TURN }), e);
      // Enter while Claude works: Claude Code fires UserPromptSubmit at once, with the running turn's prompt_id
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt_id: TURN, prompt: 'Ответь одним словом ONE.' }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, ...stopAt(file, TURN), last_assistant_message: `1. Эверест…\n${ASK}` }), e);
      let s = readSession(root, SID)!;
      expect(s.state).toBe('running');
      expect(s.last_ask).toBeUndefined(); // the queued message is the user's answer
      expect(s.last_message).toContain('Эверест');
      // the turn from the queue ends: no hook marked its start; its Stop is the real end
      fs.appendFileSync(file, [line.queue('dequeue', undefined, 96), line.stopped(95), line.user(NEXT, 'Ответь одним словом ONE.', 96), line.said('ONE', 99)].map((l) => JSON.stringify(l) + '\n').join(''));
      await runHook('stop', hookPayload('stop', { cwd: root, ...stopAt(file, NEXT), last_assistant_message: 'ONE' }), e);
      s = readSession(root, SID)!;
      expect(s.state).toBe('waiting');
      expect(s.last_ask).toBeUndefined();
    });
    expect(bodies.map((b) => [b.event, b.state, b.last_ask])).toEqual([
      ['user-prompt-submit', 'running', ''],
      ['user-prompt-submit', 'running', ''],
      ['stop', 'running', ''],
      ['stop', 'waiting', ''],
    ]);
  });

  it('a message taken into the turn leaves the Stop as it was: the question waits for the user', async () => {
    const root = fixtureRepo();
    const file = transcriptFile([
      line.user(TURN, 'Запусти sleep 20 и ответь.'),
      line.tool(3),
      line.queue('enqueue', 'И проверь кэш.', 7),
      line.user(TURN, [{ type: 'tool_result', tool_use_id: 't1', content: '' }], 25),
      line.queue('remove', 'И проверь кэш.', 25, { reason: 'absorbed_mid_turn' }),
      line.said(ASK, 26),
    ]);
    await runHook('stop', hookPayload('stop', { cwd: root, ...stopAt(file, TURN) }), env({ QED_TASK: 'T-002' }));
    expect(readSession(root, SID)).toMatchObject({ state: 'waiting', last_ask: ASK });
  });

  it('background work keeps «ждёт субагентов» unless a message of the user waits', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const base = [line.user(TURN, 'Запусти агентов.'), line.said('Жду их ответов.', 9)];
    await runHook('stop', hookPayload('stop-background', { cwd: root, ...stopAt(transcriptFile(base), TURN) }), e);
    expect(readSession(root, SID)!.state).toBe('background');
    await runHook('stop', hookPayload('stop-background', { cwd: root, ...stopAt(transcriptFile([base[0], line.queue('enqueue', 'Как там?', 5), base[1]]), TURN) }), e);
    const s = readSession(root, SID)!;
    expect(s.state).toBe('running');
    expect(s.background_kinds).toBeUndefined();
  });
});

describe('hook stop block (SPEC §«Сессии, обработчики, живое состояние», all four conditions)', () => {
  it('blocks on done marker + dirty tree + doing task with only a draft record', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({
      decision: 'block',
      reason: 'QED: задача T-002 «Кэш ответов API» ещё открыта — записи решения нет. Закрой её через /qed-done или напиши пользователю, что осталось.',
    });
    // the block sends Claude back to work: it does not wait for the user
    expect(readSession(root, SID)!.state).toBe('running');
    expect(readSession(root, SID)!.last_ask).toBeUndefined(); // «✅ Готово: …» asks nothing
  });

  it('the block reason itself is not a claim of completion (Claude may repeat it)', () => {
    expect(claimsDone(stopReason('T-002', 'Кэш ответов API'))).toBe(false);
    expect(stopReason('T-002')).toBe('QED: задача T-002 ещё открыта — записи решения нет. Закрой её через /qed-done или напиши пользователю, что осталось.');
  });

  it('does not block without the marker', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    const r = await runHook('stop', hookPayload('stop', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stdout).toBe('');
  });

  it('does not block when stop_hook_active is true', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    const r = await runHook('stop', hookPayload('stop-hook-active', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stdout).toBe('');
  });

  it('does not block on a clean tree', async () => {
    const root = fixtureRepo();
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stdout).toBe('');
  });

  it('does not block when a record with status ≠ draft exists', async () => {
    const root = fixtureRepo();
    makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', status: 'accepted' });
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stdout).toBe('');
  });

  it('does not block when the task is not in doing or unknown', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    let r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-003' }));
    expect(r.stdout).toBe('');
    r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root, session_id: SID2 }), env());
    expect(r.stdout).toBe('');
  });

  it('does not block (and does not crash) in a folder that is not a git repo', async () => {
    const root = fixtureRepo({ git: false });
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  it('works in a repo without commits', async () => {
    const root = fixtureRepo({ commit: false });
    const r0 = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r0.stderr).toBe('');
    expect(JSON.parse(r0.stdout).hookSpecificOutput.additionalContext).toContain('# Карточка T-002');
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout).decision).toBe('block');
  });
});

describe('hook robustness', () => {
  it('is silent on empty or broken stdin', async () => {
    const root = fixtureRepo();
    for (const input of ['', '   \n', '{oops', '[]', '"x"']) {
      const r = await runHook('session-start', input, env({ QED_TASK: 'T-002' }));
      expect(r).toEqual({ stdout: '', stderr: '' });
    }
    expect(fs.readdirSync(path.join(root, '.qed', 'sessions'))).toEqual([]);
  });

  it('is silent when there is no .qed/ (even with QED_TASK)', async () => {
    const dir = tmpDir();
    const r = await runHook('session-start', hookPayload('session-start', { cwd: dir }), env({ QED_TASK: 'T-002' }));
    expect(r).toEqual({ stdout: '', stderr: '' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('falls back to QED_REPO when cwd is outside the repo', async () => {
    const root = fixtureRepo();
    const elsewhere = tmpDir();
    const r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: elsewhere }), env({ QED_TASK: 'T-002', QED_REPO: root }));
    expect(r.stderr).toBe('');
    expect(readSession(root, SID)).toMatchObject({ task: 'T-002', cwd: elsewhere });
  });

  it('T-116: no QED_REPO fallback from a leftover of a removed worktree', async () => {
    const root = fixtureRepo();
    const leftover = path.join(root, '.qed', 'wt', 'T-002', 'src');
    fs.mkdirSync(leftover, { recursive: true });
    const r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: leftover }), env({ QED_TASK: 'T-002', QED_REPO: root }));
    expect(r).toEqual({ stdout: '', stderr: '' });
    expect(readSession(root, SID)).toBeNull();
  });

  it('reports an unknown event on stderr and nothing on stdout', async () => {
    const r = await runHook('pre-tool-use', '{}', env());
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/неизвестное событие/);
  });

  it('ignores a bogus QED_TASK and a broken card without crashing', async () => {
    const root = fixtureRepo();
    let r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), env({ QED_TASK: 'nope' }));
    expect(r.stderr).toBe('');
    expect(readSession(root, SID)!.task).toBeNull();
    fs.writeFileSync(path.join(root, '.qed', 'tasks', 'T-002.md'), 'no frontmatter', 'utf8');
    r = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toMatch(/T-002/);
    expect(r.stdout).toContain('hookSpecificOutput');
  });

  it('handles a Cyrillic repo path', async () => {
    const root = fixtureRepo({ name: 'репо-тест' });
    const r = await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('# Карточка T-002');
    expect(readSession(root, SID)!.cwd).toBe(root);
  });

  it('does not choke on a card with an empty sessions list written by another tool', async () => {
    const root = fixtureRepo();
    const t = readTask(root, 'T-002');
    writeTask(root, { ...t, sessions: [] });
    await runHook('session-start', hookPayload('session-start', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(readTask(root, 'T-002').sessions).toEqual([SID]);
  });
});

describe('hook in a Claude started from inside a task session (inherited QED_SESSION)', () => {
  it('a nested `claude -p` (own session id, source startup) is ignored: no post, no session file, not on the card', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_SESSION: SID, QED_PORT: String(port) });
      for (const [event, name, patch] of [
        ['session-start', 'session-start', { source: 'startup' }],
        ['user-prompt-submit', 'user-prompt-submit', {}],
        ['stop', 'stop', {}],
        ['session-end', 'session-end', { reason: 'other' }],
      ] as const) {
        const r = await runHook(event, hookPayload(name, { cwd: root, session_id: SID2, ...patch }), e);
        expect(r).toEqual({ stdout: '', stderr: '' });
      }
    });
    expect(bodies).toEqual([]);
    expect(readSession(root, SID2)).toBeNull();
    expect(readTask(root, 'T-002').sessions).not.toContain(SID2);
  });

  it('the session itself after /clear (new id, source clear) is followed, compact included', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_SESSION: SID, QED_PORT: String(port) });
      await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID2, source: 'clear' }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID2 }), e);
      await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID2, source: 'compact' }), e);
    });
    expect(bodies.map((b) => [b.event, b.session_id, b.qed_session])).toEqual([
      ['session-start', SID2, SID],
      ['stop', SID2, SID],
      ['session-start', SID2, SID],
    ]);
    expect(readTask(root, 'T-002').sessions).toContain(SID2);
  });

  it('the session under its own id is followed as before', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID, source: 'startup' }), env({ QED_TASK: 'T-002', QED_SESSION: SID, QED_PORT: String(port) }));
    });
    expect(bodies).toHaveLength(1);
    expect(readSession(root, SID)).toMatchObject({ task: 'T-002', state: 'running' });
  });
});

describe('hook → server POST', () => {
  it('posts HookIngest to /hook when QED_PORT is set', async () => {
    const root = fixtureRepo();
    const received: Array<{ url: string | undefined; ct: string | undefined; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        received.push({ url: req.url, ct: req.headers['content-type'], body: JSON.parse(b) });
        res.statusCode = 204;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const r = await runHook('stop', hookPayload('stop', { cwd: root }), env({ QED_TASK: 'T-002', QED_PORT: String(port) }));
      expect(r.stderr).toBe('');
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe('/hook');
      expect(received[0].ct).toBe('application/json');
      expect(received[0].body).toMatchObject({ event: 'stop', session_id: SID, task: 'T-002', cwd: root, state: 'waiting', last_ask: ASK });
      expect(received[0].body.last_message).toContain('Посмотрел кэш');
      expect((received[0].body.payload as Record<string, unknown>).hook_event_name).toBe('Stop');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('posts last_ask: the ask on Stop, "" when Stop asks nothing or the user answers, nothing on other events', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_TASK: 'T-002', QED_PORT: String(port) });
      await runHook('stop', hookPayload('stop', { cwd: root }), e);
      await runHook('notification', hookPayload('notification-idle', { cwd: root }), e);
      await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: 'Тесты зелёные.' }), e);
      await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: undefined }), e);
    });
    expect(bodies.map((b) => [b.event, b.last_ask])).toEqual([
      ['stop', ASK],
      ['notification', undefined],
      ['user-prompt-submit', ''],
      ['stop', ''],
      ['stop', undefined],
    ]);
    expect('last_ask' in bodies[1]).toBe(false);
  });

  it('returns quickly when nobody listens on QED_PORT', async () => {
    const root = fixtureRepo();
    const port = await freePort();
    const t0 = Date.now();
    const r = await runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root }), env({ QED_TASK: 'T-002', QED_PORT: String(port) }));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.stderr).toBe('');
    expect(readSession(root, SID)!.state).toBe('running');
  });
});

describe('hook via the real CLI (runSelf)', () => {
  it('session-start: exit 0, JSON on stdout, finishes promptly without a server', () => {
    const root = fixtureRepo();
    const t0 = Date.now();
    const r = runSelf(['hook', 'session-start'], {
      cwd: root,
      input: hookPayload('session-start', { cwd: root }),
      env: { QED_TASK: 'T-002', QED_PORT: '' },
      timeoutMs: 20_000,
    });
    const ms = Date.now() - t0;
    // the limit is about `qed hook` itself (no hanging server wait, no eager pty/server import), not CPU load:
    // under full parallel vitest load on Windows, tsx (when dist/ is absent) spawns an extra node + esbuild transpiler
    const viaTsx = selfCommand().some((a) => /tsx/i.test(a));
    const b0 = Date.now();
    spawnSync(process.execPath, ['-e', '0'], { windowsHide: true });
    const bare = Date.now() - b0;
    console.log(`[timing] qed hook session-start via runSelf: ${ms} ms (bare node: ${bare} ms, tsx: ${viaTsx})`);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const ctx: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(ctx).toContain('# Карточка T-002');
    expect(ms).toBeLessThan(Math.max(viaTsx ? 6000 : 3000, 12 * bare));
  });

  it('without stdin: exit 0, no output, no session file', () => {
    const root = fixtureRepo();
    const r = runSelf(['hook', 'stop'], { cwd: root, env: { QED_TASK: 'T-002', QED_PORT: '' }, timeoutMs: 20_000 });
    expect(r).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(fs.readdirSync(path.join(root, '.qed', 'sessions'))).toEqual([]);
  });

  it('posts to a live server and exits promptly (async spawn so the in-test server can answer)', async () => {
    const root = fixtureRepo();
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        bodies.push(b);
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const [cmd, ...pre] = selfCommand();
      const t0 = Date.now();
      const child = spawn(cmd, [...pre, 'hook', 'session-end'], {
        cwd: root,
        env: { ...process.env, QED_TASK: 'T-002', QED_PORT: String(port) },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
      child.stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
      child.stdin.end(hookPayload('session-end', { cwd: root }));
      const code = await new Promise<number | null>((r) => child.on('close', r));
      expect(code).toBe(0);
      expect(out).toBe('');
      expect(err).toBe('');
      expect(Date.now() - t0).toBeLessThan(5000);
      expect(bodies).toHaveLength(1);
      expect(JSON.parse(bodies[0])).toMatchObject({ event: 'session-end', session_id: SID, task: 'T-002', state: 'ended' });
      expect(readSession(root, SID)!.state).toBe('ended');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('hook: the answer the closed card keeps (T-066)', () => {
  const REPORT = 'Кэш работает: TTL 60 с в `config.yaml`.\n\n**Тебе:** закрыть задачу — кнопка «Готово» на карточке или фраза «закрой задачу».';

  it('keeps the longest answer of each work the person began; reports of background work go on with it; the closing turn changes nothing', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const prompt = (p: string) => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: p }), e);
    const stop = (m: string, name = 'stop') => runHook('stop', hookPayload(name, { cwd: root, last_assistant_message: m }), e);
    const NOTICE = '<task-notification>\n<task-id>a1</task-id>\n</task-notification>';
    await prompt('сделай кэш');
    // agents run: «жду» is no answer; the report comes in the turn their notice begins
    await stop('Запустил двух субагентов, жду.', 'stop-background');
    expect(readAnswer(root, SID)).toMatchObject({ turn: 'user', work: {} });
    await prompt(NOTICE);
    await stop(REPORT);
    expect(readAnswer(root, SID)).toMatchObject({ session_id: SID, task: 'T-002', turn: 'user', last: { text: REPORT } });
    // a late agent: Claude's word on it does not replace the report; a teammate's message goes on with the work too
    await prompt(NOTICE);
    await stop('Агент вернулся, дописывать нечего.');
    await prompt('Another Claude session sent a message: <teammate-message teammate_id="t">{"type":"idle"}</teammate-message>');
    await stop('Ревьюер повторил отчёт, нового нет.\n\n**Тебе:** закрыть задачу — кнопка «Готово».');
    expect(readAnswer(root, SID)).toMatchObject({ last: { text: REPORT } });
    // a one-line reply is a note, the report stays; the rework the person goes on to is the newest result (T-140)
    await prompt('а где задаётся TTL?');
    await stop('В `config.yaml`, ключ `cache.ttl`.');
    expect(readAnswer(root, SID)).toMatchObject({ turn: 'user', last: { text: REPORT } });
    await prompt('не так: TTL должен быть 30 с и в настройках доски');
    const REWORK = 'TTL теперь 30 с, задаётся в настройках доски: поле «Кэш, с».\n- **Проверил:** тесты кэша зелёные.';
    await stop(REWORK);
    expect(readAnswer(root, SID)).toMatchObject({ turn: 'user', last: { text: REWORK } });
    // the closing asks on its way: not the answer either
    await prompt('/qed-done T-002');
    await stop('Выкладка не настроена.\n\nТебе: как выкладывать?');
    expect(readAnswer(root, SID)!.last!.text).toBe(REWORK);
    expect(taskAnswer(root, 'T-002')).toBe(REWORK);
  });

  it('T-140: «закрой задачу» by words — the turn that takes the skill qed-done or runs its step is the closing, its question no answer', async () => {
    const root = fixtureRepo();
    const e = env({ QED_TASK: 'T-002' });
    const CLOSE_TURN = 'dddddddd-0000-4000-8000-000000500082';
    const prompt = (p: string) => runHook('user-prompt-submit', hookPayload('user-prompt-submit', { cwd: root, prompt: p }), e);
    const stop = (m: string, extra: Record<string, unknown> = {}) =>
      runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: m, ...extra }), e);
    await prompt('сделай кэш');
    await stop(REPORT);
    await prompt('всё, закрой задачу');
    const skill = { ...line.tool(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'qed-done', args: 'T-002' } }] } };
    const file = transcriptFile([line.user(CLOSE_TURN, 'всё, закрой задачу', 1), skill]);
    await stop('Выкладка не настроена.\n\nТебе: как выкладывать после «Готово»?', stopAt(file, CLOSE_TURN));
    expect(readAnswer(root, SID)).toMatchObject({ turn: 'other', last: { text: REPORT } });
    expect(taskAnswer(root, 'T-002')).toBe('Кэш работает: TTL 60 с в `config.yaml`.');
  });

  it('a Stop QED sends back to work is no answer; a session with no task keeps none; a session older than the file counts as the person’s', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'src.txt'), 'work\n');
    const r = await runHook('stop', hookPayload('stop-done-marker', { cwd: root }), env({ QED_TASK: 'T-002' }));
    expect(JSON.parse(r.stdout).decision).toBe('block');
    expect(readAnswer(root, SID)).toBeNull();
    // no prompt seen (the session began before this version): its Stop is the person's turn
    await runHook('stop', hookPayload('stop', { cwd: root, last_assistant_message: REPORT }), env({ QED_TASK: 'T-002' }));
    expect(readAnswer(root, SID)).toMatchObject({ turn: 'user', last: { text: REPORT } });
    // a chat without a task: no file
    const chat = fixtureRepo();
    await runHook('stop', hookPayload('stop', { cwd: chat, last_assistant_message: REPORT }), env());
    expect(readAnswer(chat, SID)).toBeNull();
  });
});

describe('hook: live child subagent isolation (T-274)', () => {
  it('retains the undelivered child Stop once, without the raw hook, in the private settings directory', async () => {
    const root = fixtureRepo();
    const e = env({ QED_HOME: path.join(root, 'home'), QED_PORT: String(await freePort()), QED_SESSION: SID, QED_SUBAGENT: '1' });
    const answer = 'Первая строка.\nВторая строка.';
    await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID, last_assistant_message: answer, prompt: 'ignored' }), e);
    const event = takeChildHook(settingsPath(e), SID, root, 0);
    expect(event).toMatchObject({ event: 'stop', qed_session: SID, state: 'waiting' });
    expect(event?.payload).toEqual({ qed_subagent: true, last_assistant_message: answer });
    expect(takeChildHook(settingsPath(e), SID, root, 0)).toBeUndefined();
    expect(readSession(root, SID)).toBeNull();
    expect(readAnswer(root, SID)).toBeNull();
  });

  it('QED_SUBAGENT=1: session-start prints no context, writes no session file or card link, and still reports state to the server', async () => {
    const root = fixtureRepo();
    const beforeCard = readTask(root, 'T-002');
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_PORT: String(port), QED_SESSION: SID, QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: '1' });
      const r = await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID }), e);
      expect(r).toEqual({ stdout: '', stderr: '' });
    });
    expect(readSession(root, SID)).toBeNull();
    expect(readTask(root, 'T-002').sessions).toEqual(beforeCard.sessions);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ event: 'session-start', session_id: SID, qed_session: SID, state: 'running', task: null });
    expect((bodies[0].payload as Record<string, unknown>).qed_subagent).toBe(true);
  });

  it('QED_SUBAGENT=1: stop never blocks on done markers or dirty git, writes no disk files, and forwards full answer payload', async () => {
    const root = fixtureRepo();
    fs.writeFileSync(path.join(root, 'dirty.txt'), 'uncommitted work\n');
    const fullAnswer = 'Всё готово и сделано!\nДетальный разбор:\n- файл A\n- файл B';
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_PORT: String(port), QED_SESSION: SID, QED_TASK: 'T-002', QED_SUBAGENT: '1', QED_SUBAGENT_DEPTH: '1' });
      const r = await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID, last_assistant_message: fullAnswer }), e);
      expect(r).toEqual({ stdout: '', stderr: '' });
      const fail = await runHook('stop-failure', hookPayload('stop-failure', { cwd: root, session_id: SID, error: 'rate_limit' }), e);
      expect(fail).toEqual({ stdout: '', stderr: '' });
    });
    expect(readSession(root, SID)).toBeNull();
    expect(readAnswer(root, SID)).toBeNull();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ event: 'stop', session_id: SID, state: 'waiting' });
    expect((bodies[0].payload as Record<string, unknown>).last_assistant_message).toBe(fullAnswer);
    expect(bodies[1]).toMatchObject({ event: 'stop-failure', session_id: SID, state: 'limit' });
  });

  it('QED_SUBAGENT=1: a nested claude -p with a different session_id is still silently ignored', async () => {
    const root = fixtureRepo();
    const bodies = await withHookServer(async (port) => {
      const e = env({ QED_PORT: String(port), QED_SESSION: SID, QED_SUBAGENT: '1' });
      const r = await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID2, last_assistant_message: 'nested' }), e);
      expect(r).toEqual({ stdout: '', stderr: '' });
    });
    expect(bodies).toEqual([]);
    expect(readSession(root, SID2)).toBeNull();
  });
});

describe('hook: session_crons persistence for idle sleep protection (T-312)', () => {
  it('writes has_crons on Stop with session_crons, preserves it on StopFailure and Notification, and clears it on Stop without crons or /clear', async () => {
    const root = fixtureRepo();
    await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID, session_crons: [{ id: 'c1', cron: '*/5 * * * *' }] }), env());
    expect(readSession(root, SID)?.has_crons).toBe(true);

    await runHook('stop-failure', hookPayload('stop-failure', { cwd: root, session_id: SID, error: 'rate_limit' }), env());
    expect(readSession(root, SID)?.has_crons).toBe(true);

    await runHook('notification', hookPayload('notification-idle', { cwd: root, session_id: SID, notification_type: 'idle_prompt' }), env());
    expect(readSession(root, SID)?.has_crons).toBe(true);

    await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID, session_crons: [] }), env());
    expect(readSession(root, SID)?.has_crons).toBeUndefined();

    // /clear also drops has_crons
    await runHook('stop', hookPayload('stop', { cwd: root, session_id: SID, session_crons: [{ id: 'c2', cron: '0 * * * *' }] }), env());
    expect(readSession(root, SID)?.has_crons).toBe(true);
    await runHook('session-start', hookPayload('session-start', { cwd: root, session_id: SID, source: 'clear' }), env());
    expect(readSession(root, SID)?.has_crons).toBeUndefined();
  });
});
