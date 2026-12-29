import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgySubagentReader, CHILD_IDLE_MS, decodeArgs } from './subagents.js';

const FIX = path.resolve(__dirname, '../../../fixtures/agy');
const CWD = 'C:\\work\\demo';
// live recordings of agy 1.5.14, 23.11: two subagents at once; one subagent with a background command of its own
const TWO = 'dddddddd-0000-4000-8000-000000000010';
const LISTER = 'dddddddd-0000-4000-8000-000000000013';
const READER = 'dddddddd-0000-4000-8000-000000000009';
const ONE = 'dddddddd-0000-4000-8000-000000000005';
const CHILD = 'dddddddd-0000-4000-8000-000000000004';

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A copy of a fixture's data folder to change. */
function copy(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-sub-'));
  tmp.push(dir);
  fs.cpSync(path.join(FIX, `${name}.data`), dir, { recursive: true });
  return dir;
}

const sys = (data: string, conv: string) => path.join(data, 'brain', conv, '.system_generated');
const LATER = Date.parse('2026-11-23T17:00:00Z');

describe('AgySubagentReader over live files of agy 1.5.14', () => {
  it('two subagents at once: each linked to its spawn, done with its report, its own steps as rows', () => {
    const r = new AgySubagentReader({ data: path.join(FIX, 'subagents.data'), cwd: CWD, now: () => LATER });
    const kids = r.read(TWO);
    expect(kids.map((k) => [k.conversation, k.call, k.role, k.type, k.state])).toEqual([
      [LISTER, 'call_10000000000000000982', 'File Lister', 'self', 'done'],
      [READER, 'call_10000000000000000979', 'File Reader', 'self', 'done'],
    ]);
    const lister = kids[0];
    expect(lister.task).toBe('Выполни `Get-ChildItem -Name`, затем `Start-Sleep -Seconds 20`, затем ответь списком файлов и словом ПЕРВЫЙ-11');
    expect(lister.result).toContain('ПЕРВЫЙ-11');
    expect(lister.result).toContain('a.txt');
    expect(lister.ended).toBe(Date.parse('2026-11-23T16:38:22.940946600Z'));
    // its command went to the background and ended later: one row, done, with the output; then its message
    expect(lister.steps).toBe(2);
    const kinds = lister.items.map((i) => (i.kind === 'tool' ? `tool:${i.name}` : i.kind));
    expect(kinds).toEqual(['user', 'tool:Thinking', 'tool:Bash', 'tool:Thinking', 'text', 'tool:Thinking', 'tool:SendMessage', 'text']);
    expect(lister.items[0]).toMatchObject({ kind: 'user', text: expect.stringContaining('ПЕРВЫЙ-11') });
    const bash = lister.items.find((i) => i.kind === 'tool' && i.name === 'Bash');
    expect(bash).toMatchObject({ status: 'ok', result: expect.stringContaining('a.txt') });
    // its word to the parent: the message, not the parent's conversation id
    expect(lister.items.find((i) => i.kind === 'tool' && i.name === 'SendMessage')).toMatchObject({ status: 'ok', title: 'Список файлов:' });
    const reader = kids[1];
    expect(reader.result).toContain('ВТОРОЙ-22');
    expect(reader.items.find((i) => i.kind === 'tool' && i.name === 'Read')).toMatchObject({
      status: 'ok',
      result: 'Showing lines 1-1 of 1\n1: alpha',
    });
  });

  it('a subagent with a background command of its own: the command is done once its end came, the subagent once it reported', () => {
    const r = new AgySubagentReader({ data: path.join(FIX, 'subagent-timer.data'), cwd: CWD, now: () => LATER });
    const [kid] = r.read(ONE);
    expect(kid).toMatchObject({ conversation: CHILD, call: 'call_1000000000000000976', role: 'Command Executor', state: 'done', steps: 3 });
    expect(kid.result).toContain('ПРОВЕРКА-77');
    const sleep = kid.items.find((i) => i.kind === 'tool' && i.name === 'Bash' && i.title.includes('Start-Sleep'));
    expect(sleep).toMatchObject({ status: 'ok' });
  });

  it('no report yet: it works; quiet after its last word with nothing open — done without a report', () => {
    const data = copy('subagents');
    fs.rmSync(path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json'));
    let now = Date.parse('2026-11-23T16:38:23Z');
    const r = new AgySubagentReader({ data, cwd: CWD, now: () => now });
    // the file's time is now (copied): quiet only after the idle time
    expect(r.read(TWO).find((k) => k.conversation === LISTER)?.state).toBe('running');
    now = Date.now() + CHILD_IDLE_MS + 1_000;
    const k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('done');
    expect(k.result).toContain('Ответ со списком файлов');
  });

  it('a transcript that grows: steps as they come, running until the report, again running on a call after it', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const report = path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json');
    const saved = fs.readFileSync(report, 'utf8');
    fs.rmSync(report);
    fs.writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
    // the clock of the files: not quiet yet
    const r = new AgySubagentReader({ data, cwd: CWD });
    let k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k).toMatchObject({ state: 'running', steps: 1 });
    expect(k.last).toContain('Get-ChildItem');
    expect(k.items.find((i) => i.kind === 'tool' && i.name === 'Bash')).toMatchObject({ status: 'running' });
    // the parent tells it more later and it calls again: half of that line written — not read yet
    const more = JSON.stringify({ step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-23T16:39:00Z', tool_calls: [{ name: 'run_command', args: { CommandLine: '"dir"' } }] });
    fs.appendFileSync(file, lines.slice(3).join('\n') + '\n' + more.slice(0, 20));
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k).toMatchObject({ state: 'running', steps: 2 });
    expect(k.items.find((i) => i.kind === 'tool' && i.name === 'Bash')).toMatchObject({ status: 'ok' });
    fs.writeFileSync(report, saved);
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('done');
    // the rest of the line: it works again
    fs.appendFileSync(file, more.slice(20) + '\n');
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('running');
  });

  it('T-308: a failed GENERIC tool step marks only that tool row error while the subagent stays running', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    const report = path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json');
    fs.rmSync(report);
    const lines = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-08T13:52:20Z', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-08T13:52:20Z sender=${TWO} content=Выполни тесты\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T13:52:20Z', tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('missing.md') } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'ERROR', error: 'file does not exist', created_at: '2026-12-08T13:52:39Z', content: 'Encountered error in step execution: file does not exist' }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    // even past idleMs, a GENERIC ERROR means the model is processing the tool error, not that the subagent failed
    let now = Date.now() + CHILD_IDLE_MS + 5_000;
    const r = new AgySubagentReader({ data, cwd: CWD, now: () => now });
    let k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('running');
    expect(k.ended).toBeUndefined();
    expect(k.steps).toBe(1);
    expect(k.items.find((i) => i.kind === 'tool' && i.name === 'Read')).toMatchObject({
      status: 'error',
      result: 'Encountered error in step execution: file does not exist',
    });
    // next planner step continues counting normally
    fs.appendFileSync(file, JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T13:53:02Z', tool_calls: [{ name: 'write_file', args: { Path: JSON.stringify('a.txt'), Content: JSON.stringify('ok') } }] }) + '\n');
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k).toMatchObject({ state: 'running', steps: 2 });
  });

  it('T-308: ERROR_MESSAGE stays running during retries and fails with its error once quiet for idleMs', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    const report = path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json');
    fs.rmSync(report);
    const lines = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-08T14:25:00Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${TWO} content=тест\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 1): 502', created_at: '2026-12-08T14:25:33Z' }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    let now = Date.now() + 10_000;
    const r = new AgySubagentReader({ data, cwd: CWD, now: () => now });
    // fresh ERROR_MESSAGE: agy is still retrying
    expect(r.read(TWO).find((x) => x.conversation === LISTER)?.state).toBe('running');
    // retries exhausted and quiet past idleMs: failed with the error text
    now = Date.now() + CHILD_IDLE_MS + 1_000;
    let k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k).toMatchObject({ state: 'failed', ended: Date.parse('2026-12-08T14:25:33Z'), result: 'API error (attempt 1): 502', last: 'API error (attempt 1): 502' });
    // if a late retry succeeds after all, the next step puts it back to running
    fs.appendFileSync(file, JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-08T14:28:00Z', tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('a.txt') } }] }) + '\n');
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('running');
    expect(k.ended).toBeUndefined();
    expect(k.result).toBe('');
  });

  it('T-308: CANCELED PLANNER_RESPONSE fails the subagent without leaving dangling open calls', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    const report = path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json');
    fs.rmSync(report);
    const lines = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-05T15:59:20Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${TWO} content=тест\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-05T15:59:23Z', tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('a.txt') } }] }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const r = new AgySubagentReader({ data, cwd: CWD });
    let k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k).toMatchObject({ state: 'failed', ended: Date.parse('2026-12-05T15:59:23Z') });
    expect(k.items.find((i) => i.kind === 'tool' && i.name === 'Read')).toMatchObject({ status: 'error' });
    // if resumed later, subsequent GENERIC pairs with the new call rather than the cancelled one
    fs.appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-05T15:59:40Z', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('dir') } }] }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-05T15:59:41Z', content: 'Command exited with code 0.\n\nCommand output:\nok' }),
      ].join('\n') + '\n',
    );
    k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    expect(k.state).toBe('running');
    expect(k.items.find((i) => i.kind === 'tool' && i.name === 'Bash')).toMatchObject({ status: 'ok', result: 'ok' });
  });

  it('T-308: a subagent resumed after a report can settle on quiet ERROR_MESSAGE or quiet PLANNER_RESPONSE', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    let now = Date.now();
    const r = new AgySubagentReader({ data, cwd: CWD, now: () => now });
    expect(r.read(TWO).find((x) => x.conversation === LISTER)?.state).toBe('done');
    fs.appendFileSync(
      file,
      [
        JSON.stringify({ step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-11-23T16:39:00Z', tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('a.txt') } }] }),
        JSON.stringify({ step_index: 10, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-23T16:39:01Z', content: 'ok' }),
        JSON.stringify({ step_index: 11, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'API error (attempt 6): 502', created_at: '2026-11-23T16:39:05Z' }),
      ].join('\n') + '\n',
    );
    expect(r.read(TWO).find((x) => x.conversation === LISTER)?.state).toBe('running');
    now = Date.now() + CHILD_IDLE_MS + 1_000;
    expect(r.read(TWO).find((x) => x.conversation === LISTER)).toMatchObject({ state: 'failed', result: 'API error (attempt 6): 502' });
  });

  it('T-414: subagent read_file includes line range and falls back to error when content only has timestamps', () => {
    const data = copy('subagents');
    const file = path.join(sys(data, LISTER), 'logs', 'transcript.jsonl');
    const report = path.join(sys(data, TWO), 'messages', 'dddddddd-0000-4000-8000-000000000015.json');
    fs.rmSync(report);
    const lines = [
      JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-29T05:00:00Z', content: `<SYSTEM_MESSAGE>\n[Message] sender=${TWO} content=прочитай\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-29T05:00:01Z',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify('C:\\work\\demo\\src\\a.ts'), StartLine: '5', EndLine: '8' } },
          { name: 'read_file', args: { Path: JSON.stringify('C:\\work\\demo\\missing.ts') } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-29T05:00:02Z',
        content: 'Created At: 2026-12-29T05:00:01Z\nCompleted At: 2026-12-29T05:00:02Z\nDuration: 4ms\n\nShowing lines 5-8 of 20\n5: export const n = 1;',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        error: 'ENOENT: missing.ts',
        created_at: '2026-12-29T05:00:03Z',
        content: 'Created At: 2026-12-29T05:00:02Z\nCompleted At: 2026-12-29T05:00:03Z\n',
      }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const r = new AgySubagentReader({ data, cwd: CWD });
    const k = r.read(TWO).find((x) => x.conversation === LISTER)!;
    const reads = k.items.filter((i) => i.kind === 'tool' && i.name === 'Read');
    expect(reads).toMatchObject([
      { title: 'src/a.ts', detail: 'src/a.ts\nстроки 5–8', result: 'Showing lines 5-8 of 20\n5: export const n = 1;', status: 'ok' },
      { title: 'missing.ts', detail: 'missing.ts', result: 'ENOENT: missing.ts', status: 'error' },
    ]);
  });

  it('no folder of the conversation, a bad id: nothing, no throw', () => {
    const r = new AgySubagentReader({ data: path.join(FIX, 'subagents.data'), cwd: CWD });
    expect(r.read('00000000-0000-0000-0000-000000000000')).toEqual([]);
    expect(r.read('../x')).toEqual([]);
    expect(r.read('')).toEqual([]);
  });
});

describe('decodeArgs', () => {
  it('agy writes each argument JSON-encoded: the values; a plain string stays', () => {
    expect(decodeArgs({ CommandLine: '"dir"', WaitMsBeforeAsync: '5000', Flag: 'true', Plain: 'не json', N: 3 })).toEqual({ CommandLine: 'dir', WaitMsBeforeAsync: 5000, Flag: true, Plain: 'не json', N: 3 });
    expect(decodeArgs(null)).toEqual({});
  });
});
