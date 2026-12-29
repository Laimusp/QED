/**
 * Codex's items → the chat's rows (T-229), on items of the live recordings of Codex CLI 0.170's app-server
 * (fixtures/codex/*.jsonl: `{t, NOTE, params}` notifications, `{t, RESULT, r}` answers, as recorded 18.11).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CHAT_TEXT_MAX, type ChatAgentItem, type ChatTextItem, type ChatToolItem, type ChatUserItem } from '../../shared/api.js';
import { formatCodexQuestionReply } from '../../shared/quick-reply.js';
import { COMPACT_TEXT, INTERRUPTED_TEXT, agentTaskName, cleanOutput, collabState, lastLine, mapItem, parseDiff, shellSplit, tokenCount, turnNote, unwrapShell, type MapContext } from './items.js';

interface Line {
  t: number;
  NOTE?: string;
  RESULT?: string;
  params?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  r?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../fixtures/codex');
const lines = (name: string): Line[] =>
  fs
    .readFileSync(path.join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);

const rich = lines('rich.jsonl');
const turn1 = lines('turn1.jsonl');
/** the folder of the recorded thread: its paths are shown relative to it */
const CWD: string = rich.find((l) => l.RESULT === 'thread/start')!.r.result.cwd;

function note(file: Line[], method: string, id: string): Record<string, unknown> {
  const l = file.find((x) => x.NOTE === method && x.params?.item?.id === id);
  if (!l) throw new Error(`no ${method} of ${id}`);
  return l.params.item;
}
const completed = (id: string, file = rich) => note(file, 'item/completed', id);
const started = (id: string, file = rich) => note(file, 'item/started', id);
const ctx = (o: Partial<MapContext> = {}): MapContext => ({ cwd: CWD, done: true, at: '2026-11-18T00:00:00.000Z', ...o });
const one = <T>(item: unknown, c: MapContext = ctx()): T => {
  const out = mapItem(item, c);
  expect(out).toHaveLength(1);
  return out[0] as T;
};

describe('commands', () => {
  it('every recorded command: the script inside Codex’s PowerShell is what Codex itself parsed', () => {
    const all = rich.filter((l) => l.NOTE === 'item/completed' && l.params.item.type === 'commandExecution').map((l) => l.params.item);
    expect(all.length).toBeGreaterThanOrEqual(5);
    for (const c of all) {
      expect(c.command).toMatch(/powershell\.exe" -Command /);
      expect(unwrapShell(c.command)).toBe(c.commandActions[0].command);
    }
  });

  it('a word glued of a double-quoted and a single-quoted part ("…"\'$false))\') is one word', () => {
    const c = completed('exec-dddddddd-0000-4000-8000-000000500005');
    expect(shellSplit(c.command as string)).toEqual(['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', "[System.IO.File]::WriteAllText((Join-Path (Get-Location) 'probe.txt'), 'hello', [System.Text.UTF8Encoding]::new($false))"]);
    expect(shellSplit('"open')).toBeNull();
    expect(unwrapShell("bash -lc 'ls -la'")).toBe('ls -la');
    expect(unwrapShell('git status')).toBe('git status');
  });

  it('a command → Bash: its line, the whole script, its output, its time', () => {
    const t = one<ChatToolItem>(completed('exec-dddddddd-0000-4000-8000-000000500071', turn1), ctx({ cwd: 'C:\\Users\\dev\\qed\\.qed\\wt\\T-229' }));
    expect(t).toMatchObject({ kind: 'tool', id: 'exec-dddddddd-0000-4000-8000-000000500071', name: 'Bash', title: 'echo qed-probe', status: 'ok', detail: 'echo qed-probe', result: 'qed-probe', ms: 0 });
  });

  it('T-414: single commandAction type=read with path renders as Read with relative path, clipped output and error status', () => {
    const running = one<ChatToolItem>(started('exec-dddddddd-0000-4000-8000-000000500007'), ctx({ done: false }));
    expect(running).toMatchObject({ kind: 'tool', id: 'exec-dddddddd-0000-4000-8000-000000500007', name: 'Read', title: 'probe.txt', detail: 'probe.txt', status: 'running' });
    expect(running.result).toBeUndefined();

    const ok = one<ChatToolItem>(completed('exec-dddddddd-0000-4000-8000-000000500007'));
    expect(ok).toMatchObject({ kind: 'tool', id: 'exec-dddddddd-0000-4000-8000-000000500007', name: 'Read', title: 'probe.txt', detail: 'probe.txt', status: 'ok', result: 'world', ms: 0 });
    expect(ok.at).toBe(new Date(1794981910533).toISOString());
    expect(lastLine(ok)).toBe('Чтение · probe.txt');

    // Relative read path resolves against command cwd; long read output clips to CHAT_TEXT_MAX
    const big = `START_${'x'.repeat(CHAT_TEXT_MAX + 500)}_END`;
    const nested = one<ChatToolItem>({
      ...completed('exec-dddddddd-0000-4000-8000-000000500007'),
      id: 'exec-read-sub',
      cwd: `${CWD}\\src`,
      commandActions: [{ type: 'read', command: 'Get-Content app.ts', name: 'app.ts', path: 'app.ts' }],
      aggregatedOutput: big,
    });
    expect(nested).toMatchObject({ name: 'Read', title: 'src/app.ts', detail: 'src/app.ts', status: 'ok' });
    expect(nested.result?.length).toBeLessThanOrEqual(CHAT_TEXT_MAX);
    expect(nested.result?.startsWith('START_')).toBe(true);
    expect(nested.result?.endsWith('_END')).toBe(true);

    // Multi-action commands, non-read action types, or read without path stay Bash
    const multi = one<ChatToolItem>({
      ...completed('exec-dddddddd-0000-4000-8000-000000500007'),
      id: 'exec-multi',
      commandActions: [
        { type: 'read', command: 'cat a.txt', name: 'a.txt', path: `${CWD}\\a.txt` },
        { type: 'read', command: 'cat b.txt', name: 'b.txt', path: `${CWD}\\b.txt` },
      ],
    });
    expect(multi.name).toBe('Bash');

    const nonRead = one<ChatToolItem>({
      ...completed('exec-dddddddd-0000-4000-8000-000000500007'),
      id: 'exec-search',
      commandActions: [{ type: 'search', command: 'rg foo', query: 'foo', path: `${CWD}\\src` }],
    });
    expect(nonRead.name).toBe('Bash');

    const noPath = one<ChatToolItem>({
      ...completed('exec-dddddddd-0000-4000-8000-000000500007'),
      id: 'exec-nopath',
      commandActions: [{ type: 'read', command: 'cat', name: '', path: '' }],
    });
    expect(noPath.name).toBe('Bash');
  });

  it('started → running, no output yet; a command that printed nothing has no result', () => {
    const t = one<ChatToolItem>(started('exec-dddddddd-0000-4000-8000-000000500004'), ctx({ done: false }));
    expect(t.status).toBe('running');
    expect(t.result).toBeUndefined();
    const done = one<ChatToolItem>(completed('exec-dddddddd-0000-4000-8000-000000500004'));
    expect(done).toMatchObject({ status: 'ok', title: "Set-Content -LiteralPath probe.txt -Value 'hello' -Encoding utf8" });
    expect(done.result).toBeUndefined();
  });

  it('no aggregated output: the output kept from its deltas; CRLF and blank edges go', () => {
    const ping = completed('exec-dddddddd-0000-4000-8000-000000500020');
    const deltas = rich
      .filter((l) => l.NOTE === 'item/commandExecution/outputDelta' && l.params.itemId === ping.id)
      .map((l) => l.params.delta as string)
      .join('');
    const t = one<ChatToolItem>({ ...ping, aggregatedOutput: null }, ctx({ output: deltas }));
    expect(t.result).toMatch(/^Reply from 127\.0\.0\.1: bytes=32 time<1ms TTL=128\n/);
    expect(t.result).toMatch(/Average = 0ms$/);
    expect(t.result).not.toContain('\r');
    expect(t.ms).toBe(7046);
    expect(cleanOutput('\u001b[31mred\u001b[0m\r\n')).toBe('red');
  });

  it('a non-zero exit code → error, the code told', () => {
    const t = one<ChatToolItem>({ ...completed('exec-dddddddd-0000-4000-8000-000000500007'), exitCode: 1 });
    expect(t.name).toBe('Read');
    expect(t.status).toBe('error');
    expect(t.result).toBe('world\n(код выхода 1)');
  });
});

describe('file edits', () => {
  it('apply_patch of the recording → Edit: the file relative to the session, the lines it took out and put', () => {
    const t = one<ChatToolItem>(completed('exec-dddddddd-0000-4000-8000-000000500006'));
    expect(t).toMatchObject({ kind: 'tool', name: 'Edit', title: 'probe.txt', status: 'ok', diff: { path: 'probe.txt', removed: 'hello', added: 'world' } });
  });

  it('several files → a row each, `<id>:<n>`; an added file → Write with its content; a deleted one', () => {
    const item = completed('exec-dddddddd-0000-4000-8000-000000500006');
    const change = (item.changes as Array<Record<string, unknown>>)[0];
    const rows = mapItem({ ...item, changes: [change, { path: path.join(CWD, 'new.txt'), kind: { type: 'add' }, diff: 'line one\nline two\n' }, { path: path.join(CWD, 'old.txt'), kind: { type: 'delete' }, diff: 'gone\n' }] }, ctx()) as ChatToolItem[];
    expect(rows.map((r) => [r.id, r.name, r.title])).toEqual([
      [`${item.id}:0`, 'Edit', 'probe.txt'],
      [`${item.id}:1`, 'Write', 'new.txt'],
      [`${item.id}:2`, 'Edit', 'old.txt'],
    ]);
    expect(rows[1].diff).toEqual({ path: 'new.txt', removed: '', added: 'line one\nline two\n' });
    expect(rows[2]).toMatchObject({ diff: { removed: 'gone\n', added: '' }, detail: 'файл удалён' });
  });

  it('a unified diff of several hunks: context kept on both sides, hunks apart, marks and «No newline» gone', () => {
    const d = parseDiff('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n@@ -9 +9 @@\n-a\n\\ No newline at end of file\n+b\n');
    expect(d).toEqual({ removed: 'keep\nold\n⋯\na', added: 'keep\nnew\n⋯\nb' });
  });
});

describe('messages', () => {
  it('a message of the person with a picture: its text, the number of its pictures', () => {
    const u = one<ChatUserItem>(completed('dddddddd-0000-4000-8000-000000500017'));
    expect(u).toEqual({ kind: 'user', id: 'dddddddd-0000-4000-8000-000000500017', at: new Date(1794981928148).toISOString(), text: 'What single color fills this picture? One word.', images: 1 });
  });

  it('a skill or a slash command is a command; an empty input (a turn QED starts after a Stop’s block) is no message', () => {
    const base = completed('dddddddd-0000-4000-8000-000000500017');
    expect(one<ChatUserItem>({ ...base, content: [{ type: 'skill', name: 'qed-task', path: 'x' }, { type: 'text', text: '$qed-task T-1', text_elements: [] }] }).command).toBe(true);
    expect(one<ChatUserItem>({ ...base, content: [{ type: 'text', text: '/review', text_elements: [] }] }).command).toBe(true);
    expect(one<ChatUserItem>({ ...base, content: [{ type: 'text', text: '$100 за час', text_elements: [] }] }).command).toBeUndefined();
    expect(mapItem({ ...base, content: [] }, ctx())).toEqual([]);
  });

  it('Codex’s text (commentary and the final answer) → a text; an empty commentary (Codex 0.154 of turn1) → nothing', () => {
    const c = one<ChatTextItem>(completed('msg_dddddddddddddddddddddddddddddddddddddddddddd500002'));
    expect(c).toMatchObject({ kind: 'text', text: 'Создаю файл, затем изменю его через `apply_patch` и проверю содержимое командой оболочки.' });
    expect(c.live).toBeUndefined();
    const empty = completed('msg_dddddddddddddddddddddddddddddddddddddddddddd500054', turn1);
    expect(empty.text).toBe('');
    expect(mapItem(empty, ctx())).toEqual([]);
    // 0.154 kept no times on items: the time the chat gives
    expect(one<ChatTextItem>(completed('msg_dddddddddddddddddddddddddddddddddddddddddddd500055', turn1)).at).toBe('2026-11-18T00:00:00.000Z');
  });

  it('the files a text names come from `files` (the session’s own texts only)', () => {
    const c = one<ChatTextItem>(completed('msg_dddddddddddddddddddddddddddddddddddddddddddd500005'), ctx({ files: () => [{ path: 'C:\\x\\a.png', name: 'a.png', size: 1, kind: 'image' }] }));
    expect(c.files).toHaveLength(1);
  });

  it('T-407: imageGeneration attaches only confirmed raster image files and omits running, failed, SVG or non-image paths', () => {
    const pngPath = 'C:\\Users\\dev\\.codex\\generated_images\\thr-1\\exec-1.png';
    const sent = (paths: unknown) => {
      const list = Array.isArray(paths) ? (paths as string[]) : [];
      return list.map((p) => ({
        path: p,
        name: path.win32.basename(p),
        size: 128,
        kind: /\.(?:png|jpg|jpeg|webp|gif|avif|bmp|svg)$/i.test(p) ? ('image' as const) : ('file' as const),
      }));
    };

    const ok = one<ChatToolItem>(
      { type: 'imageGeneration', id: 'ig-ok', status: 'completed', revisedPrompt: 'Логотип в тёмной теме', savedPath: pngPath },
      ctx({ done: true, sent }),
    );
    expect(ok).toMatchObject({
      kind: 'tool',
      id: 'ig-ok',
      name: 'ImageGeneration',
      status: 'ok',
      title: 'Логотип в тёмной теме',
      files: [{ path: pngPath, name: 'exec-1.png', size: 128, kind: 'image' }],
    });

    const running = one<ChatToolItem>(
      { type: 'imageGeneration', id: 'ig-run', status: 'inProgress', revisedPrompt: 'В процессе', savedPath: pngPath },
      ctx({ done: false, sent }),
    );
    expect(running.status).toBe('running');
    expect(running.files).toBeUndefined();

    const failed = one<ChatToolItem>(
      { type: 'imageGeneration', id: 'ig-fail', status: 'failed', failure: { type: 'usageLimitExceeded' }, savedPath: pngPath },
      ctx({ done: true, sent }),
    );
    expect(failed.status).toBe('error');
    expect(failed.files).toBeUndefined();

    const cancelled = one<ChatToolItem>(
      { type: 'imageGeneration', id: 'ig-cancel', status: 'cancelled', savedPath: pngPath },
      ctx({ done: true, sent }),
    );
    expect(cancelled.status).toBe('error');
    expect(cancelled.files).toBeUndefined();

    for (const bad of [
      'C:\\Users\\dev\\.codex\\auth.json',
      'C:\\Users\\dev\\.codex\\generated_images\\thr-1\\evil.svg',
      'C:\\Users\\dev\\.codex\\generated_images\\thr-1\\notes.txt',
    ]) {
      const item = one<ChatToolItem>(
        { type: 'imageGeneration', id: `ig-bad-${path.win32.basename(bad)}`, status: 'completed', revisedPrompt: 'bad', savedPath: bad },
        ctx({ done: true, sent }),
      );
      expect(item.files, bad).toBeUndefined();
    }
  });

  it('reasoning gives nothing; the compaction a note once it ends', () => {
    expect(mapItem(completed('rs_dddddddddddddddddddddddddddddddddddddddddddd500001'), ctx())).toEqual([]);
    const compact = completed('dddddddd-0000-4000-8000-000000500025');
    expect(mapItem(started('dddddddd-0000-4000-8000-000000500025'), ctx({ done: false }))).toEqual([]);
    expect(mapItem(compact, ctx())).toEqual([{ kind: 'note', id: compact.id, at: new Date(1794981954103).toISOString(), note: 'compact', text: COMPACT_TEXT }]);
  });

  it('T-353: async agentMessage with structured questions extracts options without duplicating list and ignores plain lists', () => {
    const asyncItem = {
      type: 'agentMessage',
      id: 'msg_async_1',
      delivery: 'async',
      text: 'Собрать сборку сейчас?\n- Да, собери\n- Позже',
      questions: [{ title: 'Собрать сборку сейчас?', options: ['Да, собери', 'Позже'] }],
    };
    expect(one<ChatTextItem>(asyncItem)).toEqual({
      kind: 'text',
      id: 'msg_async_1',
      at: '2026-11-18T00:00:00.000Z',
      text: '',
      questions: [{ index: 0, title: 'Собрать сборку сейчас?', options: ['Да, собери', 'Позже'] }],
    });
    expect(lastLine(one<ChatTextItem>(asyncItem))).toBe('Собрать сборку сейчас?');

    // Empty text with structured questions is still kept; freeform question without options has no options array
    const freeform = one<ChatTextItem>({
      type: 'agentMessage',
      id: 'msg_async_2',
      delivery: 'async',
      text: '',
      questions: [{ title: 'Назови ветку', options: null }],
    });
    expect(freeform).toEqual({
      kind: 'text',
      id: 'msg_async_2',
      at: '2026-11-18T00:00:00.000Z',
      text: '',
      questions: [{ index: 0, title: 'Назови ветку' }],
    });

    // Ordinary markdown list without delivery=async is NEVER turned into buttons
    const plain = one<ChatTextItem>({
      type: 'agentMessage',
      id: 'msg_plain_1',
      delivery: null,
      text: 'Собрать сборку сейчас?\n- Да, собери\n- Позже',
      questions: [{ title: 'Собрать сборку сейчас?', options: ['Да, собери', 'Позже'] }],
    });
    expect(plain.questions).toBeUndefined();
    expect(plain.text).toBe('Собрать сборку сейчас?\n- Да, собери\n- Позже');
  });

  it('T-353: userMessage with <send_user_message_question_reply> renders clean answer and keeps arbitrary text', () => {
    const reply = { itemId: 'msg_async_1', index: 0, question: 'Собрать сборку сейчас?', answer: 'Да, собери' };
    const u = one<ChatUserItem>({
      type: 'userMessage',
      id: 'u_reply_1',
      content: [{ type: 'text', text: formatCodexQuestionReply([reply]) }],
    });
    expect(u).toEqual({
      kind: 'user',
      id: 'u_reply_1',
      at: '2026-11-18T00:00:00.000Z',
      text: 'Да, собери',
      questionReplies: [reply],
    });

    // Slash-like quick answer is not treated as a slash command
    const slashOpt = { itemId: 'msg_async_1', index: 0, question: 'Команда?', answer: '/check' };
    const uSlash = one<ChatUserItem>({
      type: 'userMessage',
      id: 'u_reply_2',
      content: [{ type: 'text', text: formatCodexQuestionReply([slashOpt]) }],
    });
    expect(uSlash.command).toBeUndefined();
    expect(uSlash.text).toBe('/check');

    // Arbitrary text with invalid tag stays untouched
    const raw = 'Комментарий <send_user_message_question_reply>не json</send_user_message_question_reply>';
    const uRaw = one<ChatUserItem>({
      type: 'userMessage',
      id: 'u_raw_1',
      content: [{ type: 'text', text: raw }],
    });
    expect(uRaw.text).toBe(raw);
    expect(uRaw.questionReplies).toBeUndefined();
  });
});

describe('agents', () => {
  const SUB = 'dddddddd-0000-4000-8000-000000500011';

  it('spawnAgent → the agent’s row: its thread once Codex names it, its task, in the background, the state of the agent', () => {
    const s0 = one<ChatAgentItem>(started('exec-dddddddd-0000-4000-8000-000000500010'), ctx({ done: false }));
    expect(s0).toMatchObject({ kind: 'agent', description: 'Run the shell command `echo from-sub` and report its output.', type: '', background: true, status: 'running' });
    expect(s0.agent).toBeUndefined();
    const spawn = completed('exec-dddddddd-0000-4000-8000-000000500010');
    // pendingInit — it works
    expect(one<ChatAgentItem>(spawn)).toMatchObject({ agent: SUB, status: 'running' });
    // the row follows the agent the chat knows
    expect(one<ChatAgentItem>(spawn, ctx({ agent: () => ({ state: 'done', type: '', name: 'x' }) })).status).toBe('ok');
    expect(one<ChatAgentItem>(spawn, ctx({ agent: () => ({ state: 'failed', type: '', name: 'x' }) })).status).toBe('error');
  });

  it('wait → a row of whom it waits for, the agent’s answer as its result', () => {
    const t = one<ChatToolItem>(completed('exec-dddddddd-0000-4000-8000-000000500012'), ctx({ agent: () => ({ state: 'done', type: '', name: 'Run the shell command…' }) }));
    expect(t).toMatchObject({ kind: 'tool', name: 'Agent', title: 'ждёт: Run the shell command…', status: 'ok', result: 'Вывод команды:\n\n```text\nfrom-sub\n```', ms: 6962 });
    expect(lastLine(t)).toBe('Агент · ждёт: Run the shell command…');
  });

  it('agents v2 (live 23.11): the started subAgentActivity → the agent’s row by its task name; a new task → a message to it; its ends → none', () => {
    const act = (kind: string) => ({ type: 'subAgentActivity', model: 'gpt-6-luna', reasoningEffort: 'low', id: 'call_dddddddddddddddddddddddddd500060', kind, agentThreadId: 'dddddddd-0000-4000-8000-000000500092', agentPath: '/root/dir_check', startedAtMs: 1795451930183, completedAtMs: 1795451930183 });
    expect(mapItem(act('started'), ctx())).toEqual([{ kind: 'agent', id: 'call_dddddddddddddddddddddddddd500060', at: new Date(1795451930183).toISOString(), description: 'dir_check', type: '', background: true, status: 'running', agent: 'dddddddd-0000-4000-8000-000000500092' }]);
    expect(one<ChatAgentItem>(act('started'), ctx({ agent: () => ({ state: 'done', type: '', name: 'dir_check' }) })).status).toBe('ok');
    for (const kind of ['completed', 'interrupted']) expect(mapItem(act(kind), ctx())).toEqual([]);
    // followup_task (live 23.11: `interacted`, no collabAgentToolCall)
    expect(mapItem(act('interacted'), ctx())).toEqual([{ kind: 'tool', id: 'call_dddddddddddddddddddddddddd500060', at: new Date(1795451930183).toISOString(), name: 'SendMessage', title: 'dir_check', status: 'ok' }]);
    expect(['/root/dir_check', '/root/outer/inner', 'alpha', '/root', '', '/'].map(agentTaskName)).toEqual(['dir_check', 'inner', 'alpha', '', '', '']);
  });

  it('Codex’s words on agents', () => {
    expect(['pendingInit', 'running', 'completed', 'errored', 'interrupted', 'shutdown', 'notFound'].map(collabState)).toEqual(['running', 'running', 'done', 'failed', 'stopped', 'stopped', undefined]);
  });
});

describe('turns and tokens', () => {
  it('an interrupted turn of the recording → the note «Остановлено» after it; a completed one → none', () => {
    const turn = rich.find((l) => l.NOTE === 'turn/completed' && l.params.turn.status === 'interrupted')!.params.turn;
    expect(turnNote(turn, 'x')).toEqual({ kind: 'note', id: `interrupted:${turn.id}`, at: new Date(turn.completedAt * 1000).toISOString(), note: 'interrupted', text: INTERRUPTED_TEXT });
    const ok = rich.find((l) => l.NOTE === 'turn/completed' && l.params.turn.status === 'completed')!.params.turn;
    expect(turnNote(ok, 'x')).toBeNull();
    // no failed turn was recorded: the interrupted one, failed, with Codex's words
    expect(turnNote({ ...turn, status: 'failed', error: { message: 'You have hit your usage limit.\nTry again later.' } }, 'x')).toMatchObject({ id: `error:${turn.id}`, note: 'error', text: 'Ошибка Codex: You have hit your usage limit. Try again later.' });
  });

  it('Codex’s counts: the cached part of the input apart, the output with its reasoning', () => {
    const first = rich.find((l) => l.NOTE === 'thread/tokenUsage/updated')!.params.tokenUsage.total;
    expect(tokenCount(first)).toEqual({ input: 16600 - 10368, cache_read: 10368, cache_write: 0, output: 190 });
  });
});
