import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { git } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { chatNotesPath, ensureLayout, sessionPath } from '../shared/store.js';
import type { ClaudeRunOptions } from './claude.js';
import {
  type ChatNote,
  type NotesWriter,
  TRANSCRIPT_MAX_CHARS,
  buildNotesPrompt,
  chatText,
  cliWriter,
  condenseJournal,
  mainOf,
  mentions,
  noteChat,
  noteLine,
  noteTarget,
  notAProject,
  parseNotes,
  pathsText,
  readNotesState,
  redactSecrets,
  renderChatNotes,
  NOTES_SCHEMA,
} from './chatnotes.js';
import { tmpDir } from './helpers-testkit.js';

const ID = '7d1e0c2a-3b4c-4d5e-8f60-718293a4b5c6';

/** The texts of `.qed/log.md` lines (core reads them for real; a test of context reads the file). */
function readLog(root: string): string[] {
  return fs
    .readFileSync(path.join(root, '.qed', 'log.md'), 'utf8')
    .split(/\r?\n/)
    .map((l) => /^\d{4}-\d{2}-\d{2} · (.+?)(?: · файлы: .+)?$/u.exec(l)?.[1])
    .filter((t): t is string => !!t);
}

/** Journal lines as Claude Code writes them (2.1.31x): the person, Claude with tools, results, metadata. */
function human(text: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: text }, ...extra });
}
function claude(blocks: unknown[]) {
  return JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: blocks } });
}
function result(text: string, isError = false) {
  return JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text, is_error: isError }] } });
}
const said = (text: string) => ({ type: 'text', text });
const tool = (name: string, input: Record<string, unknown>) => ({ type: 'tool_use', id: 't1', name, input });

const CHAT = [
  JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' }),
  human('почему не пришёл товар 4417 в выдачу?'),
  JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: …' }] } }),
  claude([{ type: 'thinking', thinking: 'секретные мысли' }, said('Смотрю фильтр парсера.'), tool('Grep', { pattern: 'stock', path: 'C:\\Users\\dev\\Desktop\\inventory' }), tool('Read', { file_path: 'C:\\Users\\dev\\Desktop\\inventory\\filter.py' })]),
  result('filter.py:12: if item.stock <= 0: continue'),
  claude([said('Товар отсекает фильтр stock > 0: у 4417 остаток 0 на складе Коледино.')]),
  human('<command-message>qed-task</command-message>\n<command-name>/qed-task</command-name>\n<command-args>T-001</command-args>'),
  human('<task-notification>\n<task-id>x</task-id></task-notification>'),
  JSON.stringify({ type: 'ai-title', aiTitle: 'Почему не пришёл товар' }),
  JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [said('из субагента')] } }),
  '{"type":"user","message":{"role":"user","content":"обрыв',
].join('\n');

function journalIn(dir: string, text: string, name = `${ID}.jsonl`): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text, 'utf8');
  return p;
}

describe('the journal of a chat, condensed', () => {
  it('the person, Claude, tools with where they worked, results; no thinking, skills, notices, side chains, cut line', () => {
    const c = condenseJournal(CHAT);
    expect(c.title).toBe('Почему не пришёл товар');
    expect(c.lines.map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: почему не пришёл товар 4417 в выдачу?',
      'claude: Смотрю фильтр парсера.',
      'tool: Grep: stock в C:\\Users\\dev\\Desktop\\inventory',
      'tool: Read: C:\\Users\\dev\\Desktop\\inventory\\filter.py',
      'result: filter.py:12: if item.stock <= 0: continue',
      'claude: Товар отсекает фильтр stock > 0: у 4417 остаток 0 на складе Коледино.',
      'human: /qed-task T-001',
    ]);
    expect(c).toMatchObject({ newHuman: 2, newTools: 2 });
    // the name of the chat: the person's first message when Claude Code gave none (commands do not name it)
    expect(condenseJournal([human('/qed-release'), human('куда выкладываем?')].join('\n')).title).toBe('куда выкладываем?');
  });

  it('from the offset of the previous run: what came after it is new, the rest is context', () => {
    const first = [human('первый вопрос'), claude([said('первый ответ')])].join('\n') + '\n';
    const all = first + [human('второй вопрос'), claude([said('второй ответ'), tool('Bash', { command: 'npm test' })])].join('\n');
    const c = condenseJournal(all, Buffer.byteLength(first, 'utf8'));
    expect(c).toMatchObject({ newHuman: 1, newTools: 1 });
    const text = chatText(c);
    expect(text.indexOf('первый вопрос')).toBeLessThan(text.indexOf('ниже — новое'));
    expect(text.indexOf('ниже — новое')).toBeLessThan(text.indexOf('второй вопрос'));
    expect(chatText(condenseJournal(all))).not.toContain('ниже — новое');
  });

  it('a long chat fits the room: the old part shrinks first, the first question stays, the new end stays', () => {
    const old = [human('о чём был чат'), ...Array.from({ length: 400 }, (_, i) => claude([said(`старый ответ ${i} ${'а'.repeat(900)}`), tool('Bash', { command: `cmd ${i}` })]))].join('\n') + '\n';
    const fresh = Array.from({ length: 300 }, (_, i) => human(`новый вопрос ${i} ${'б'.repeat(900)}`)).join('\n');
    const text = chatText(condenseJournal(old + fresh, Buffer.byteLength(old, 'utf8')), 60_000);
    expect(text.length).toBeLessThanOrEqual(60_000);
    expect(text).toContain('о чём был чат');
    expect(text).toContain('новый вопрос 299');
    expect(text).toContain('пропущено строк');
    expect(text).not.toContain('cmd 0');
    expect(chatText(condenseJournal(CHAT)).length).toBeLessThan(TRANSCRIPT_MAX_CHARS);
  });
});

describe('the answer', () => {
  it('checked: one line within the limit, a known footing, relative files only, no repeats, caps', () => {
    const notes = Array.from({ length: 10 }, (_, i) => ({ project: i < 7 ? '' : 'D:\\other', basis: i === 0 ? 'странное' : 'fact', text: `вывод\n${i}`, files: ['src\\a.ts', '../up.ts', 'C:\\abs.ts', '/abs', './b.ts'] }));
    const r = parseNotes({ notes: [...notes, { project: '', basis: 'fact', text: 'вывод 1', files: [] }] });
    expect(r.notes).toHaveLength(8);
    expect(r.notes.filter((n) => n.project === '')).toHaveLength(5);
    expect(r.notes[0]).toEqual({ project: '', basis: 'assumption', text: 'вывод 0', files: ['src/a.ts', 'b.ts'] });
    expect(r.dropped.map((d) => d.why)).toEqual(['выводов больше предела', 'выводов больше предела']);
    expect(() => parseNotes({})).toThrow(/нет списка notes/);
    expect(parseNotes({ notes: [{ project: '', basis: 'fact', text: 'x'.repeat(400), files: [] }] }).notes[0].text.length).toBeLessThanOrEqual(220);
  });

  it('secrets are masked, hashes stay', () => {
    const fakeAntKey = ['sk', 'ant', 'api03', 'AbCdEfGh1234567890xyz'].join('-');
    expect(redactSecrets(`ключ ${fakeAntKey} в .env`)).toBe('ключ [скрыто] в .env');
    expect(redactSecrets('пароль: hunter2hunter2 у админа')).toBe('пароль: [скрыто] у админа');
    expect(redactSecrets('пишет владельцу на owner@example.com')).toBe('пишет владельцу на [скрыто]');
    expect(redactSecrets('токен ghp_abcdefghijklmnop1234 протух')).toBe('токен [скрыто] протух');
    expect(redactSecrets('Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig')).toBe('Bearer [скрыто]');
    expect(redactSecrets('ключ aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5')).toBe('ключ [скрыто]');
    expect(redactSecrets('коммит 2c0cad4e1f3a5b7c9d0e2f4a6b8c0d1e3f5a7b9c, файл src/server/chat/conversation_handlers_long_name.ts')).toBe(
      'коммит 2c0cad4e1f3a5b7c9d0e2f4a6b8c0d1e3f5a7b9c, файл src/server/chat/conversation_handlers_long_name.ts',
    );
  });

  it('the line in memory: chat, other project, footing word, within 300', () => {
    const n: ChatNote = { project: '', basis: 'fact', text: 'товар без остатка отсекает фильтр stock > 0 (код filter.py)', files: [] };
    expect(noteLine(n, 'Почему не пришёл товар', null)).toBe('из чата «Почему не пришёл товар»: факт: товар без остатка отсекает фильтр stock > 0 (код filter.py)');
    expect(noteLine({ ...n, basis: 'taste' }, '', 'market')).toBe('из чата «без названия» в проекте market: вкус: товар без остатка отсекает фильтр stock > 0 (код filter.py)');
    expect(noteLine({ ...n, text: 'я'.repeat(220) }, 'т'.repeat(80), 'm'.repeat(30)).length).toBeLessThanOrEqual(300);
  });

  it('the prompt: project, memory already there, what this chat gave, the chat itself, the rules of what matters', () => {
    const p = buildNotesPrompt({ root: 'C:\\p\\market', chat: condenseJournal(CHAT), known: ['2026-11-01 · вне задач — старое'], saved: ['из чата «x»: факт: было'], date: '2026-11-03' });
    expect(p).toContain('«market» (C:\\p\\market)');
    expect(p).toContain('- 2026-11-01 · вне задач — старое');
    expect(p).toContain('- из чата «x»: факт: было');
    expect(p).toContain('Человек: почему не пришёл товар 4417');
    expect(p).toMatch(/секреты и личное/);
    expect(p).toMatch(/другая папка — её абсолютный путь/);
    expect(p).not.toContain('секретные мысли');
  });
});

describe('where a conclusion goes', () => {
  const e = (home: string) => ({ home, tmp: path.join(home, 'Temp'), system: [path.join(home, 'Windows')] });

  it('the chat project; another QED project (a task worktree → its main checkout); a git repo; a plain folder; not desktop or home', () => {
    const home = tmpDir('qed-home-');
    const chatRoot = path.join(home, 'market');
    const other = path.join(home, 'work', 'qedproj');
    const repo = path.join(home, 'work', 'inventory');
    const plain = path.join(home, 'Desktop', 'parser');
    for (const d of [chatRoot, path.join(other, 'src'), path.join(other, '.qed', 'wt', 'T-001', 'src'), path.join(repo, 'src'), plain, path.join(home, 'Temp', 'x')]) fs.mkdirSync(d, { recursive: true });
    ensureLayout(chatRoot);
    ensureLayout(other);
    fs.writeFileSync(path.join(other, '.qed', 'config.yaml'), 'ai: {}\n');
    fs.mkdirSync(path.join(repo, '.git'));
    fs.writeFileSync(path.join(repo, 'src', 'a.py'), '');
    fs.writeFileSync(path.join(home, 'Desktop', 'loose.py'), '');
    const env = e(home);
    expect(noteTarget(chatRoot, '', env)).toEqual({ root: chatRoot, fresh: false });
    expect(noteTarget(chatRoot, path.join(chatRoot, '.qed', 'wt', 'T-009', 'x.ts'), env)).toEqual({ root: chatRoot, fresh: false });
    expect(noteTarget(chatRoot, path.join(other, 'src'), env)).toEqual({ root: other, fresh: false });
    expect(noteTarget(chatRoot, path.join(other, '.qed', 'wt', 'T-001', 'src'), env)).toEqual({ root: other, fresh: false });
    expect(noteTarget(chatRoot, path.join(repo, 'src', 'a.py'), env)).toEqual({ root: repo, fresh: true });
    expect(noteTarget(chatRoot, plain, env)).toEqual({ root: plain, fresh: true });
    expect(noteTarget(chatRoot, path.join(home, 'Desktop', 'loose.py'), env)).toEqual({ skip: `${path.join(home, 'Desktop')} — не папка проекта` });
    expect(noteTarget(chatRoot, home, env)).toMatchObject({ skip: expect.stringMatching(/не папка проекта/) });
    expect(noteTarget(chatRoot, path.join(home, 'Temp', 'x'), env)).toMatchObject({ skip: expect.stringMatching(/не папка проекта/) });
    expect(noteTarget(chatRoot, path.join(home, 'nope'), env)).toMatchObject({ skip: expect.stringMatching(/папки .* нет/) });
    expect(noteTarget(chatRoot, 'relative/dir', env)).toMatchObject({ skip: expect.stringMatching(/не абсолютный/) });
  });

  it('a home folder under git (dotfiles) is no project: the folder itself is', () => {
    const home = tmpDir('qed-home-');
    fs.mkdirSync(path.join(home, '.git'));
    const dir = path.join(home, 'Desktop', 'inventory');
    fs.mkdirSync(dir, { recursive: true });
    expect(noteTarget(path.join(home, 'market'), dir, e(home))).toEqual({ root: dir, fresh: true });
    expect(notAProject(path.parse(home).root, e(home))).toBe(true);
    expect(notAProject(path.join(home, 'AppData', 'Roaming', 'npm', 'x'), e(home))).toBe(true);
    expect(notAProject(path.join(home, 'proj', 'node_modules', 'pkg'), e(home))).toBe(true);
    expect(mainOf('C:\\a\\qed\\.qed\\wt\\T-176\\src\\x.ts')).toBe('C:\\a\\qed');
    expect(mainOf('/a/qed/.qed/wt/T-176')).toBe('/a/qed');
  });
});

/** A fake `claude -p`: the answer given, the prompts seen. */
function fakeClaude(answers: Array<unknown | ((o: ClaudeRunOptions) => unknown)>) {
  const seen: ClaudeRunOptions[] = [];
  const runner = (o: ClaudeRunOptions) => {
    seen.push(o);
    const a = answers[Math.min(seen.length - 1, answers.length - 1)];
    const v = typeof a === 'function' ? (a as (o: ClaudeRunOptions) => unknown)(o) : a;
    if (v instanceof Error) return { code: 1, stdout: '', stderr: v.message, timedOut: false };
    return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: v }) + '\n', stderr: '', timedOut: false };
  };
  return { runner, seen };
}

/** A writer that keeps the lines per project; `fail` — projects whose write fails (a merge going). */
function memWriter(fail: Set<string> = new Set()) {
  const lines = new Map<string, string[]>();
  const inits: string[] = [];
  const writer: NotesWriter = {
    init(root) {
      inits.push(root);
      ensureLayout(root);
      fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'ai: {}\n');
      return '';
    },
    log(root, entries) {
      if (fail.has(root)) return { ok: false, error: 'строка не записана: идёт слияние — повтори через минуту' };
      const have = lines.get(root) ?? [];
      const written = entries.map((x) => x.text).filter((t) => !have.includes(t));
      lines.set(root, [...have, ...written]);
      return { ok: true, written, repeats: entries.map((x) => x.text).filter((t) => !written.includes(t)) };
    },
  };
  return { writer, lines, inits };
}

const BOARD = { link_model: null, link_effort: null };

describe('noteChat — a closed chat into memory', () => {
  function setup() {
    const home = tmpDir('qed-chat-');
    const root = path.join(home, 'market');
    fs.mkdirSync(root, { recursive: true });
    ensureLayout(root);
    fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'ai: {}\n');
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ session_id: ID, task: null, state: 'ended', started: '', updated: '', cwd: root }));
    const inventory = path.join(home, 'Desktop', 'inventory');
    fs.mkdirSync(inventory, { recursive: true });
    const env = { home: path.join(home, 'nohome'), tmp: path.join(home, 'tmp'), system: [] };
    // the chat worked in that folder: a tool read a file there
    const journal = journalIn(home, `${CHAT}\n${claude([tool('Read', { file_path: path.join(inventory, 'filter.py') })])}`);
    return { home, root, inventory, env, journal };
  }

  it('another project only if the chat worked there: a folder the answer made up is left out, no .qed made', () => {
    const { home, root, env, journal } = setup();
    const madeUp = path.join(home, 'Desktop', 'other');
    fs.mkdirSync(madeUp, { recursive: true });
    const { runner } = fakeClaude([{ notes: [{ project: madeUp, basis: 'fact', text: 'про чужую папку', files: [] }] }]);
    const { writer, inits } = memWriter();
    const r = noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    expect(r.skipped).toEqual([{ text: 'про чужую папку', why: `папка ${madeUp} в разговоре не встречается` }]);
    expect(inits).toEqual([]);
    expect(mentions(pathsText(condenseJournal(human('cd /c/Users/dev/Desktop/inventory && ls'))), 'C:\\Users\\dev\\Desktop\\inventory', 'C:\\Users\\dev\\Desktop\\inventory')).toBe(process.platform === 'win32');
  });

  it('T-243: the main Codex writes them — codex exec on the notes schema, its failure named so', () => {
    const { root, env, journal } = setup();
    const seen: Array<{ schema: unknown; model: string; effort: string; prompt: string }> = [];
    const codexRunner = (o: { schema: unknown; model: string; effort: string; prompt: string }) => {
      seen.push(o);
      return { code: 0, stdout: '', stderr: '', timedOut: false, answer: JSON.stringify({ notes: [{ project: '', basis: 'fact', text: 'сайт отдаёт остатки раз в час (замер)', files: [] }] }) };
    };
    const runner = () => {
      throw new Error('claude asked');
    };
    const { writer, lines } = memWriter();
    const board = { ...BOARD, chat_agent: 'codex' as const, link_agent: null, link_codex_model: 'gpt-6-mini', link_codex_effort: 'low' as const };
    const r = noteChat(root, ID, { journal, runner, codexRunner, writer, targetEnv: env, board });
    expect(r.outcome).toBe('saved');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ model: 'gpt-6-mini', effort: 'low', schema: NOTES_SCHEMA });
    expect(seen[0].prompt).toContain('почему не пришёл товар');
    expect(lines.get(root)).toEqual(['из чата «Почему не пришёл товар»: факт: сайт отдаёт остатки раз в час (замер)']);
    const { root: root2, env: env2, journal: journal2 } = setup();
    const failing = () => ({ code: 1, stdout: '', stderr: 'ERROR: stream disconnected', timedOut: false, answer: null });
    expect(() => noteChat(root2, ID, { journal: journal2, runner, codexRunner: failing, writer, targetEnv: env2, board })).toThrow(/не выписаны: Codex вышел с кодом 1: stream disconnected/);
  });

  it('lines for its own project and for the other folder it worked in (.qed made there); state remembers them', () => {
    const { root, inventory, env, journal } = setup();
    const { runner, seen } = fakeClaude([
      {
        notes: [
          { project: '', basis: 'taste', text: 'товары без остатка в выдачу не берём — так решил владелец', files: [] },
          { project: inventory, basis: 'fact', text: 'фильтр stock > 0 отсекает товар без остатка (код filter.py)', files: ['filter.py'] },
          { project: 'C:\\nowhere\\at\\all', basis: 'fact', text: 'про пропавшую папку', files: [] },
        ],
      },
    ]);
    const { writer, lines, inits } = memWriter();
    const r = noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    expect(seen).toHaveLength(1);
    expect(seen[0].args).toContain('--json-schema');
    expect(seen[0].args).toEqual(expect.arrayContaining(['--tools', '', '--no-session-persistence']));
    expect(seen[0].prompt).toContain('почему не пришёл товар');
    expect(r.outcome).toBe('saved');
    expect(lines.get(root)).toEqual(['из чата «Почему не пришёл товар»: вкус: товары без остатка в выдачу не берём — так решил владелец']);
    expect(lines.get(inventory)).toEqual(['из чата «Почему не пришёл товар» в проекте market: факт: фильтр stock > 0 отсекает товар без остатка (код filter.py)']);
    expect(inits).toEqual([inventory]);
    expect(r.skipped).toEqual([{ text: 'про пропавшую папку', why: expect.stringMatching(/нет$/) }]);
    const st = readNotesState(root, ID)!;
    expect(st).toMatchObject({ upto: fs.statSync(journal).size, tries: 0, pending: [], title: 'Почему не пришёл товар' });
    expect(st.saved).toHaveLength(2);
    expect(renderChatNotes(r).join('\n')).toMatch(/в память market записано строк: 1[\s\S]*в память inventory записано строк: 1/);

    // nothing new in the journal → no run of Claude
    expect(noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD }).outcome).toBe('unchanged');
    expect(seen).toHaveLength(1);
  });

  it('a chat continued later: asked about the new part only, with what it gave before', () => {
    const { root, env, journal } = setup();
    const { runner, seen } = fakeClaude([{ notes: [{ project: '', basis: 'fact', text: 'первый вывод', files: [] }] }, { notes: [{ project: '', basis: 'fact', text: 'второй вывод', files: [] }] }]);
    const { writer, lines } = memWriter();
    noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    fs.appendFileSync(journal, '\n' + [human('а почему склад Коледино?'), claude([said('Склад закрыт на учёт до 10.11.'), tool('WebFetch', { url: 'https://seller.example/api' })])].join('\n'));
    noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    expect(seen).toHaveLength(2);
    expect(seen[1].prompt).toContain('- из чата «Почему не пришёл товар»: факт: первый вывод');
    expect(seen[1].prompt.indexOf('ниже — новое')).toBeLessThan(seen[1].prompt.indexOf('а почему склад Коледино?'));
    expect(lines.get(root)).toEqual(['из чата «Почему не пришёл товар»: факт: первый вывод', 'из чата «Почему не пришёл товар»: факт: второй вывод']);
  });

  it('a write that fails stays owed and goes on the next run without asking Claude again', () => {
    const { root, env, journal } = setup();
    const { runner, seen } = fakeClaude([{ notes: [{ project: '', basis: 'fact', text: 'вывод', files: ['a.ts'] }] }]);
    const fail = new Set([root]);
    const { writer, lines } = memWriter(fail);
    const r = noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    expect(r.pending).toEqual([{ root, name: 'market', error: expect.stringMatching(/идёт слияние/) }]);
    expect(readNotesState(root, ID)).toMatchObject({ tries: 1, pending: [{ root, entries: [{ text: 'из чата «Почему не пришёл товар»: факт: вывод', files: ['a.ts'] }] }] });
    fail.clear();
    const again = noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD });
    expect(seen).toHaveLength(1);
    expect(again.saved).toEqual([{ root, name: 'market', lines: ['из чата «Почему не пришёл товар»: факт: вывод'] }]);
    expect(lines.get(root)).toHaveLength(1);
    expect(readNotesState(root, ID)).toMatchObject({ tries: 0, pending: [] });
  });

  it('no answer from Claude: nothing written, the try counted, the journal stays unread for the next run', () => {
    const { root, env, journal } = setup();
    const { runner } = fakeClaude([new Error('rate limit')]);
    const { writer, lines } = memWriter();
    expect(() => noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD })).toThrow(/не выписаны: Claude вышел с кодом 1: rate limit/);
    expect(readNotesState(root, ID)).toMatchObject({ upto: 0, tries: 1, error: expect.stringMatching(/rate limit/) });
    expect(lines.size).toBe(0);
    expect(fs.existsSync(chatNotesPath(root, ID).replace(/\.json$/, '.lock'))).toBe(false);
  });

  it('no question or a quick one: no run of Claude; a task session, a busy lock, no journal — refused', () => {
    const { root, home, env } = setup();
    const { runner, seen } = fakeClaude([{ notes: [] }]);
    const { writer } = memWriter();
    const quick = journalIn(home, [human('привет'), claude([said('Привет! Чем помочь?')])].join('\n'), 'quick.jsonl');
    expect(noteChat(root, ID, { journal: quick, runner, writer, targetEnv: env, board: BOARD }).outcome).toBe('nothing');
    expect(seen).toHaveLength(0);
    const opened = journalIn(home, JSON.stringify({ type: 'permission-mode', permissionMode: 'default' }), 'opened.jsonl');
    const other = '8e2f1d3b-4c5d-4e6f-9a71-8293a4b5c6d7';
    expect(noteChat(root, other, { journal: opened, runner, writer, targetEnv: env, board: BOARD }).outcome).toBe('nothing');
    fs.writeFileSync(sessionPath(root, other), JSON.stringify({ session_id: other, task: 'T-001', state: 'ended', started: '', updated: '', cwd: root }));
    expect(() => noteChat(root, other, { journal: opened, runner, writer })).toThrow(/сессия задачи T-001/);
    fs.writeFileSync(chatNotesPath(root, ID).replace(/\.json$/, '.lock'), '{}');
    expect(() => noteChat(root, ID, { journal: quick, runner, writer })).toThrow(/уже выписывает другой запуск/);
    expect(() => noteChat(root, 'not-an-id', {})).toThrow(/не идентификатор/);
    expect(() => noteChat(root, '9f3a2e4c-5d6e-4f70-8b82-93a4b5c6d7e8', { journal: path.join(home, 'none.jsonl') })).toThrow(/журнала чата нет/);
  });

  it('--dry-run: the plan, nothing written, no state', () => {
    const { root, inventory, env, journal } = setup();
    const { runner } = fakeClaude([{ notes: [{ project: inventory, basis: 'assumption', text: 'склад, наверное, закрыт', files: [] }] }]);
    const { writer, lines, inits } = memWriter();
    const r = noteChat(root, ID, { journal, runner, writer, targetEnv: env, board: BOARD, dryRun: true });
    expect(r.planned).toEqual([{ root: inventory, fresh: true, lines: ['из чата «Почему не пришёл товар» в проекте market: допущение: склад, наверное, закрыт'] }]);
    expect(lines.size + inits.length).toBe(0);
    expect(readNotesState(root, ID)).toBeNull();
    expect(renderChatNotes(r)[0]).toMatch(/в память inventory пойдёт строк: 1 \(папки \.qed там нет/);
  });
});

describe('cliWriter — the real qed init and qed log --batch', () => {
  it('a folder without .qed gets one; the lines land in its log, one commit; a repeat is left out', () => {
    const dir = path.join(tmpDir(), 'inventory');
    fs.mkdirSync(dir);
    initCachedTestRepo(dir);
    fs.writeFileSync(path.join(dir, 'parser.py'), 'x\n');
    git(['add', '.'], dir);
    git(['commit', '-q', '-m', 'init'], dir);
    expect(cliWriter.init(dir)).toBe('');
    expect(fs.existsSync(path.join(dir, '.qed', 'config.yaml'))).toBe(true);
    const entries = [{ text: 'из чата «x» в проекте market: факт: фильтр stock', files: ['parser.py'] }];
    const r = cliWriter.log(dir, entries, 'qed chat-notes: 1 из чата «x»');
    expect(r).toEqual({ ok: true, written: [entries[0].text], repeats: [] });
    expect(readLog(dir)).toEqual([entries[0].text]);
    expect(git(['log', '-1', '--format=%s'], dir).stdout.trim()).toBe('qed chat-notes: 1 из чата «x»');
    expect(cliWriter.log(dir, entries, 'again')).toEqual({ ok: true, written: [], repeats: [entries[0].text] });
  }, 60_000);
});

describe('noteChat — a chat on Antigravity (T-253)', () => {
  const CONV = 'dddddddd-0000-4000-8000-000000500074';
  const step = (i: number, source: string, type: string, rest: Record<string, unknown>) => JSON.stringify({ step_index: i, source, type, status: 'DONE', created_at: '2026-11-22T16:00:00Z', ...rest });
  const ask = (words: string) => `<USER_REQUEST>\n${words}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>`;

  function setup() {
    const home = tmpDir('qed-agychat-');
    const qedHome = path.join(home, '.qed');
    const root = path.join(home, 'market');
    fs.mkdirSync(root, { recursive: true });
    ensureLayout(root);
    fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'ai: {}\n');
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ session_id: ID, task: null, state: 'ended', started: '', updated: '', cwd: root, agent: 'antigravity', agy_session: CONV }));
    // agy's transcript of the conversation, in the main sessions' profile under QED_HOME
    const transcript = path.join(qedHome, 'agy-main', '.gemini', 'antigravity-cli', 'brain', CONV, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      [
        step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: ask('почему не пришёл товар 4417 в выдачу?') }),
        step(1, 'MODEL', 'PLANNER_RESPONSE', { thinking: 'секретные мысли', tool_calls: [{ name: 'view_file', args: { AbsolutePath: JSON.stringify(path.join(root, 'filter.py')) } }] }),
        step(2, 'MODEL', 'VIEW_FILE', { content: 'Created At: x\nCompleted At: y\nfilter.py:12: if item.stock <= 0: continue' }),
        step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'Товар отсекает фильтр stock > 0: у 4417 остаток 0.' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const env = { home: path.join(home, 'nohome'), tmp: path.join(home, 'tmp'), system: [] };
    return { root, env, transcript, processEnv: { ...process.env, QED_HOME: qedHome } };
  }

  it('the transcript of its conversation, the main Antigravity writes them; a second run — nothing new', () => {
    const { root, env, transcript, processEnv } = setup();
    const seen: Array<{ schema: unknown; model: string; effort: string; prompt: string; system: string }> = [];
    const agyRunner = (o: { schema: unknown; model: string; effort: string; prompt: string; system: string }) => {
      seen.push(o);
      const answer = { notes: [{ project: '', basis: 'fact', text: 'фильтр stock > 0 отсекает товар без остатка (код filter.py)', files: ['filter.py'] }] };
      return { code: 0, stdout: `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify(answer), structured_output: answer } })}\n`, stderr: '', timedOut: false };
    };
    const runner = () => {
      throw new Error('claude asked');
    };
    const { writer, lines } = memWriter();
    const board = { ...BOARD, chat_agent: 'antigravity' as const, link_agent: null, link_agy_model: 'gemini-3.8-flash', link_agy_effort: 'low' as const };
    const r = noteChat(root, ID, { runner, agyRunner, writer, targetEnv: env, board, env: processEnv });
    expect(r).toMatchObject({ outcome: 'saved', journal: transcript, title: 'почему не пришёл товар 4417 в выдачу?' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ model: 'gemini-3.8-flash', effort: 'low', schema: NOTES_SCHEMA });
    expect(seen[0].prompt).toContain('разговора человека с Antigravity');
    expect(seen[0].prompt).toContain('Antigravity: Товар отсекает фильтр');
    expect(seen[0].prompt).not.toContain('секретные мысли');
    expect(lines.get(root)).toEqual(['из чата «почему не пришёл товар 4417 в выдачу?»: факт: фильтр stock > 0 отсекает товар без остатка (код filter.py)']);
    expect(readNotesState(root, ID)).toMatchObject({ upto: fs.statSync(transcript).size, journal: transcript });
    // nothing new since: the model is not asked again
    expect(noteChat(root, ID, { runner, agyRunner, writer, targetEnv: env, board, env: processEnv }).outcome).toBe('unchanged');
    expect(seen).toHaveLength(1);
  });

  it('no conversation recorded or no transcript — said so; agy’s failure named', () => {
    const { root, env, processEnv } = setup();
    const { writer } = memWriter();
    const board = { ...BOARD, chat_agent: 'antigravity' as const, link_agent: null };
    const failing = () => ({ code: 0, stdout: '{"event":"result","result":{"status":"ERROR","error":"You have exhausted your quota on this model."}}\n', stderr: '', timedOut: false });
    expect(() => noteChat(root, ID, { agyRunner: failing, writer, targetEnv: env, board, env: processEnv })).toThrow(/не выписаны: Antigravity вернул ошибку: You have exhausted your quota/);
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ session_id: ID, task: null, state: 'ended', started: '', updated: '', cwd: root, agent: 'antigravity' }));
    expect(() => noteChat(root, ID, { writer, targetEnv: env, board, env: processEnv })).toThrow(`разговора Antigravity нет: у сессии ${ID} не записан её разговор`);
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ session_id: ID, task: null, state: 'ended', started: '', updated: '', cwd: root, agent: 'antigravity', agy_session: '00000000-0000-4000-8000-000000000000' }));
    expect(() => noteChat(root, ID, { writer, targetEnv: env, board, env: processEnv })).toThrow(/разговора Antigravity нет: файла разговора 00000000-0000-4000-8000-000000000000 нет в /);
  });
});
