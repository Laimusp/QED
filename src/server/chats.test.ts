import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionInfo } from '../shared/api.js';
import type { SessionFile } from '../shared/schema.js';
import { writeSession } from '../shared/store.js';
import { journalFile } from './chat/paths.js';
import { CHAT_TITLE_MAX, CODEX_CHAT_UNNAMED, ChatTitles, TITLE_TAIL_BYTES, drivenConversation, pastChats, readAgyTranscriptMeta, readJournalMeta, shownAgyTitle, type ChatRegistry } from './chats.js';

const ID = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];

/** Lines of a journal as Claude Code 2.1.310 writes them (only the fields the list reads). */
const user = (text: string, uuid = 'u1', more: Record<string, unknown> = {}) =>
  JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: text }, uuid, timestamp: '2026-10-25T10:00:00.000Z', ...more });
const assistant = (text: string, uuid = 'a1') =>
  JSON.stringify({ parentUuid: 'u1', isSidechain: false, type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] }, uuid, timestamp: '2026-10-25T10:00:05.000Z' });
const aiTitle = (t: string) => JSON.stringify({ type: 'ai-title', aiTitle: t, sessionId: ID[0] });
const customTitle = (t: string) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: ID[0] });
const lastPrompt = (t?: string) => JSON.stringify({ type: 'last-prompt', ...(t ? { lastPrompt: t } : {}), leafUuid: 'u1', sessionId: ID[0] });
const startNote = JSON.stringify({ parentUuid: null, isSidechain: false, type: 'attachment', attachment: { type: 'hook_additional_context', content: ['QED: задача неизвестна'] }, uuid: 'h1', timestamp: '2026-10-25T09:59:59.000Z' });

describe('the name of a chat from its journal', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chats-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const journal = (lines: string[], name = 'j.jsonl') => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    return f;
  };

  it('/rename (custom-title) wins over Claude Code’s own name; the last of each counts', async () => {
    const f = journal([startNote, user('Как устроен сервер?'), aiTitle('Устройство сервера'), assistant('Так'), customTitle('Первое имя'), aiTitle('Сервер и доска'), customTitle('Разбор сервера')]);
    expect(await readJournalMeta(f)).toEqual({ title: 'Разбор сервера', words: true, manual: true });
    const g = journal([user('Как устроен сервер?'), aiTitle('Устройство сервера'), assistant('Так'), aiTitle('Сервер и доска')], 'g.jsonl');
    expect(await readJournalMeta(g)).toEqual({ title: 'Сервер и доска', words: true });
  });

  it('no name: the person’s first message — not a command, not a note of Claude Code, one line', async () => {
    const f = journal([
      startNote,
      user('<command-name>/model</command-name><command-message>model</command-message><command-args>opus</command-args>', 'c1'),
      user('<local-command-stdout>Set model to Opus 5.5</local-command-stdout>', 'c2'),
      user('Скилл: тело навыка', 'm1', { isMeta: true }),
      user('Почему падает\nсборка на Windows?', 'u2'),
      assistant('Потому что'),
      user('А ещё вопрос', 'u3'),
      lastPrompt('А ещё вопрос'),
    ]);
    expect(await readJournalMeta(f)).toEqual({ title: 'Почему падает сборка на Windows?', words: true });
  });

  it('a long first message is cut to one short line', async () => {
    const f = journal([user('слово '.repeat(60))]);
    const meta = await readJournalMeta(f);
    expect(meta!.title.length).toBeLessThanOrEqual(CHAT_TITLE_MAX);
    expect(meta!.title.endsWith('…')).toBe(true);
  });

  it('only commands: a chat with words but no name; no word of the person — no chat', async () => {
    expect(await readJournalMeta(journal([user('<command-name>/effort</command-name>', 'c1')], 'cmd.jsonl'))).toEqual({ title: '', words: true });
    expect(await readJournalMeta(journal([startNote, lastPrompt()], 'empty.jsonl'))).toEqual({ title: '', words: false });
  });

  it('no journal, an empty one → null', async () => {
    expect(await readJournalMeta(path.join(dir, 'нет.jsonl'))).toBeNull();
    expect(await readJournalMeta(journal([], 'newline.jsonl'))).toEqual({ title: '', words: false });
    fs.writeFileSync(path.join(dir, 'z.jsonl'), '');
    expect(await readJournalMeta(path.join(dir, 'z.jsonl'))).toBeNull();
  });

  it('the name pushed out of the last 64 KB by a long turn is still found; a cut line at the edge is no trouble', async () => {
    const big = JSON.stringify({ type: 'api-request-blob', blob: 'x'.repeat(TITLE_TAIL_BYTES * 2) });
    const f = journal([user('Вопрос'), aiTitle('Старое имя'), big, '{"type":"ai-title","aiTi']);
    expect(await readJournalMeta(f)).toEqual({ title: 'Старое имя', words: true });
  });

  it('ChatTitles reads a journal again only when it changed', async () => {
    const f = journal([user('Вопрос'), aiTitle('Имя один')]);
    const t = new ChatTitles();
    expect(t.cached(f)).toBe('');
    const [a, b] = await Promise.all([t.read(f), t.read(f)]);
    expect(a).toEqual(b);
    expect(a!.meta!.title).toBe('Имя один');
    expect(t.cached(f)).toBe('Имя один');
    fs.appendFileSync(f, aiTitle('Имя два') + '\n');
    expect((await t.read(f))!.meta!.title).toBe('Имя два');
    fs.rmSync(f);
    expect(await t.read(f)).toBeNull();
    expect(t.cached(f)).toBe('');
  });
});

describe('the past chats of a project', () => {
  let root: string;
  let home: string;
  const env = () => ({ QED_CLAUDE_HOME: home });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chats-repo-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chats-home-'));
    fs.mkdirSync(path.join(root, '.qed', 'sessions'), { recursive: true });
  });
  afterEach(() => {
    for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true });
  });
  const session = (id: string, over: Partial<SessionFile> = {}) =>
    writeSession(root, { session_id: id, task: null, state: 'ended', started: '2026-10-25T10:00:00+03:00', updated: '2026-10-25T10:00:00+03:00', cwd: root, ...over });
  const journalOf = (id: string, lines: string[], mtime?: Date) => {
    const f = journalFile(root, id, env());
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    if (mtime) fs.utimesSync(f, mtime, mtime);
    return f;
  };
  const registry = (infos: SessionInfo[] = [], owned: string[] = []): ChatRegistry => ({
    get: (id) => infos.find((s) => s.session_id === id),
    isOwned: (id) => owned.includes(id),
  });

  it('a chat on Codex (T-229): its thread and its name by Codex; one with neither an answer nor a name is none', async () => {
    const codexHome = path.join(home, 'codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, 'session_index.jsonl'), [JSON.stringify({ id: 'thr-a', thread_name: 'Старое имя' }), JSON.stringify({ id: 'thr-a', thread_name: 'Создай note.md' })].join(String.fromCharCode(10)) + String.fromCharCode(10));
    // gone on with and closed without a new answer: no last message, the thread has a name — still a past chat
    session(ID[0], { agent: 'codex', codex_thread: 'thr-a' });
    // a thread nobody wrote in
    session(ID[1], { agent: 'codex', codex_thread: 'thr-b' });
    const chats = await pastChats(root, registry(), new ChatTitles(), { ...env(), CODEX_HOME: codexHome });
    expect(chats).toEqual([{ session_id: ID[0], title: 'Создай note.md', started: '2026-10-25T10:00:00+03:00', used: expect.any(String), state: 'ended' }]);
  });

  it('chats with words, the last used first, with their names and states', async () => {
    session(ID[0]);
    session(ID[1]);
    journalOf(ID[0], [user('Первый'), aiTitle('Старый чат')], new Date('2026-10-24T10:00:00Z'));
    journalOf(ID[1], [user('Второй вопрос')], new Date('2026-10-25T10:00:00Z'));
    const live: SessionInfo = { session_id: ID[1], task: null, chat: true, state: 'waiting', started: '', updated: '', cwd: root, cols: 80, rows: 24, worktree: false };
    const chats = await pastChats(root, registry([live], [ID[1]]), new ChatTitles(), env());
    expect(chats).toEqual([
      { session_id: ID[1], title: 'Второй вопрос', started: '2026-10-25T10:00:00+03:00', used: '2026-10-25T10:00:00.000Z', state: 'waiting' },
      { session_id: ID[0], title: 'Старый чат', started: '2026-10-25T10:00:00+03:00', used: '2026-10-24T10:00:00.000Z', state: 'ended' },
    ]);
  });

  it('the board titles both agents’ chats and keeps both ways of renaming after a restart', async () => {
    const codexHome = path.join(home, 'codex');
    fs.mkdirSync(codexHome);
    const index = path.join(codexHome, 'session_index.jsonl');
    const native = (id: string, title: string) => JSON.stringify({ id, thread_name: title }) + '\n';
    fs.writeFileSync(index, native(ID[2], CODEX_CHAT_UNNAMED));
    fs.appendFileSync(index, native(ID[1], CODEX_CHAT_UNNAMED));
    session(ID[0]);
    session(ID[1], { agent: 'codex', codex_thread: ID[2] });
    session(ID[2], { agent: 'codex', codex_thread: ID[1] }); // no user message
    const journal = journalOf(ID[0], [user('Вопрос'), aiTitle('Имя программы')]);
    const titles = new ChatTitles(home);
    titles.save(ID[0], 'Название для Claude');
    titles.save(ID[2], 'Название для Codex');
    const listed = async () => Object.fromEntries((await pastChats(root, registry(), new ChatTitles(home), { ...env(), CODEX_HOME: codexHome })).map((c) => [c.session_id, c.title]));
    expect(await listed()).toEqual({ [ID[0]]: 'Название для Claude', [ID[1]]: 'Название для Codex' });

    fs.appendFileSync(index, native(ID[2], 'Моё имя Codex'));
    fs.appendFileSync(journal, customTitle('Моё имя Claude') + '\n' + assistant('x'.repeat(TITLE_TAIL_BYTES)) + '\n' + aiTitle('Позднее имя программы') + '\n');
    expect(await listed()).toEqual({ [ID[0]]: 'Моё имя Claude', [ID[1]]: 'Моё имя Codex' });
  });

  it('not a chat: a task’s session, one bound to a task later, a worktree’s, no journal, no words, a strange id', async () => {
    session(ID[0], { task: 'T-001' });
    journalOf(ID[0], [user('задача')]);
    session(ID[1]);
    journalOf(ID[1], [user('потом привязали')]);
    session(ID[2], { cwd: path.join(root, '.qed', 'wt', 'T-002') });
    journalOf(ID[2], [user('в рабочей копии')]);
    session('44444444-4444-4444-8444-444444444444'); // no journal
    session('55555555-5555-4555-8555-555555555555');
    journalOf('55555555-5555-4555-8555-555555555555', [startNote]);
    session('не-сессия');
    journalOf('не-сессия', [user('чужое имя файла')]);
    const bound: SessionInfo = { session_id: ID[1], task: 'T-003', state: 'ended', started: '', updated: '', cwd: root, cols: 0, rows: 0, worktree: false };
    expect(await pastChats(root, registry([bound]), new ChatTitles(), env())).toEqual([]);
  });

  it('live in a Claude Code the server did not start — not offered: two of them would write one journal', async () => {
    session(ID[0], { state: 'running' });
    journalOf(ID[0], [user('в своём терминале')]);
    const outside: SessionInfo = { session_id: ID[0], task: null, state: 'running', started: '', updated: '', cwd: root, cols: 0, rows: 0, worktree: false };
    expect(await pastChats(root, registry([outside]), new ChatTitles(), env())).toEqual([]);
    // the same session ended: offered
    expect(await pastChats(root, registry([{ ...outside, state: 'ended' }]), new ChatTitles(), env())).toHaveLength(1);
  });
});

describe('the past chats of a project on Antigravity (T-253)', () => {
  let root: string;
  let home: string;
  const CONV = ['dddddddd-0000-4000-8000-000000500083', 'dddddddd-0000-4000-8000-000000500084'];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chats-agy-repo-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-chats-agy-home-'));
    fs.mkdirSync(path.join(root, '.qed', 'sessions'), { recursive: true });
  });
  afterEach(() => {
    for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true });
  });
  const env = () => ({ QED_CLAUDE_HOME: home, QED_HOME: home });
  const step = (words: string) => JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${words}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nвремя\n</ADDITIONAL_METADATA>` });
  const transcriptOf = (conv: string, lines: string[], mtime?: Date) => {
    const f = path.join(home, 'agy-main', '.gemini', 'antigravity-cli', 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, lines.join('\n') + '\n');
    if (mtime) fs.utimesSync(f, mtime, mtime);
  };
  const session = (id: string, over: Partial<SessionFile> = {}) =>
    writeSession(root, { session_id: id, task: null, state: 'ended', started: '2026-10-25T10:00:00+03:00', updated: '2026-10-25T10:00:00+03:00', cwd: root, agent: 'antigravity', ...over });
  const registry: ChatRegistry = { get: () => undefined, isOwned: () => false };

  it('its transcript names the chat by the person’s first words (QED’s context and commands left out); no words — none', async () => {
    session(ID[0], { agy_session: CONV[0] });
    session(ID[1], { agy_session: CONV[1] });
    session(ID[2]); // no conversation yet
    transcriptOf(CONV[0], [step('<qed-context>\nQED: чат без задачи\n</qed-context>'), step('/goal'), step('Почему падает сборка?\n<qed-context>\nx\n</qed-context>')], new Date('2026-11-22T10:00:00Z'));
    transcriptOf(CONV[1], [step('<qed-context>\nтолько QED\n</qed-context>')]);
    const chats = await pastChats(root, registry, new ChatTitles(home), env());
    expect(chats).toEqual([{ session_id: ID[0], title: 'Почему падает сборка?', started: '2026-10-25T10:00:00+03:00', used: '2026-11-22T10:00:00.000Z', state: 'ended' }]);
  });

  it('a person’s name kept by QED wins over the board’s generated one, and that over the first words; forgetting it brings the generated back', async () => {
    session(ID[0], { agy_session: CONV[0] });
    transcriptOf(CONV[0], [step('Первые слова')]);
    const titles = new ChatTitles(home);
    const listed = async () => (await pastChats(root, registry, new ChatTitles(home), env()))[0]?.title;
    expect(await listed()).toBe('Первые слова');
    titles.save(CONV[0], 'Название от фоновой модели');
    expect(await listed()).toBe('Название от фоновой модели');
    titles.saveManual(CONV[0], '  Моё   имя  ');
    expect(titles.manual(CONV[0])).toBe('Моё имя');
    expect(shownAgyTitle(CONV[0], titles)).toBe('Моё имя');
    expect(await listed()).toBe('Моё имя');
    titles.saveManual(CONV[0], '');
    expect(await listed()).toBe('Название от фоновой модели');
    expect(drivenConversation({ agent: 'antigravity', agy_session: CONV[0] })).toBe(CONV[0]);
    expect(drivenConversation({ agent: 'codex', codex_thread: 'thr' })).toBe('thr');
    expect(drivenConversation({})).toBeUndefined();
  });

  it('the person’s first words of a transcript; none — no words; no file — null', async () => {
    transcriptOf(CONV[0], [step('x'.repeat(200))]);
    const f = path.join(home, 'agy-main', '.gemini', 'antigravity-cli', 'brain', CONV[0], '.system_generated', 'logs', 'transcript.jsonl');
    expect(await readAgyTranscriptMeta(f)).toEqual({ title: expect.stringMatching(/^x+…$/), words: true });
    expect((await readAgyTranscriptMeta(f))!.title.length).toBeLessThanOrEqual(CHAT_TITLE_MAX);
    expect(await readAgyTranscriptMeta(path.join(home, 'nope.jsonl'))).toBeNull();
  });
});
