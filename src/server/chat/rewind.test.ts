/**
 * The rewind of the chat (T-078, T-210, T-212): by keys over a model of Claude Code's screen (fixtures/claude-rewind.mjs,
 * laid out as the live screens of 2.1.312) — the walk up the list, the digit read off the confirmation, the refusals with
 * the window closed; the rewind's line read back as a cut; the run of `claude --rewind-files` (fixtures/fake-claude.mjs,
 * as 2.1.319 answers).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatItem } from '../../shared/api.js';
import { RewindScreen } from '../../../fixtures/claude-rewind.mjs';
import { CLEAR_INPUT, ENTER, ESC } from './input.js';
import { parseLine } from './parse.js';
import { REWIND_FILES_ENV, UP, choices, filesWhy, rewindFiles, rewindInTerminal, rewindTarget, sameRow, selectedRow, type RewindIo, type RewindTarget } from './rewind.js';
import { rewindMark, writeRewindMark } from './rewindmark.js';

const io = (s: RewindScreen, refuse: string | null = null): RewindIo => ({
  write: (d) => s.write(d),
  screen: async () => s.lines(),
  check: () => refuse,
});
const target = (text: string, same = 0, steps = 1): RewindTarget => ({ text, same, steps });
const user = (id: string, text: string, more: object = {}): ChatItem => ({ kind: 'user', id, at: '', text, ...more });

describe('the rows of Claude Code’s list', () => {
  it('a row is the message: the same text, its start cut with «…», a skill, a `!` command; not a shorter one', () => {
    expect(sameRow('ответь одним словом: два', 'ответь одним словом: два')).toBe(true);
    expect(sameRow('сделай кэш ответов API, чтобы повторный запрос шёл…', 'сделай кэш ответов API, чтобы повторный запрос шёл мимо сети')).toBe(true);
    expect(sameRow('первая строка', 'первая строка\nвторая')).toBe(true);
    expect(sameRow('Skill(qed-task)', '/qed-task T-078')).toBe(true);
    expect(sameRow('Skill(qed-task)', '/qed-taskish')).toBe(false);
    expect(sameRow('/model opus', '/model opus')).toBe(true);
    expect(sameRow('! echo hi', '!echo hi')).toBe(true);
    expect(sameRow('да', 'да, сделай')).toBe(false);
    expect(sameRow('(current)', 'ответь')).toBe(false);
    expect(sameRow('', '')).toBe(false);
  });

  it('the cursor’s row is looked for under «Rewind» only; the choices of the confirmation by their digits', () => {
    const s = new RewindScreen(['раз', 'два']);
    s.write(ESC);
    s.write(ESC);
    // the conversation above holds `❯ раз` too: the list's row is «(current)»
    expect(selectedRow(s.lines())).toBe('(current)');
    s.write(UP);
    expect(selectedRow(s.lines())).toBe('два');
    s.write(ENTER);
    expect([...choices(s.lines())]).toEqual([
      ['Restore conversation', '1'],
      ['Summarize from here', '2'],
      ['Summarize up to here', '3'],
      ['Never mind', '4'],
    ]);
  });

  it('the target: messages reading the same after it and the rows up to it; queued ones and other items do not count', () => {
    const items: ChatItem[] = [
      user('u1', 'раз'),
      { kind: 'text', id: 't1', at: '', text: 'Ок' },
      user('u2', 'два'),
      user('u3', 'два  '),
      user('u4', 'три'),
      user('q1', 'два', { queued: true }),
    ];
    expect(rewindTarget(items, 'u2')).toEqual({ text: 'два', same: 1, steps: 3 });
    expect(rewindTarget(items, 'u4')).toEqual({ text: 'три', same: 0, steps: 1 });
    expect(rewindTarget(items, 'q1')).toBeUndefined();
    expect(rewindTarget(items, 't1')).toBeUndefined();
  });
});

describe('rewinding in the terminal', () => {
  it('the first of two messages reading the same: input cleared, Esc Esc, ↑ to it, Enter, «Restore conversation» by its digit', async () => {
    const s = new RewindScreen(['раз', 'два', 'два', 'три']);
    expect(await rewindInTerminal(io(s), target('два', 1, 3), false)).toEqual({ ok: true, code: false });
    expect(s.restored).toEqual({ index: 1, code: false, conversation: true });
    expect(s.messages).toEqual(['раз']);
    expect(s.input).toBe('два');
    expect(s.summarized).toBe(false);
    expect(s.keys).toEqual([CLEAR_INPUT, CLEAR_INPUT, ESC, ESC, UP, UP, UP, ENTER, '1']);
  });

  it('the files: «Restore code and conversation» when asked and there are changes; else «Restore conversation» by its own digit', async () => {
    const both = new RewindScreen(['раз', 'два'], { files: true });
    expect(await rewindInTerminal(io(both), target('раз', 0, 2), true)).toEqual({ ok: true, code: true });
    expect(both.restored).toEqual({ index: 0, code: true, conversation: true });
    expect(both.keys.at(-1)).toBe('1');

    const talkOnly = new RewindScreen(['раз', 'два'], { files: true });
    expect(await rewindInTerminal(io(talkOnly), target('два'), false)).toEqual({ ok: true, code: false });
    expect(talkOnly.restored).toEqual({ index: 1, code: false, conversation: true });
    expect(talkOnly.keys.at(-1)).toBe('2');

    const nothingChanged = new RewindScreen(['раз', 'два']);
    expect(await rewindInTerminal(io(nothingChanged), target('два'), true)).toEqual({ ok: true, code: false });
    expect(nothingChanged.keys.at(-1)).toBe('1');
  });

  it('a long message cut with «…», a draft in the input, the list over the screen’s two rows', async () => {
    const long = 'сделай кэш ответов API с TTL из config.yaml и проверь, что повторный запрос за 5 мс не идёт в сеть, а берётся из памяти';
    const s = new RewindScreen([long, 'два', 'три', 'четыре', 'пять']);
    s.input = 'черновик из терминала';
    expect(await rewindInTerminal(io(s), target(long, 0, 5), false)).toEqual({ ok: true, code: false });
    expect(s.restored?.index).toBe(0);
    expect(s.input).toBe(long);
  });

  it('checkpoints off: Enter on the message rewinds at once', async () => {
    const s = new RewindScreen(['раз', 'два'], { checkpoints: false });
    expect(await rewindInTerminal(io(s), target('два'), false)).toEqual({ ok: true, code: false });
    expect(s.restored).toEqual({ index: 1, code: false, conversation: true });
  });

  it('no such row: up to the top, then Esc — the window closed, nothing picked', async () => {
    const s = new RewindScreen(['раз', 'два']);
    const r = await rewindInTerminal(io(s), target('такого не было', 0, 2), false);
    expect(r).toEqual({ ok: false, why: 'сообщения нет в списке отката Claude Code → открой терминал и откати там (Esc Esc)' });
    expect(s.mode).toBe('prompt');
    expect(s.restored).toBeNull();
    expect(s.keys).not.toContain(ENTER);
  });

  it('nothing to rewind, a window that never opens, a refusal before the first key, a process gone', async () => {
    const empty = new RewindScreen([]);
    expect(await rewindInTerminal(io(empty), target('раз'), false)).toEqual({ ok: false, why: 'Claude Code пока нечего откатывать' });
    expect(empty.mode).toBe('prompt');

    const frozen = new RewindScreen(['раз'], { frozen: true });
    expect(await rewindInTerminal(io(frozen), target('раз'), false)).toMatchObject({ ok: false, why: expect.stringContaining('окно отката Claude Code не открылось') });
    expect(frozen.keys).toEqual([CLEAR_INPUT, CLEAR_INPUT, ESC, ESC]);

    const busy = new RewindScreen(['раз']);
    expect(await rewindInTerminal(io(busy, 'Claude сейчас работает'), target('раз'), false)).toEqual({ ok: false, why: 'Claude сейчас работает' });
    expect(busy.keys).toEqual([]);

    const s = new RewindScreen(['раз']);
    const gone: RewindIo = { ...io(s), write: () => false };
    expect(await rewindInTerminal(gone, target('раз'), false)).toEqual({ ok: false, why: 'процесс Claude не запущен или уже вышел' });

    const unread: RewindIo = { ...io(s), screen: async () => null };
    expect(await rewindInTerminal(unread, target('раз'), false)).toMatchObject({ ok: false, why: expect.stringContaining('не читается') });
  });

  it('the list already open at the confirmation (left so in the terminal): back to the list, then on', async () => {
    const s = new RewindScreen(['раз', 'два', 'три']);
    s.write(ESC);
    s.write(ESC);
    s.write(UP);
    s.write(ENTER);
    s.keys = [];
    expect(await rewindInTerminal(io(s), target('два', 0, 2), false)).toEqual({ ok: true, code: false });
    expect(s.restored?.index).toBe(1);
    expect(s.keys[0]).toBe(ESC);
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.resolve(here, '../../../fixtures/fake-claude.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qed-rewind-'));

describe('the line of a rewind (T-212 over chat/rewindmark.ts)', () => {
  it("to an item of Claude's — no cut, the conversation goes on from the row kept; to the person's message — the cut too", async () => {
    const dir = tmp();
    const file = path.join(dir, 's-1.jsonl');
    fs.writeFileSync(file, '{"type":"user"}');
    await writeRewindMark(file, rewindMark(file, undefined, 'leaf-1'));
    await writeRewindMark(file, rewindMark(file, 'msg-2', null));
    const [, claude, person] = fs.readFileSync(file, 'utf8').split(/\n/);
    expect(JSON.parse(claude)).toEqual({ type: 'last-prompt', leafUuid: 'leaf-1', explicit: true, rewound: true, sessionId: 's-1' });
    expect(parseLine(claude)).toEqual({ r: 'cut', leaf: 'leaf-1' });
    expect(parseLine(person)).toEqual({ r: 'cut', leaf: null, cut: 'msg-2' });
  });
});

describe('the files back (claude --resume … --rewind-files …)', () => {
  const saved = process.env.QED_CLAUDE_BIN;
  beforeAll(() => {
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.QED_CLAUDE_BIN;
    else process.env.QED_CLAUDE_BIN = saved;
  });

  it('goes with the SDK switch of checkpoints on: the conversation and the message passed, done', async () => {
    const dir = tmp();
    const log = path.join(dir, 'log.jsonl');
    const r = await rewindFiles({ cwd: dir, conv: 'conv-1', message: 'msg-1', env: { ...process.env, QED_FAKE_LOG: log, QED_TASK: 'T-1' } });
    expect(r).toEqual({ ok: true });
    const run = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { argv: string[]; env: Record<string, string> };
    expect(run.argv).toEqual(['--resume', 'conv-1', '--rewind-files', 'msg-1']);
    expect(run.env).toMatchObject({ ...REWIND_FILES_ENV, QED_HOOK_SKIP: '1' });
    expect(run.env.QED_TASK).toBeUndefined();
  });

  it('no checkpoint for the message — said in plain words; the switch off — said so', async () => {
    const dir = tmp();
    expect(await rewindFiles({ cwd: dir, conv: 'c', message: 'm', env: { ...process.env, QED_FAKE_REWIND_FILES: 'none' } })).toEqual({
      ok: false,
      why: 'Claude Code не хранит снимок файлов к этому сообщению',
    });
    expect(filesWhy('Error: File rewinding is not enabled.\n')).toBe('в Claude Code выключены снимки файлов');
    expect(filesWhy('Error: --rewind-files requires a user message UUID, but u2 is not a user message in this session\n')).toBe('Claude Code не нашёл этого сообщения в разговоре');
    expect(filesWhy('')).toBe('Claude Code вышел с ошибкой без объяснения');
    expect(filesWhy('Error: something else\n')).toBe('Claude Code: something else');
  });

  it('a claude that does not start, one that hangs — no rejection, the reason', async () => {
    const dir = tmp();
    const hang = path.join(dir, 'hang.mjs');
    fs.writeFileSync(hang, 'setTimeout(() => {}, 60_000);\n');
    const before = process.env.QED_CLAUDE_BIN;
    try {
      // the binary is the server's (QED_CLAUDE_BIN of its own environment), not the run's
      process.env.QED_CLAUDE_BIN = path.join(dir, 'нет-такого.exe');
      expect((await rewindFiles({ cwd: dir, conv: 'c', message: 'm' })).ok).toBe(false);
      process.env.QED_CLAUDE_BIN = hang;
      expect(await rewindFiles({ cwd: dir, conv: 'c', message: 'm', timeoutMs: 300 })).toEqual({ ok: false, why: 'Claude Code не вернул файлы за 1 с' });
    } finally {
      process.env.QED_CLAUDE_BIN = before;
    }
  });
});
