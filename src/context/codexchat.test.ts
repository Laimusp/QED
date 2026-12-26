import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { codexRollout } from '../shared/journal.js';
import { ensureLayout, sessionPath } from '../shared/store.js';
import type { ClaudeRunOptions } from './claude.js';
import { type NotesWriter, chatText, noteChat, readNotesState } from './chatnotes.js';
import { codexResult, codexThreadName, condenseCodexRollout, condenseCodexRolloutFile, isCodexRollout, isCodexRolloutFile } from './codexchat.js';
import { FIXTURES, tmpDir } from './helpers-testkit.js';

/** The owner's probe chat of T-229 on codex-cli 0.170.0 (18.11.2026), its instructions and context cut down. */
const RICH = path.join(FIXTURES, 'codex', 'rollout-rich.jsonl');
const THREAD = 'dddddddd-0000-4000-8000-000000500001';
const ID = '5c0dec5a-1111-4222-8333-444455556666';
const noName = { name: () => '' };

/** Records as an older Codex wrote them (codex-cli 0.4x–0.15x): the person as `user_message`, shell as a function call. */
const rec = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-06-11T12:31:47.197Z', type, payload });
const meta = (id = THREAD) => rec('session_meta', { id, cwd: 'C:\\work\\shop', cli_version: '0.140.0', base_instructions: { text: 'You are Codex…' } });
const person = (message: string) => rec('event_msg', { type: 'user_message', message, images: [] });
const said = (text: string) => rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: unknown) => rec('response_item', { type: 'function_call', name, arguments: JSON.stringify(args), call_id: 'c1' });
const cell = (input: string) => rec('response_item', { type: 'custom_tool_call', name: 'exec', input, call_id: 'c2' });
const output = (out: unknown, type = 'function_call_output') => rec('response_item', { type, call_id: 'c1', output: out });

describe('a Codex rollout, condensed', () => {
  it('a recorded conversation: the person, Codex, tools with where they worked, results; no instructions, context, reasoning', () => {
    const text = fs.readFileSync(RICH, 'utf8');
    expect(isCodexRollout(text)).toBe(true);
    const c = condenseCodexRollout(text, 0, { name: (t) => (t === THREAD ? 'Пробный чат Codex' : '') });
    expect(c.agent).toBe('codex');
    expect(c.title).toBe('Пробный чат Codex');
    const ws = 'C:\\Users\\dev\\AppData\\Local\\Temp\\claude\\0000000000000001\\dddddddd-0000-4000-8000-000000000968\\scratchpad\\probe\\ws1';
    expect(c.lines.slice(0, 11).map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: Create a file probe.txt containing the line hello. Then edit it with apply_patch so the line says world. Then show it with a shell command. Reply DONE.',
      'claude: Создаю файл, затем изменю его через `apply_patch` и проверю содержимое командой оболочки.',
      `tool: shell в ${ws}: Set-Content -LiteralPath probe.txt -Value 'hello' -Encoding utf8`,
      `tool: apply_patch (правка): ${ws}\\probe.txt`,
      expect.stringMatching(/^result: ошибка: apply_patch verification failed: Failed to find expected lines/),
      expect.stringMatching(/^claude: Проверка показала техническую помеху/),
      expect.stringMatching(/^tool: shell в .*ws1: \[System\.IO\.File\]::WriteAllText/),
      `tool: apply_patch (правка): ${ws}\\probe.txt`,
      'result: {}',
      `tool: shell в ${ws}: Get-Content -Raw -LiteralPath probe.txt`,
      'result: world',
    ]);
    const all = c.lines.map((l) => `${l.kind}: ${l.text}`);
    expect(all).toContain('tool: multi_agent_v1__spawn_agent: {message:"Run the shell command `echo from-sub` and report its output."}');
    expect(all).toContain('claude: SUBDONE from-sub');
    // a message sent into a running turn is the person's too
    expect(all).toContain('human: Also add the word STEERED to your final reply.');
    expect(all).toContain('claude: PINGED STEERED');
    expect(c.lines.filter((l) => l.kind === 'human')).toHaveLength(6);
    expect(all.some((l) => /сокращено для теста|permissions instructions|environment_context/.test(l))).toBe(false);
    expect(chatText(c)).toMatch(/^Человек: Create a file[\s\S]*\nCodex: DONE\n/);
  });

  it('from the offset of the previous run: what came after it is new; the title falls back to the first words', () => {
    const text = fs.readFileSync(RICH, 'utf8');
    const second = condenseCodexRollout(text, 0, noName).lines.filter((l) => l.kind === 'human')[1].at;
    const c = condenseCodexRollout(text, second, noName);
    expect(c.title).toMatch(/^Create a file probe\.txt/);
    expect(c.newHuman).toBe(5);
    expect(chatText(c).indexOf('новое с прошлого раза')).toBeLessThan(chatText(c).indexOf('Spawn exactly one subagent'));
    expect(chatText(c).indexOf('новое с прошлого раза')).toBeGreaterThan(chatText(c).indexOf('Reply DONE'));
  });

  it('an older Codex: user_message, function calls with their output, a rollback of the last turn; a Claude journal is no rollout', () => {
    const text = [
      meta(),
      rec('turn_context', { cwd: 'C:\\work\\shop' }),
      rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>…</environment_context>' }] }),
      person('почему падает сборка?'),
      rec('response_item', { type: 'reasoning', summary: [], encrypted_content: 'gAAAAAsecret' }),
      call('shell_command', { command: 'npm run build', workdir: 'C:\\work\\shop', timeout_ms: 10000 }),
      output('Exit code: 1\nWall time: 3.2 seconds\nOutput:\nerror TS2304: Cannot find name x'),
      call('spawn_agent', { task_name: 'architecture', message: `gAAAAAB${'x'.repeat(60)}` }),
      rec('response_item', { type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['tsc TS2304'] } }),
      rec('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch' }),
      said('Сборка падает: в src/a.ts нет объявления x.'),
      person('а ещё вот это'),
      said('сейчас'),
      rec('event_msg', { type: 'turn_aborted', reason: 'interrupted' }),
      rec('event_msg', { type: 'thread_rolled_back', num_turns: 1 }),
      '{"type":"event_msg","payload":{"type":"user_mess',
    ].join('\n');
    expect(isCodexRollout(text)).toBe(true);
    const c = condenseCodexRollout(text, 0, noName);
    expect(c.lines.map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: почему падает сборка?',
      'tool: shell в C:\\work\\shop: npm run build',
      'result: ошибка: error TS2304: Cannot find name x',
      'tool: spawn_agent: architecture',
      'tool: web: tsc TS2304',
      'tool: apply_patch (правка): src/a.ts',
      'claude: Сборка падает: в src/a.ts нет объявления x.',
    ]);
    expect(c.title).toBe('почему падает сборка?');
    expect(isCodexRollout('{"type":"permission-mode","permissionMode":"default"}\n{"type":"user","message":{"role":"user","content":"привет"}}')).toBe(false);
    expect(isCodexRollout('')).toBe(false);
    // a rollback of more turns than there are drops the whole conversation (and clears firstHuman title)
    const empty = condenseCodexRollout([meta(), person('а'), said('б'), rec('event_msg', { type: 'thread_rolled_back', num_turns: 3 })].join('\n'), 0, noName);
    expect(empty.lines).toEqual([]);
    expect(empty.title).toBe('');
  });

  it('T-326: follows chained history_base branch rollouts (respecting end_byte_offset and end_ordinal_exclusive)', () => {
    const parentId = 'dddddddd-0000-4000-8000-000000500076';
    const b1Id = 'dddddddd-0000-4000-8000-000000500077';
    const ord = (n: number, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-12-18T12:00:00Z', ordinal: n, type, payload });
    const rootLines = [
      ord(0, 'session_meta', { id: parentId, history_mode: 'paginated' }),
      ord(1, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Слово ALPHA' }] } }),
      ord(2, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK ALPHA' }] }),
      ord(3, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'Слово OMEGA' }] } }),
      ord(4, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK OMEGA' }] }),
    ];
    const rootText = rootLines.join('\n') + '\n';
    const cutByte1 = Buffer.byteLength(rootLines.slice(0, 3).join('\n') + '\n', 'utf8');

    // Branch 1 cuts root after ordinal 2 (drops OMEGA), adds turn with BETA and GAMMA
    const b1Lines = [
      ord(3, 'session_meta', { id: parentId, history_mode: 'paginated', history_base: { thread_id: parentId, end_ordinal_exclusive: 3, end_byte_offset: cutByte1 } }),
      ord(4, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u3', content: [{ type: 'text', text: 'Слово BETA' }] } }),
      ord(5, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK BETA' }] }),
      ord(6, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u4', content: [{ type: 'text', text: 'Слово GAMMA' }] } }),
    ];
    const b1Text = b1Lines.join('\n') + '\n';
    const cutByte2 = Buffer.byteLength(b1Lines.slice(0, 3).join('\n') + '\n', 'utf8');

    // Branch 2 cuts Branch 1 after ordinal 5 (drops GAMMA), adds DELTA
    const b2Text =
      [
        ord(6, 'session_meta', { id: parentId, history_mode: 'paginated', history_base: { thread_id: b1Id, end_ordinal_exclusive: 6, end_byte_offset: cutByte2 } }),
        ord(7, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u5', content: [{ type: 'text', text: 'Слово DELTA' }] } }),
        ord(8, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK DELTA' }] }),
      ].join('\n') + '\n';

    const readParent = (tid: string, endByte?: number) => {
      const full = tid === parentId ? rootText : tid === b1Id ? b1Text : null;
      if (!full) return null;
      return endByte !== undefined ? Buffer.from(full, 'utf8').subarray(0, endByte).toString('utf8') : full;
    };

    const full = condenseCodexRollout(b2Text, 0, { ...noName, readParent });
    expect(full.title).toBe('Слово ALPHA');
    expect(full.lines.map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: Слово ALPHA',
      'claude: OK ALPHA',
      'human: Слово BETA',
      'claude: OK BETA',
      'human: Слово DELTA',
      'claude: OK DELTA',
    ]);
    expect(full.newHuman).toBe(3);

    // Incremental read from offset > 0 inside branch 2 counts only new branch 2 lines
    const deltaAt = full.lines.find((l) => l.text === 'Слово DELTA')!.at;
    expect(deltaAt).toBeGreaterThan(0);
    const inc = condenseCodexRollout(b2Text, deltaAt, { ...noName, readParent });
    expect(inc.newHuman).toBe(1);
    expect(inc.newClaudeChars).toBe('OK DELTA'.length);
  });

  it('T-326 V8 & SQLite active branch: streams on-disk history_base chains in small Buffer chunks (UTF-8/CRLF safe), reads active branch via codexRollout, and throws on missing parent', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const home = tmpDir('qed-codex-stream-');
    const env = { CODEX_HOME: home };
    const day = path.join(home, 'sessions', '2026', '12', '18');
    fs.mkdirSync(day, { recursive: true });
    const tid = 'dddddddd-0000-4000-8000-000000500076';
    const b1Id = 'dddddddd-0000-4000-8000-000000500077';
    const b2Id = 'dddddddd-0000-4000-8000-000000500078';
    const ord = (n: number, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-12-18T12:00:00Z', ordinal: n, type, payload });

    // Root uses CRLF + multibyte Cyrillic/emoji text split across tiny 72-byte chunks
    const rootRows = [
      ord(0, 'session_meta', { id: tid, history_mode: 'paginated' }),
      ord(1, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Кириллица и проверка границы чанка ALPHA 🚀' }] } }),
      ord(2, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ ALPHA' }] }),
      ord(3, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'text', text: 'УДАЛЁННЫЙ_КОРЕНЬ' }] } }),
    ];
    const rootFile = path.join(day, `rollout-2026-12-18T10-00-00-${tid}.jsonl`);
    fs.writeFileSync(rootFile, rootRows.join('\r\n') + '\r\n', 'utf8');
    const cut1 = Buffer.byteLength(rootRows.slice(0, 3).join('\r\n') + '\r\n', 'utf8');

    const b1Rows = [
      ord(3, 'session_meta', { id: tid, history_mode: 'paginated', history_base: { thread_id: tid, end_ordinal_exclusive: 3, end_byte_offset: cut1 } }),
      ord(4, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u3', content: [{ type: 'text', text: 'Ветка BETA' }] } }),
      ord(5, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ BETA' }] }),
      ord(6, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u4', content: [{ type: 'text', text: 'УДАЛЁННАЯ_ВЕТКА_1' }] } }),
    ];
    const b1File = path.join(day, `rollout-2026-12-18T10-05-00-${tid}_${b1Id}.jsonl`);
    fs.writeFileSync(b1File, b1Rows.join('\n') + '\n', 'utf8');
    const cut2 = Buffer.byteLength(b1Rows.slice(0, 3).join('\n') + '\n', 'utf8');

    const b2Rows = [
      ord(6, 'session_meta', { id: tid, history_mode: 'paginated', history_base: { thread_id: b1Id, end_ordinal_exclusive: 6, end_byte_offset: cut2 } }),
      ord(7, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u5', content: [{ type: 'text', text: 'Ветка GAMMA' }] } }),
      ord(8, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Ответ GAMMA' }] }),
    ];
    const b2File = path.join(day, `rollout-2026-12-18T10-10-00-${tid}_${b2Id}.jsonl`);
    fs.writeFileSync(b2File, b2Rows.join('\n') + '\n', 'utf8');

    const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL);');
    db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(tid, b2File);
    db.close();

    // codexRollout resolves active branch2 (NOT root!), and chunked streaming reads parent chain without looping
    const active = codexRollout(tid, env)!;
    expect(active).toBe(b2File);
    const condensed = condenseCodexRollout(fs.readFileSync(active, 'utf8'), 0, { ...noName, env, chunkBytes: 72 });
    expect(condensed.lines.map((l) => l.text)).toEqual([
      'Кириллица и проверка границы чанка ALPHA 🚀',
      'Ответ ALPHA',
      'Ветка BETA',
      'Ответ BETA',
      'Ветка GAMMA',
      'Ответ GAMMA',
    ]);
    expect(condensed.lines.some((l) => l.text.includes('УДАЛЁНН'))).toBe(false);

    // Missing parent file throws instead of silently returning empty history
    const broken = ord(9, 'session_meta', { id: tid, history_mode: 'paginated', history_base: { thread_id: 'dddddddd-0000-4000-8000-000000500079', end_ordinal_exclusive: 2 } }) + '\n';
    expect(() => condenseCodexRollout(broken, 0, { ...noName, env })).toThrow(/родительский файл разговора Codex не найден/);

    // Ж2: streaming `condenseCodexRolloutFile` reads BOTH active file and parent chain in tiny Buffer chunks
    // without allocating one giant string, and respects `limitBytes` + incremental `from`!
    expect(isCodexRolloutFile(active)).toBe(true);
    const prevSize = fs.statSync(active).size;
    const streamed = condenseCodexRolloutFile(active, 0, { ...noName, env, chunkBytes: 48 });
    expect(streamed.lines).toEqual(condensed.lines);
    expect(streamed.newHuman).toBe(3);

    // Append another turn and verify `limitBytes` stops cleanly at `prevSize`, while `from = prevSize` sees only the new line!
    const extraLine = ord(9, 'event_msg', { type: 'user_message', message: 'Добавлено после среза' }) + '\n';
    fs.appendFileSync(active, extraLine, 'utf8');
    const capped = condenseCodexRolloutFile(active, 0, { ...noName, env, chunkBytes: 48, limitBytes: prevSize });
    expect(capped.lines).toEqual(streamed.lines);
    const inc = condenseCodexRolloutFile(active, prevSize, { ...noName, env, chunkBytes: 48 });
    expect(inc.newHuman).toBe(1);
    expect(inc.lines.filter((l) => l.at >= prevSize).map((l) => l.text)).toEqual(['Добавлено после среза']);
  });

  it('Ж3: thread_rolled_back(1) truncates by task_started turn boundary so a turn containing a steer message drops as ONE turn', () => {
    const raw = [
      meta(),
      rec('event_msg', { type: 'task_started', turn_id: 't1' }),
      person('Первый ход'),
      said('Ответ первого хода'),
      rec('event_msg', { type: 'task_complete', turn_id: 't1' }),
      rec('event_msg', { type: 'task_started', turn_id: 't2' }),
      person('Второй ход'),
      said('Промежуточный ответ'),
      person('Уточнение steer внутри второго хода'),
      said('Ответ после steer'),
      rec('event_msg', { type: 'task_complete', turn_id: 't2' }),
      rec('event_msg', { type: 'thread_rolled_back', num_turns: 1 }),
    ].join('\n');
    const c = condenseCodexRollout(raw, 0, noName);
    // Dropping 1 turn removes ALL of t2 (BOTH 'Второй ход' AND 'Уточнение steer'!), keeping t1 intact!
    expect(c.lines.map((l) => `${l.kind}: ${l.text}`)).toEqual(['human: Первый ход', 'claude: Ответ первого хода']);
  });

  it('a JavaScript cell of a newer Codex: the commands, files and queries it calls, a command in a variable too', () => {
    const tools = (input: string) => condenseCodexRollout([meta(), person('x'), cell(input)].join('\n'), 0, noName).lines.filter((l) => l.kind === 'tool').map((l) => l.text);
    expect(tools('const cmd = "git status --short";\nconst r = await tools.shell_command({command: cmd, workdir: "C:\\\\repo"}); text(r)')).toEqual(['shell в C:\\repo: git status --short']);
    expect(tools('const cmd = `rg -n "x" src`; text(await tools.exec_command({cmd, workdir:"C:\\\\repo", yield_time_ms: 10000})))')).toEqual(['shell в C:\\repo: rg -n "x" src']);
    expect(tools("const rs = await Promise.all([tools.shell_command({\"command\":\"Get-Content 'a.txt'\",\"workdir\":\"C:\\\\a\"}), tools.shell_command({command:'ls', workdir:'C:\\\\b'})]);")).toEqual([
      "shell в C:\\a: Get-Content 'a.txt'",
      'shell в C:\\b: ls',
    ]);
    expect(tools('const patch = "*** Begin Patch\\n*** Update File: C:\\\\proj\\\\app.py\\n@@\\n-a\\n+b\\n*** Add File: notes.md\\n+x\\n*** End Patch";\nconst r = await tools.apply_patch(patch);')).toEqual([
      'apply_patch (правка): C:\\proj\\app.py, notes.md',
    ]);
    expect(tools('text(await tools.web__run({search_query:[{q:"curl_cffi cookies"}], open:[{ref_id:"turn0search0"},{ref_id:"https://docs.example/x"}]}))')).toEqual(['web: curl_cffi cookies; https://docs.example/x']);
    expect(tools('text(await tools.web__run({open:[{ref_id:"turn1view0"}]}))')).toEqual(['web: страница из поиска']);
    expect(tools('const xs = ALL_TOOLS.filter(x => /search/.test(x.name)); text(xs);')).toEqual(['exec: const xs = ALL_TOOLS.filter(x => /search/.test(x.name)); text(xs);']);
  });

  it('what a tool returned: Codex headers off, a failed script or command marked', () => {
    expect(codexResult('Script completed\nWall time 0.4 seconds\nOutput:\n\nqed-probe\r\n')).toEqual({ text: 'qed-probe', error: false });
    expect(codexResult('Script failed\nWall time 0.1 seconds\nOutput:\n\nScript error:\nExit code: 1\nWall time: 0.1 seconds\nOutput:\nboom')).toEqual({ text: 'boom', error: true });
    expect(codexResult('Script completed\nWall time 0.0 seconds\nOutput:\n\n{"status":"fulfilled","value":{"exit_code":2,"output":"not found"}}')).toEqual({ text: 'not found', error: true });
    expect(codexResult('Script running with cell ID 8\nWall time 30.0 seconds\nOutput:\n')).toEqual({ text: '', error: false });
    expect(codexResult('{"message":"Wait timed out.","timed_out":true}')).toEqual({ text: '{"message":"Wait timed out.","timed_out":true}', error: false });
  });
});

describe('the file of a Codex thread', () => {
  it('its day folder by the UUIDv7 start, any other day, archived, forked; a bad or unknown id — none', () => {
    const home = tmpDir('qed-codex-home-');
    const env = { CODEX_HOME: home };
    const t = new Date(parseInt(THREAD.replace(/-/g, '').slice(0, 12), 16));
    const day = path.join(home, 'sessions', String(t.getFullYear()), String(t.getMonth() + 1).padStart(2, '0'), String(t.getDate()).padStart(2, '0'));
    fs.mkdirSync(day, { recursive: true });
    const own = path.join(day, `rollout-2026-11-18T09-04-44-${THREAD}.jsonl`);
    fs.writeFileSync(own, meta());
    expect(codexRollout(THREAD, env)).toBe(own);
    expect(codexRollout(THREAD.toUpperCase(), env)).toBe(own);

    const other = '01a1ed99-0000-7000-8000-000000000001';
    const elsewhere = path.join(home, 'sessions', '2025', '01', '02');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.writeFileSync(path.join(elsewhere, `rollout-2025-01-02T10-00-00-${other}.jsonl`), meta(other));
    expect(codexRollout(other, env)).toBe(path.join(elsewhere, `rollout-2025-01-02T10-00-00-${other}.jsonl`));

    const archived = '01a1ed99-0000-7000-8000-000000000002';
    fs.mkdirSync(path.join(home, 'archived_sessions'), { recursive: true });
    fs.writeFileSync(path.join(home, 'archived_sessions', `rollout-2026-11-18T10-00-00-${archived}.jsonl`), meta(archived));
    expect(codexRollout(archived, env)).toBe(path.join(home, 'archived_sessions', `rollout-2026-11-18T10-00-00-${archived}.jsonl`));

    const fork = '01a1ed99-0000-7000-8000-000000000003';
    fs.writeFileSync(path.join(day, `rollout-2026-11-18T10-00-00-${THREAD}_${fork}.jsonl`), meta(fork));
    expect(codexRollout(fork, env)).toBe(path.join(day, `rollout-2026-11-18T10-00-00-${THREAD}_${fork}.jsonl`));
    expect(codexRollout(THREAD, env)).toBe(own);

    expect(codexRollout('01a1ed99-0000-7000-8000-00000000ffff', env)).toBeNull();
    expect(codexRollout('../../etc/passwd', env)).toBeNull();
    expect(codexRollout('', env)).toBeNull();
  });

  it('the name Codex gave it: the last line of its id in session_index.jsonl', () => {
    const home = tmpDir('qed-codex-home-');
    fs.writeFileSync(
      path.join(home, 'session_index.jsonl'),
      [JSON.stringify({ id: THREAD, thread_name: 'Первое имя' }), '{"broken', JSON.stringify({ id: 'other', thread_name: 'чужое' }), JSON.stringify({ id: THREAD, thread_name: 'Новое имя' })].join('\n'),
    );
    expect(codexThreadName(THREAD, { CODEX_HOME: home })).toBe('Новое имя');
    expect(codexThreadName('nope', { CODEX_HOME: home })).toBe('');
    expect(codexThreadName(THREAD, { CODEX_HOME: path.join(home, 'none') })).toBe('');
  });
});

/** A fake `claude -p`: the answers in turn, the prompts seen. */
function fakeClaude(answers: unknown[]) {
  const seen: ClaudeRunOptions[] = [];
  const runner = (o: ClaudeRunOptions) => {
    seen.push(o);
    const v = answers[Math.min(seen.length - 1, answers.length - 1)];
    return { code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: '', structured_output: v }) + '\n', stderr: '', timedOut: false };
  };
  return { runner, seen };
}

function memWriter() {
  const lines = new Map<string, string[]>();
  const writer: NotesWriter = {
    init: () => '',
    log(root, entries) {
      const have = lines.get(root) ?? [];
      const written = entries.map((x) => x.text).filter((t) => !have.includes(t));
      lines.set(root, [...have, ...written]);
      return { ok: true, written, repeats: entries.map((x) => x.text).filter((t) => !written.includes(t)) };
    },
  };
  return { writer, lines };
}

const BOARD = { link_model: null, link_effort: null };
const note = (text: string) => ({ project: '', basis: 'fact', text, files: [] });

describe('noteChat — a closed chat on Codex into memory', () => {
  function setup() {
    const home = tmpDir('qed-codex-chat-');
    const root = path.join(home, 'probe');
    fs.mkdirSync(root, { recursive: true });
    ensureLayout(root);
    fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), 'ai: {}\n');
    const codex = path.join(home, 'codex');
    const env = { CODEX_HOME: codex };
    const day = path.join(codex, 'sessions', '2026', '11', '18');
    fs.mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-11-18T09-04-44-${THREAD}.jsonl`);
    fs.copyFileSync(RICH, rollout);
    fs.writeFileSync(path.join(codex, 'session_index.jsonl'), JSON.stringify({ id: THREAD, thread_name: 'Пробный чат Codex' }) + '\n');
    const session = { session_id: ID, task: null, state: 'ended', started: '', updated: '', cwd: root, agent: 'codex', codex_thread: THREAD };
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify(session));
    const targetEnv = { home: path.join(home, 'nohome'), tmp: path.join(home, 'tmp'), system: [] };
    return { home, root, env, day, rollout, session, targetEnv };
  }

  it('the thread of the session read without --journal; lines in memory; continued — the new part only, no line twice', () => {
    const { root, env, rollout, targetEnv } = setup();
    const { runner, seen } = fakeClaude([
      { notes: [note('apply_patch Codex не находит строку после Set-Content: PowerShell пишет BOM (вывод apply_patch)')] },
      { notes: [note('apply_patch Codex не находит строку после Set-Content: PowerShell пишет BOM (вывод apply_patch)'), note('ping через Codex ждёт ячейку wait — вмешательство доходит в тот же ход')] },
    ]);
    const { writer, lines } = memWriter();
    const r = noteChat(root, ID, { runner, writer, targetEnv, board: BOARD, env });
    expect(r.journal).toBe(path.resolve(rollout));
    expect(r.outcome).toBe('saved');
    expect(seen).toHaveLength(1);
    expect(seen[0].prompt).toContain('из разговора человека с Codex важное');
    expect(seen[0].prompt).toContain('## Разговор «Пробный чат Codex»');
    expect(seen[0].prompt).toContain('Codex: SUBDONE from-sub');
    expect(seen[0].prompt).not.toContain('Claude: ');
    expect(lines.get(root)).toEqual(['из чата «Пробный чат Codex»: факт: apply_patch Codex не находит строку после Set-Content: PowerShell пишет BOM (вывод apply_patch)']);
    const size = fs.statSync(rollout).size;
    expect(readNotesState(root, ID)).toMatchObject({ upto: size, journal: path.resolve(rollout), title: 'Пробный чат Codex', tries: 0, pending: [] });

    // nothing new in the thread → no run of Claude
    expect(noteChat(root, ID, { runner, writer, targetEnv, board: BOARD, env }).outcome).toBe('unchanged');
    expect(seen).toHaveLength(1);

    // the chat went on (the thread was taken up again): the new part only; the line given before is not written again
    fs.appendFileSync(rollout, [person('а зачем ping ждал?'), said('Команда шла дольше ячейки: Codex ждал её через wait.'), call('shell_command', { command: 'ping -n 2 127.0.0.1', workdir: root })].join('\n') + '\n');
    const again = noteChat(root, ID, { runner, writer, targetEnv, board: BOARD, env });
    expect(seen).toHaveLength(2);
    const p = seen[1].prompt;
    expect(p.indexOf('----- ниже — новое')).toBeGreaterThan(p.indexOf('Codex: PINGED STEERED'));
    expect(p.indexOf('----- ниже — новое')).toBeLessThan(p.indexOf('а зачем ping ждал?'));
    expect(p).toContain('- из чата «Пробный чат Codex»: факт: apply_patch Codex');
    expect(again.saved.flatMap((s) => s.lines)).toEqual(['из чата «Пробный чат Codex»: факт: ping через Codex ждёт ячейку wait — вмешательство доходит в тот же ход']);
    expect(lines.get(root)).toHaveLength(2);
    expect(readNotesState(root, ID)?.upto).toBe(fs.statSync(rollout).size);
  });

  it('a new conversation in the chat (another thread): its file is read from the start, whatever the bytes of the old one', () => {
    const { root, env, day, session, targetEnv } = setup();
    const { runner, seen } = fakeClaude([{ notes: [note('первый вывод')] }, { notes: [note('вывод нового разговора')] }]);
    const { writer, lines } = memWriter();
    noteChat(root, ID, { runner, writer, targetEnv, board: BOARD, env });
    const next = '01a1ed99-0000-7000-8000-00000000abcd';
    const file = path.join(day, `rollout-2026-11-18T10-00-00-${next}.jsonl`);
    fs.writeFileSync(file, [meta(next), person('новый разговор: почему тест падает?'), said('Падает проверка порта.'), call('shell_command', { command: 'npm test', workdir: root })].join('\n') + '\n');
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ ...session, codex_thread: next }));
    expect(fs.statSync(file).size).toBeLessThan(readNotesState(root, ID)!.upto);
    const r = noteChat(root, ID, { runner, writer, targetEnv, board: BOARD, env });
    expect(seen).toHaveLength(2);
    expect(seen[1].prompt).toContain('Человек: новый разговор: почему тест падает?');
    expect(seen[1].prompt).not.toContain('----- ниже — новое');
    expect(r.saved.flatMap((s) => s.lines)).toEqual(['из чата «новый разговор: почему тест падает?»: факт: вывод нового разговора']);
    expect(lines.get(root)).toHaveLength(2);
    expect(readNotesState(root, ID)).toMatchObject({ journal: path.resolve(file), upto: fs.statSync(file).size });
  });

  it('a chat on Codex whose thread file is gone, or with no thread: an error of the environment, no state', () => {
    const { root, env, rollout, session, targetEnv } = setup();
    fs.rmSync(rollout);
    expect(() => noteChat(root, ID, { targetEnv, board: BOARD, env })).toThrow(/разговора Codex нет: файла потока dddddddd/);
    fs.writeFileSync(sessionPath(root, ID), JSON.stringify({ ...session, codex_thread: undefined }));
    expect(() => noteChat(root, ID, { targetEnv, board: BOARD, env })).toThrow(/не записан её поток/);
    expect(readNotesState(root, ID)).toBeNull();
  });
});
