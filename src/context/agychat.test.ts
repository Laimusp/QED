import { describe, expect, it } from 'vitest';
import { agyHumanText, agyResult, agyToolLine, condenseAgyTranscript, isAgyTranscript } from './agychat.js';
import { condenseJournal } from './chatnotes.js';
import { isCodexRollout } from './codexchat.js';

/** A step of agy's transcript as agy 1.5.14 writes it (a line of `transcript.jsonl`). */
const step = (i: number, source: string, type: string, rest: Record<string, unknown> = {}) => JSON.stringify({ step_index: i, source, type, status: 'DONE', created_at: '2026-11-22T16:00:00Z', ...rest });
const request = (words: string, extra = '') =>
  `<USER_REQUEST>\n${words}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-22T19:00:00+03:00.\n</ADDITIONAL_METADATA>${extra}`;
const arg = (v: unknown) => JSON.stringify(v);

const TRANSCRIPT = [
  step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Почему падает сборка в C:\\proj\\app?', '\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection`.\n</USER_SETTINGS_CHANGE>') }),
  step(1, 'SYSTEM', 'CONVERSATION_HISTORY', { content: '# Conversation History\nдругие разговоры' }),
  step(2, 'MODEL', 'PLANNER_RESPONSE', { thinking: 'думаю про сборку', tool_calls: [{ name: 'run_command', args: { CommandLine: arg('npm run build'), Cwd: arg('C:\\proj\\app'), WaitMsBeforeAsync: arg('5000'), toolSummary: arg('Run build') } }] }),
  step(3, 'MODEL', 'RUN_COMMAND', { content: 'Created At: 2026-11-22T19:00:01+03:00\nCompleted At: 2026-11-22T19:00:09+03:00\nCommand exited with code 1.\nerror TS2307: Cannot find module' }),
  step(4, 'SYSTEM', 'EPHEMERAL_MESSAGE', { content: '<EPHEMERAL_MESSAGE>reminders</EPHEMERAL_MESSAGE>' }),
  step(5, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'view_file', args: { AbsolutePath: arg('C:\\proj\\app\\tsconfig.json'), toolAction: arg('View') } }, { name: 'call_mcp_tool', args: { ServerName: arg('demo_browser'), ToolName: arg('navigate'), Arguments: arg({ url: 'https://example.com' }) } }] }),
  step(6, 'MODEL', 'VIEW_FILE', { content: 'Created At: x\nCompleted At: y\nFile Path: `file:///C:/proj/app/tsconfig.json`\n{"compilerOptions":{}}' }),
  step(7, 'MODEL', 'GENERIC', { status: 'ERROR', content: 'Created At: x\nCompleted At: y\nEncountered error', error: 'navigation failed' }),
  step(8, 'MODEL', 'PLANNER_RESPONSE', { content: 'Сборка падает: в tsconfig нет paths для модуля shared.', tool_calls: [{ name: 'replace_file_content', args: { TargetFile: arg('C:\\proj\\app\\tsconfig.json'), ReplacementContent: arg('…') } }] }),
  step(9, 'MODEL', 'CODE_ACTION', { content: 'Created At: x\nCompleted At: y\nThe following changes were made' }),
  // a turn of QED alone (going on after the Stop block): no word of the person
  step(10, 'USER_EXPLICIT', 'USER_INPUT', { content: request('<qed-context>\nQED: задача ещё открыта\n</qed-context>') }),
  step(11, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Спасибо, проверь ещё тесты\n<qed-context>\nQED: контекст сообщения\n</qed-context>') }),
  step(12, 'SYSTEM', 'CHECKPOINT', { content: '{{ CHECKPOINT 0 }} summary' }),
  step(13, 'MODEL', 'PLANNER_RESPONSE', { content: 'Тесты зелёные.' }),
].join('\n') + '\n';

describe('the transcript of a chat on Antigravity (T-253)', () => {
  it('is told from a journal of Claude Code and a rollout of Codex by its lines', () => {
    expect(isAgyTranscript(TRANSCRIPT)).toBe(true);
    expect(isCodexRollout(TRANSCRIPT)).toBe(false);
    expect(isAgyTranscript('{"type":"user","message":{"role":"user","content":"hi"}}\n')).toBe(false);
    expect(isAgyTranscript('{"type":"session_meta","payload":{"id":"x"}}\n')).toBe(false);
    expect(isAgyTranscript('')).toBe(false);
  });

  it('the person, Antigravity, tools with where they worked, short results; no thinking, no context agy or QED put in', () => {
    const c = condenseAgyTranscript(TRANSCRIPT);
    expect(c.agent).toBe('antigravity');
    expect(c.title).toBe('Почему падает сборка в C:\\proj\\app?');
    expect(c.lines.map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: Почему падает сборка в C:\\proj\\app?',
      'tool: shell в C:\\proj\\app: npm run build',
      'result: Command exited with code 1. error TS2307: Cannot find module',
      'tool: view_file: C:\\proj\\app\\tsconfig.json',
      'tool: mcp__demo_browser__navigate: {"url":"https://example.com"}',
      'result: File Path: `file:///C:/proj/app/tsconfig.json` {"compilerOptions":{}}',
      'result: ошибка: navigation failed',
      'claude: Сборка падает: в tsconfig нет paths для модуля shared.',
      'tool: replace_file_content (правка): C:\\proj\\app\\tsconfig.json',
      'result: The following changes were made',
      'human: Спасибо, проверь ещё тесты',
      'claude: Тесты зелёные.',
    ]);
    const text = c.lines.map((l) => l.text).join('\n');
    for (const gone of ['думаю', 'другие разговоры', 'reminders', 'CHECKPOINT', 'QED:', 'local time', 'Model Selection', 'Created At']) expect(text).not.toContain(gone);
    expect(c).toMatchObject({ newHuman: 2, newTools: 4 });
  });

  it('offsets are bytes of the file: a later run counts only what came after, a cut last line is skipped', () => {
    const lines = TRANSCRIPT.split('\n');
    const head = lines.slice(0, 10).join('\n') + '\n';
    const upto = Buffer.byteLength(head, 'utf8');
    const later = condenseAgyTranscript(TRANSCRIPT, upto);
    expect(later.lines.length).toBe(condenseAgyTranscript(TRANSCRIPT).lines.length);
    expect(later).toMatchObject({ from: upto, newHuman: 1, newTools: 0, newClaudeChars: 'Тесты зелёные.'.length });
    // the person's next message begins at its own line's offset
    expect(later.lines.find((l) => l.kind === 'human' && l.text.startsWith('Спасибо'))!.at).toBe(Buffer.byteLength(lines.slice(0, 11).join('\n') + '\n', 'utf8'));
    const cut = TRANSCRIPT.slice(0, TRANSCRIPT.length - 20);
    expect(condenseAgyTranscript(cut).lines.at(-1)!.text).toBe('Спасибо, проверь ещё тесты');
    // a journal of Claude Code is not read as agy's
    expect(condenseJournal('', 0).lines).toEqual([]);
  });

  it('the person’s words: the request without QED’s context; a slash command is no title; a given name wins', () => {
    expect(agyHumanText(request('сделай <qed-context>\nx\n</qed-context>'))).toBe('сделай');
    expect(agyHumanText(request('<qed-context>\nтолько QED\n</qed-context>'))).toBe('');
    expect(agyHumanText('без обёртки\n<ADDITIONAL_METADATA>\nвремя\n</ADDITIONAL_METADATA>')).toBe('без обёртки');
    const t = [step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: request('/goal починить') }), step(1, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Найди утечку памяти') })].join('\n');
    expect(condenseAgyTranscript(t).title).toBe('Найди утечку памяти');
    expect(condenseAgyTranscript(t, 0, { name: 'Утечка памяти' }).title).toBe('Утечка памяти');
  });

  it('tool lines keep the command, the file and the query; other tools — their arguments without agy’s own fields', () => {
    expect(agyToolLine('grep_search', { Query: arg('TODO'), SearchPath: arg('C:\\p') })).toBe('grep_search: TODO в C:\\p');
    expect(agyToolLine('write_to_file', { TargetFile: arg('C:\\p\\a.ts'), CodeContent: arg('long') })).toBe('write_to_file (запись): C:\\p\\a.ts');
    expect(agyToolLine('search_web', { query: arg('agy acp') })).toBe('web: agy acp');
    expect(agyToolLine('invoke_subagent', { Subagents: arg([{ name: 'a' }]), toolSummary: arg('x') })).toBe('invoke_subagent: {"Subagents":[{"name":"a"}]}');
    expect(agyResult('Created At: 1\nCompleted At: 2\nok')).toBe('ok');
  });
});

describe('a rewind of a conversation on Antigravity (T-254, T-326)', () => {
  it('a step number seen before cuts the conversation there: the erased turn is no line', () => {
    const t = [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Назови фрукт') }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'PEAR' }),
      step(2, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Ещё один') }),
      step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'PLUM' }),
      // back to step 2: the file goes on from it
      step(2, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Назови овощ') }),
      step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'CARROT' }),
    ].join('\n');
    expect(condenseAgyTranscript(t).lines.map((l) => l.text)).toEqual(['Назови фрукт', 'PEAR', 'Назови овощ', 'CARROT']);
  });

  it('T-326: mid-turn rewind cuts later tool/answer steps while preserving earlier tools in the turn and out-of-order parallel results', () => {
    const t = [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Править a и b') }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', {
        tool_calls: [
          { name: 'edit_file', args: { Path: arg('a.txt') } },
          { name: 'read_file', args: { Path: arg('b.txt') } },
        ],
      }),
      // Out-of-order parallel tool completion (step 3 before step 2): must NOT cut step 3
      step(3, 'MODEL', 'VIEW_FILE', { content: 'b-content' }),
      step(2, 'MODEL', 'CODE_ACTION', { content: 'a-edited' }),
      step(4, 'MODEL', 'PLANNER_RESPONSE', { content: 'MIDDLE', tool_calls: [{ name: 'edit_file', args: { Path: arg('b.txt') } }] }),
      step(5, 'MODEL', 'CODE_ACTION', { content: 'b-edited' }),
      step(6, 'MODEL', 'PLANNER_RESPONSE', { content: 'GAMMA' }),
      // Rewind to step 2 (kept 0..2, dropped 3..6), then new user prompt at step 3
      step(3, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Дальше без b') }),
      step(4, 'MODEL', 'PLANNER_RESPONSE', { content: 'AFTER-MID' }),
    ].join('\n');
    expect(condenseAgyTranscript(t).lines.map((l) => `${l.kind}: ${l.text}`)).toEqual([
      'human: Править a и b',
      'tool: edit_file (правка): a.txt',
      'tool: read_file: b.txt',
      'result: a-edited',
      'human: Дальше без b',
      'claude: AFTER-MID',
    ]);
  });

  it('T-326: USER_INPUT with step_index lower than previously seen steps cuts stale branch even if that exact index was never logged before', () => {
    const t = [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Первый') }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Ответ 1' }),
      // Suppose step 2 was never logged (e.g. cancelled), only steps 3..4 were logged before rewind to step 1
      step(3, 'SYSTEM', 'CHECKPOINT', { content: 'summary' }),
      step(4, 'MODEL', 'PLANNER_RESPONSE', { content: 'Стертый ответ' }),
      // After rewind to step 1, next prompt arrives as step 2 (not in `seen`, yet < 3,4)
      step(2, 'USER_EXPLICIT', 'USER_INPUT', { content: request('Новый ход') }),
      step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'Новый ответ' }),
    ].join('\n');
    expect(condenseAgyTranscript(t).lines.map((l) => l.text)).toEqual(['Первый', 'Ответ 1', 'Новый ход', 'Новый ответ']);
  });
});
