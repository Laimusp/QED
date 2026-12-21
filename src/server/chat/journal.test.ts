/**
 * The journal side of a session's chat (T-053, `createJournalChat`): what start() reads (the lines of a real journal,
 * their text made up — fixtures/chat/session.jsonl), lines added while it follows (whole lines only, broken ones
 * skipped), a journal that appears later, is replaced, cut, rewritten under what was read or removed, /clear to another
 * journal, stop(), and the event loop kept free on a big journal.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatItem, ChatOp } from '../../shared/api.js';
import { CHAT_FIXTURES, CWD, Journal, SESSION, copyFixture, notification, opsSummary, sleep, tmpDir, waitFor } from './_lines.test.js';
import { agentsDir, createJournalChat } from './journal.js';
import { wantLine } from './parse.js';
import { rewindMark, writeRewindMark } from './rewindmark.js';
import { TailFile, UNREADABLE_AFTER } from './tail.js';
import type { JournalChat } from './types.js';

const chats: JournalChat[] = [];
afterEach(() => {
  for (const c of chats.splice(0)) c.stop();
});

function open(file: string, opts: { pollMs?: number; cwd?: string } = {}) {
  const ops: ChatOp[] = [];
  let resets = 0;
  const logs: string[] = [];
  const chat = createJournalChat({
    file,
    cwd: opts.cwd ?? CWD,
    pollMs: opts.pollMs ?? 20,
    onOps: (o) => ops.push(...o),
    onReset: () => resets++,
    log: (l) => logs.push(l),
  });
  chats.push(chat);
  return { chat, ops, logs, resets: () => resets };
}

const append = (file: string, ...lines: Array<string | string[]>) => fs.appendFileSync(file, lines.flat().map((l) => `${l}\n`).join(''));
const textOf = (i: ChatItem | undefined) => (i && 'text' in i ? i.text : undefined);

describe('start(): what the journal holds', () => {
  it('a session of real lines (their text made up): its items, agents, model and mode; no changes told for what start read', async () => {
    const dir = tmpDir();
    const file = copyFixture('session', dir);
    const { chat, ops } = open(file, { cwd: 'C:\\Users\\dev\\projects\\notes-app\\.qed\\wt\\T-049' });
    expect(chat.journal()).toBe('wait');
    await chat.start();
    expect(chat.journal()).toBe('ok');
    expect(chat.model()).toBe('claude-opus-5-5');
    expect(chat.mode()).toBe('bypassPermissions');
    const items = chat.items();
    expect(items[0]).toMatchObject({ kind: 'user', text: '/qed-task T-049', command: true });
    expect(items.filter((i) => i.kind === 'agent').map((i) => i.id)).toEqual(['toolu_demo00000000000000001178', 'toolu_demo00000000000000001179', 'toolu_demo00000000000000001180', 'toolu_demo00000000000000001181']);
    expect(items.some((i) => i.kind === 'note' && i.note === 'interrupted' && i.text === 'Остановлено')).toBe(true);
    expect(items.filter((i) => i.kind === 'note' && i.text.startsWith('Агент «')).map(textOf)).toEqual(['Агент «Study the sync-kit sample project» закончил', 'Агент «Research CRDT libraries for notes» закончил']);
    // paths inside the session's folder are relative; an edit carries its change
    expect(items.find((i) => i.id === 'toolu_demo00000000000000001173')).toMatchObject({ kind: 'tool', name: 'Read', title: '.qed/tasks/T-049.md', status: 'ok' });
    expect(items.find((i) => i.id === 'toolu_demo00000000000000001190')).toMatchObject({ kind: 'tool', name: 'Edit', title: '.qed/analysis/T-049.md', diff: { path: '.qed/analysis/T-049.md' } });
    expect(items.find((i) => i.id === 'toolu_demo00000000000000001194')).toMatchObject({ kind: 'tool', name: 'Skill', title: 'qed-done T-049' });
    expect(chat.agents().map((a) => a.id)).toEqual(['ada00000000001254', 'ada00000000001255', 'ada00000000001256', 'ada00000000001257', 'ada00000000001259']);
    await sleep(80);
    expect(ops).toEqual([]);
  });

  it('start() twice is one reading; stop() before start() and twice — no error, nothing read', async () => {
    const dir = tmpDir();
    const file = copyFixture('compact', dir);
    const { chat } = open(file);
    const a = chat.start();
    const b = chat.start();
    expect(a).toBe(b);
    await a;
    expect(chat.items().map((i) => i.kind)).toEqual(['text', 'user', 'text', 'note', 'user']);
    const idle = open(file);
    idle.chat.stop();
    idle.chat.stop();
    await idle.chat.start();
    expect(idle.chat.items()).toEqual([]);
  });
});

describe('following the journal', () => {
  it('lines added are told as changes, in order; a line still being written waits; broken and unknown lines are skipped', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.mode('bypassPermissions'), j.human('привет'));
    const { chat, ops } = open(file);
    await chat.start();
    expect(chat.items().map(textOf)).toEqual(['привет']);
    const c = j.call('Bash', { command: 'npm test' });
    const half = c.line.slice(0, 40);
    fs.appendFileSync(file, `${j.blob(5_000)}\n{"parentUuid":"broken", "type":"assistant", "mess\n${j.tail().join('\n')}\n${half}`);
    await sleep(100);
    expect(ops).toEqual([]);
    fs.appendFileSync(file, `${c.line.slice(40)}\n`);
    await waitFor(() => ops.length > 0, 2_000, 'the call');
    expect(opsSummary(ops)).toEqual(['meta {"model":"claude-opus-5-5"}', `put ${c.id}`]);
    append(file, j.result(c.id, 'ok'), j.text('Готово'), j.mode('plan'));
    await waitFor(() => ops.some((o) => o.op === 'meta' && o.mode === 'plan'), 2_000, 'the mode');
    expect(opsSummary(ops)).toEqual(['meta {"model":"claude-opus-5-5"}', `put ${c.id}`, `put ${c.id}`, `put ${j.lastUuid}`, 'meta {"mode":"plan"}']);
    expect(chat.mode()).toBe('plan');
  });

  it('Esc while a message waited (T-085, lines of T-083\'s journal): the note read before the new turn\'s line already goes on', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const lines = fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'esc-queue.jsonl'), 'utf8').trim().split('\n');
    const noteAt = lines.findIndex((l) => l.includes('[Request interrupted by user'));
    append(file, lines.slice(0, 2)); // the running call, the message queued
    const { chat, ops } = open(file);
    await chat.start();
    append(file, lines.slice(2, noteAt + 1)); // Esc: the dequeue, the stopped call, the note
    await waitFor(() => ops.some((o) => o.op === 'put' && o.item.kind === 'note'), 2_000, 'the note');
    const note = chat.items().find((i) => i.kind === 'note' && i.note === 'interrupted')!;
    expect(chat.goesOnAfter?.(note.id)).toBe(true);
    append(file, lines.slice(noteAt + 1));
    await waitFor(() => chat.items().some((i) => i.kind === 'user' && !i.queued), 2_000, 'the message');
    expect(chat.goesOnAfter?.(note.id)).toBe(true);
  });

  it('Esc with a message queued (T-099, live 2.1.310): readNow() reads the new lines at once, without the poll — the `dequeue` is the turn begun', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const lines = fs.readFileSync(path.join(CHAT_FIXTURES, 'live', 'esc-queue-twice.jsonl'), 'utf8').trim().split('\n');
    const at = (l: string) => Date.parse((JSON.parse(l) as { timestamp: string }).timestamp);
    const dq = lines.findIndex((l) => l.includes('"dequeue"'));
    append(file, lines.slice(0, dq)); // Claude thinks over «A1 hang», «B1 hang» waits in the queue
    const { chat } = open(file, { pollMs: 60_000 });
    await chat.start();
    expect(chat.turnAt?.()).toBe(at(lines[2]));
    await chat.readNow?.(); // nothing new: no harm
    append(file, lines.slice(dq, dq + 2)); // Esc: the `dequeue`, the note
    await chat.readNow?.();
    expect(chat.turnAt?.()).toBe(at(lines[dq]));
    append(file, lines.slice(dq + 2)); // B1's turn (the next Esc, before an answer, writes nothing)
    await chat.readNow?.();
    expect(chat.turnAt?.()).toBe(at(lines.at(-1)!));
    expect(chat.items().filter((i) => i.kind === 'user').map((i) => [textOf(i), i.kind === 'user' && !!i.queued])).toEqual([
      ['A1 hang', false],
      ['B1 hang', false],
    ]);
    const note = chat.items().find((i) => i.kind === 'note' && i.note === 'interrupted')!;
    expect(chat.goesOnAfter?.(note.id)).toBe(true);
  });

  it('no journal yet → `wait`; it appears → `ok` and its items as changes', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const { chat, ops } = open(file);
    await chat.start();
    expect(chat.journal()).toBe('wait');
    await sleep(60);
    expect(chat.journal()).toBe('wait');
    const j = new Journal();
    append(file, j.human('первое'));
    await waitFor(() => chat.journal() === 'ok', 2_000, 'ok');
    await waitFor(() => ops.some((o) => o.op === 'put'), 2_000, 'the item');
    expect(opsSummary(ops)).toEqual(['meta {"journal":"ok"}', `put ${j.lastUuid}`]);
  });

  it('the journal removed → `none`; the items read stay', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('a'));
    const { chat, ops } = open(file);
    await chat.start();
    fs.rmSync(file);
    await waitFor(() => chat.journal() === 'none', 2_000, 'none');
    // the state is set at once, its op goes out with the next flush — under load a moment later
    await waitFor(() => ops.length > 0, 2_000, 'the op');
    expect(ops).toEqual([{ op: 'meta', journal: 'none' }]);
    expect(chat.items()).toHaveLength(1);
  });

  it('another file put at the path, the file cut, or rewritten in place under what was read → read anew, onReset', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    const first = j.human('один');
    const second = j.text('два');
    append(file, first, second);
    const { chat, resets } = open(file);
    await chat.start();
    expect(chat.items().map(textOf)).toEqual(['один', 'два']);

    // replaced: a new file renamed over the old one (another inode)
    const tmp = path.join(dir, 'new.jsonl');
    const k = new Journal({ start: '2026-10-25T10:00:00.000Z' });
    fs.writeFileSync(tmp, `${k.human('другой')}\n${k.text('файл')}\n${k.text('длиннее')}\n`);
    fs.renameSync(tmp, file);
    await waitFor(() => resets() === 1, 2_000, 'reset on replace');
    expect(chat.items().map(textOf)).toEqual(['другой', 'файл', 'длиннее']);

    // cut: shorter than what was read
    fs.writeFileSync(file, `${k.human('коротко')}\n`);
    await waitFor(() => resets() === 2, 2_000, 'reset on cut');
    expect(chat.items().map(textOf)).toEqual(['коротко']);

    // rewritten in place under the offset (Claude Code drops a record) and grown past it
    const l = new Journal({ start: '2026-10-26T10:00:00.000Z' });
    fs.writeFileSync(file, `${l.human('ХХХХХХХ')}\n${l.text('после правки, и ещё строки, чтобы файл вырос')}\n`);
    await waitFor(() => resets() === 3, 2_000, 'reset on a rewrite');
    expect(chat.items().map(textOf)).toEqual(['ХХХХХХХ', 'после правки, и ещё строки, чтобы файл вырос']);
  });

  it('/clear: a `clear` note, then the new journal; the old items stay; agents from the new folder', async () => {
    const dir = tmpDir();
    const oldFile = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    append(oldFile, j.human('старый'), j.text('ответ'));
    const { chat, ops } = open(oldFile);
    await chat.start();
    const newId = '11111111-2222-4333-8444-555555555555';
    const newFile = path.join(dir, `${newId}.jsonl`);
    chat.switchFile(newFile);
    expect(chat.file()).toBe(newFile);
    const k = new Journal({ session: newId });
    append(newFile, k.human('новый'));
    const sub = agentsDir(newFile);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a7.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Новый агент', toolUseId: 'toolu_new' }));
    const a = new Journal({ side: true, agentId: 'a7', session: newId });
    fs.writeFileSync(path.join(sub, 'agent-a7.jsonl'), `${a.userLine('задача')}\n`);
    // the items change during a read, its changes go out at its end: wait for those of the new journal's message
    await waitFor(() => chat.agents().length === 1 && ops.some((o) => o.op === 'put' && textOf(o.item) === 'новый'), 2_000, 'the new journal');
    expect(chat.items().map((i) => (i.kind === 'note' ? `note:${i.note}:${i.text}` : textOf(i)))).toEqual(['старый', 'ответ', 'note:clear:Новый разговор', 'новый']);
    expect(chat.items()[2].id).toBe(`clear:${newId}`);
    expect(opsSummary(ops).slice(0, 2)).toEqual([`put clear:${newId}`, 'meta {"journal":"wait"}']);
    expect(chat.agents()[0]).toMatchObject({ id: 'a7', description: 'Новый агент', state: 'running' });
    chat.switchFile(newFile); // the same file — nothing
    await sleep(60);
    expect(chat.items()).toHaveLength(4);
  });

  it('stop(): no changes after it, timers gone', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('a'));
    const { chat, ops } = open(file);
    await chat.start();
    chat.stop();
    append(file, j.text('b'));
    await sleep(100);
    expect(ops).toEqual([]);
    expect(chat.items()).toHaveLength(1);
    chat.stop();
  });

  it('agents: a notification in the session ends the agent and its row; a pass of many lines is one change of the agent', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal();
    const c = j.call('Agent', { description: 'Изучить', subagent_type: 'Explore', prompt: 'p', run_in_background: true });
    append(file, j.human('запусти агента'), c.line, j.result(c.id, 'Async agent launched successfully.', { data: { isAsync: true, status: 'async_launched', agentId: 'a1' } }));
    const sub = agentsDir(file);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Изучить', toolUseId: c.id, requestShape: 'background' }));
    const a = new Journal({ side: true, agentId: 'a1', start: '2026-10-24T10:00:05.000Z' });
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), `${a.userLine('задача')}\n`);
    const { chat, ops } = open(file, { pollMs: 50 });
    await chat.start();
    expect(chat.agents()).toMatchObject([{ id: 'a1', tool_use: c.id, state: 'running', steps: 0, background: true }]);
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) {
      const call = a.call('Read', { file_path: `${CWD}\\f${i}.ts` });
      lines.push(call.line, a.result(call.id, 'x'));
    }
    append(path.join(sub, 'agent-a1.jsonl'), lines);
    await waitFor(() => ops.some((o) => o.op === 'agent'), 2_000, 'the agent');
    const told = ops.filter((o) => o.op === 'agent');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ agent: { steps: 30, last: 'Чтение · f29.ts', state: 'running' } });
    ops.length = 0;
    j.tick(120_000); // the agent's lines were written before its end is told
    append(file, j.stop(), j.userLine(notification({ taskId: 'a1', toolUseId: c.id, status: 'completed', summary: 'Agent "Изучить" finished', result: 'Итог агента', toolUses: 31 }), { origin: { kind: 'task-notification' } }));
    await waitFor(() => ops.some((o) => o.op === 'agent'), 2_000, 'the end');
    expect(opsSummary(ops)).toEqual([`put ${c.id}`, `put ${j.lastUuid}`, 'agent a1']);
    expect(chat.agents()[0]).toMatchObject({ state: 'done', steps: 31, result: 'Итог агента', ended: expect.any(String) });
    expect(chat.items().find((i) => i.id === c.id)).toMatchObject({ status: 'ok', agent: 'a1' });
    expect(await chat.agentItems('a1')).toHaveLength(31); // the task and 30 calls, each with its result
    expect(await chat.agentItems('..\\..\\secret')).toBeNull();
  });

  it('agents (live 2.1.330, T-271): stopped to wait for its own background command — works on, card `finished` or not; the final notification ends it', async () => {
    const dir = tmpDir();
    const file = path.join(dir, `${SESSION}.jsonl`);
    const j = new Journal({ start: '2026-11-23T16:51:02.000Z' });
    const c = j.call('Agent', { description: 'Фон', subagent_type: 'general-purpose', prompt: 'p' }, 'toolu_fon');
    append(file, j.human('запусти агента'), c.line, j.result(c.id, 'Async agent launched successfully.', { data: { isAsync: true, status: 'async_launched', agentId: 'a1' } }));
    const sub = agentsDir(file);
    fs.mkdirSync(sub, { recursive: true });
    const meta = { agentType: 'general-purpose', description: 'Фон', toolUseId: c.id, requestShape: 'background' };
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify(meta));
    const a = new Journal({ side: true, agentId: 'a1', start: '2026-11-23T16:51:03.000Z' });
    const bash = a.call('Bash', { command: 'sleep 18', description: 'Sleep for 18 seconds', run_in_background: true }, 'toolu_bash');
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), [a.userLine('задача'), bash.line, a.result(bash.id, 'Command running in background with ID: b0y5x7nr4.'), a.text('жду команду')].map((l) => `${l}\n`).join(''));
    const { chat, ops } = open(file, { pollMs: 30 });
    await chat.start();
    expect(chat.agents()[0]).toMatchObject({ state: 'running', steps: 1 });
    // the agent stopped: its card says finished, the session is told it waits (the result may be interim)
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ ...meta, finished: true }));
    const waits = notification({ taskId: 'a1', toolUseId: c.id, status: 'completed', summary: 'Agent "Фон" is waiting on its own background work', result: 'жду команду', toolUses: 1 });
    append(file, j.stop(), j.userLine(waits, { origin: { kind: 'task-notification' } }));
    await waitFor(() => chat.items().some((i) => i.kind === 'note'), 2_000, 'the note');
    await chat.readNow?.();
    expect(chat.agents()[0]).toMatchObject({ state: 'running', result: 'жду команду' });
    expect(chat.agents()[0]).not.toHaveProperty('ended');
    expect(chat.items().find((i) => i.id === c.id)).toMatchObject({ status: 'running', agent: 'a1' });
    expect(chat.items().at(-1)).toMatchObject({ kind: 'note', text: 'Агент «Фон» ждёт свою фоновую работу' });
    // its command ended: the agent woke, gave its answer; the same task id notifies again — finished
    a.tick(18_000);
    append(path.join(sub, 'agent-a1.jsonl'), a.text('ПРОВЕРКА-ФОН'));
    j.tick(20_000);
    ops.length = 0;
    append(file, j.userLine(notification({ taskId: 'a1', status: 'completed', summary: 'Agent "Фон" finished', result: 'ПРОВЕРКА-ФОН', toolUses: 1 }), { origin: { kind: 'task-notification' } }));
    // wait for the flushed agent op so pass() finished agentList.poll() and syncAgents() updated the call row too
    await waitFor(() => ops.some((o) => o.op === 'agent' && o.agent.state === 'done'), 2_000, 'the end');
    expect(chat.agents()[0]).toMatchObject({ state: 'done', result: 'ПРОВЕРКА-ФОН', ended: j.tick(0) });
    expect(chat.items().find((i) => i.id === c.id)).toMatchObject({ status: 'ok' });
    expect(chat.items().at(-1)).toMatchObject({ kind: 'note', text: 'Агент «Фон» закончил' });
  });
});

describe('a big journal does not hold the event loop', () => {
  /** A journal of about `mb` MB: turns of ten calls; `blob` — the request dump after each turn (real journals: about half). */
  function bigJournal(mb: number, blob: number): { file: string; turns: number } {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    const fd = fs.openSync(file, 'w');
    const big = 'данные '.repeat(150);
    let turn = 0;
    for (; fs.fstatSync(fd).size < mb * 1024 * 1024; turn++) {
      const lines = [j.human(`вопрос ${turn}`)];
      for (let k = 0; k < 10; k++) {
        const c = j.call('Bash', { command: `echo ${turn}-${k}`, description: big });
        lines.push(c.line, j.result(c.id, big));
      }
      lines.push(j.text(`ответ ${turn} ${big}`), j.blob(blob), ...j.stop());
      if (turn % 40 === 0) lines.push(j.human([{ type: 'text', text: '[Image #1]' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(1_400_000) } }]));
      fs.writeSync(fd, `${lines.join('\n')}\n`);
    }
    fs.closeSync(fd);
    return { file, turns: turn };
  }

  for (const [name, blob] of [
    ['messages and request dumps', 300_000],
    ['messages only', 0],
  ] as const) {
    it(`30 MB of ${name}: no synchronous piece over 50 ms`, async () => {
      const { file, turns } = bigJournal(30, blob);
      const { chat } = open(file);
      let worst = 0;
      let last = performance.now();
      const ticker = setInterval(() => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
      }, 1);
      const t0 = performance.now();
      await chat.start();
      const took = performance.now() - t0;
      clearInterval(ticker);
      const items = chat.items();
      expect(items.filter((i) => i.kind === 'tool')).toHaveLength(turns * 10);
      expect(textOf([...items].reverse().find((i) => i.kind === 'text'))).toMatch(new RegExp(`^ответ ${turns - 1} `));
      console.log(`${name}: ${(fs.statSync(file).size / 1048576).toFixed(1)} MB, ${items.length} items in ${took.toFixed(0)} ms, longest synchronous piece ${worst.toFixed(1)} ms`);
      expect(worst).toBeLessThan(50);
    });
  }
});

describe('TailFile: the file read by offset', () => {
  it('chunks of a few bytes: lines put together again; a request dump across chunks dropped unread; a short line decided at its end', async () => {
    const file = path.join(tmpDir(), 'x.jsonl');
    const j = new Journal();
    const lines = [j.human('первая строка'), j.blob(500), '{}', j.text('после дампа'), j.mode('plan')];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const got: string[] = [];
    const tail = new TailFile(file, (l) => got.push(l), { want: wantLine, chunk: 5 });
    expect(await tail.pull()).toBe('read');
    expect(got).toEqual([lines[0], '{}', lines[3], lines[4]]);
    expect(tail.offset).toBe(fs.statSync(file).size);
    expect(await tail.pull()).toBe('same');
  });

  it('rewritten in place under the offset, the same size — `reset`; rewound, it reads from the start', async () => {
    const file = path.join(tmpDir(), 'x.jsonl');
    fs.writeFileSync(file, '{"parentUuid":null,"type":"user","a":1}\n');
    const got: string[] = [];
    const tail = new TailFile(file, (l) => got.push(l));
    await tail.pull();
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, '{"parentUuid":null,"type":"user","a":2}\n', 0);
    fs.closeSync(fd);
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(await tail.pull()).toBe('reset');
    tail.rewind();
    expect(await tail.pull()).toBe('read');
    expect(got).toEqual(['{"parentUuid":null,"type":"user","a":1}', '{"parentUuid":null,"type":"user","a":2}']);
  });

  it('a file there but not readable time after time is `unreadable`; once read again — not', async () => {
    const file = path.join(tmpDir(), 'x.jsonl');
    fs.writeFileSync(file, '{"type":"permission-mode","permissionMode":"plan"}\n');
    const logs: string[] = [];
    const tail = new TailFile(file, () => {}, { log: (l) => logs.push(l) });
    const busy = vi.spyOn(fsp, 'open').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }));
    try {
      for (let i = 0; i < UNREADABLE_AFTER; i++) expect(await tail.pull()).toBe('same');
      expect(tail.unreadable).toBe(true);
      expect(logs).toHaveLength(1);
    } finally {
      busy.mockRestore();
    }
    expect(await tail.pull()).toBe('read');
    expect(tail.unreadable).toBe(false);
  });
});

describe('Esc before Claude answered (T-079)', () => {
  function follow(file: string) {
    const events: string[] = [];
    const chat = createJournalChat({
      file,
      cwd: CWD,
      pollMs: 20,
      escSettleMs: 80,
      onOps: (o) => events.push(...o.map((op) => (op.op === 'del' ? `del${op.back ? ' back' : ''}` : op.op))),
      onTakenBack: (item) => events.push(`back ${item.text}`),
    });
    chats.push(chat);
    return { chat, events };
  }

  it('escaped(): a look at the journal ESC_SETTLE_MS later takes the unanswered message back — its `del`, then onTakenBack', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('первое'), j.text('ответ'), j.stop(), j.human('второе'), j.thinking());
    const { chat, events } = follow(file);
    await chat.start();
    chat.escaped?.(Date.now());
    await sleep(40);
    expect(events).toEqual([]);
    await waitFor(() => events.includes('back второе'), 2_000, 'taken back');
    expect(events).toEqual(['del back', 'back второе']);
    expect(chat.items().map((i) => i.kind)).toEqual(['user', 'text']);
  });

  it('Claude answered before the look: nothing goes', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('вопрос'), j.thinking());
    const { chat, events } = follow(file);
    await chat.start();
    chat.escaped?.(Date.now());
    append(file, j.text('Смотрю'), j.userLine([{ type: 'text', text: '[Request interrupted by user]' }]));
    await sleep(250);
    expect(events.filter((e) => e.startsWith('del') || e.startsWith('back'))).toEqual([]);
    expect(chat.items().map((i) => i.kind)).toEqual(['user', 'text', 'note']);
  });
});

describe('the rewind of the chat (T-078, T-212): a line of the journal', () => {
  /** the same lines in a new file put over the old one: the journal is read anew */
  const replace = (file: string) => {
    const tmp = `${file}.new`;
    fs.copyFileSync(file, tmp);
    fs.renameSync(tmp, file);
  };

  it('to before the person\'s message: its cut point, the line drops it and all after it live; the new branch shows; a read anew keeps it so', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'));
    const raz = j.lastUuid;
    append(file, j.stop());
    const before = j.lastUuid;
    append(file, j.human('два'), j.text('Два'), j.stop(), j.human('три'), j.text('Три'));
    const { chat, ops, resets } = open(file);
    await chat.start();
    const two = chat.items().find((i) => textOf(i) === 'два')!;
    const point = chat.cutPoint!(two.id)!;
    expect(point).toEqual({ leaf: raz, cut: two.id, person: { line: two.id, text: 'два' } });
    append(file, j.rewound(point.leaf, point.cut));
    // the items go within the look at the journal, its changes reach onOps at its end: wait for those
    await waitFor(() => ops.filter((o) => o.op === 'del').length === 4, 2_000, 'the cut told');
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз']);
    expect(chat.cutPoint!(two.id)).toBeUndefined();
    // Claude Code started on the cut conversation: its next message points at the leaf
    append(file, j.human('снова', { parent: before }), j.text('Снова'));
    await waitFor(() => chat.items().length === 4, 2_000, 'the new branch');
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз', 'снова', 'Снова']);
    replace(file);
    await waitFor(() => resets() === 1, 2_000, 'read anew');
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз', 'снова', 'Снова']);
  });

  it('to an answer of Claude\'s in the middle of a turn: it stays with its step (the call and its result), all after it goes, for good', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('сделай'));
    const step = j.answer([
      { type: 'text', text: 'Читаю' },
      { type: 'tool_use', id: 'toolu_r1', name: 'Read', input: { file_path: `${CWD}\\a.ts` } },
    ]);
    append(file, step, j.result('toolu_r1', 'a'));
    const end = j.lastUuid;
    append(file, j.text('Хорошо'), j.text('Тут начался бред'), j.stop());
    const { chat, resets } = open(file);
    await chat.start();
    const reading = chat.items().find((i) => textOf(i) === 'Читаю')!;
    expect(chat.cutPoint!(reading.id)).toEqual({ leaf: end });
    const good = chat.items().find((i) => textOf(i) === 'Хорошо')!;
    const point = chat.cutPoint!(good.id)!;
    expect(point.person).toBeUndefined();
    append(file, j.rewound(point.leaf));
    await waitFor(() => !chat.items().some((i) => textOf(i) === 'Тут начался бред'), 2_000, 'the cut');
    expect(chat.items().map((i) => textOf(i) ?? i.id)).toEqual(['сделай', 'Читаю', 'toolu_r1', 'Хорошо']);
    // the person's next message after the kept answer: no branch, nothing more goes
    append(file, j.human('теперь иначе', { parent: point.leaf }), j.text('Иначе'));
    await waitFor(() => chat.items().length === 6, 2_000, 'the new branch');
    replace(file);
    await waitFor(() => resets() === 1, 2_000, 'read anew');
    expect(chat.items().map((i) => textOf(i) ?? i.id)).toEqual(['сделай', 'Читаю', 'toolu_r1', 'Хорошо', 'теперь иначе', 'Иначе']);
  });

  it('to the first message: the leaf is nothing — the whole conversation of this journal goes; read anew — the new one alone', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'), j.stop(), j.human('два'), j.text('Два'));
    const { chat, resets } = open(file);
    await chat.start();
    const point = chat.cutPoint!(chat.items()[0].id)!;
    expect(point).toMatchObject({ leaf: null, cut: chat.items()[0].id, person: { text: 'раз' } });
    append(file, j.rewound(null, point.cut));
    await waitFor(() => chat.items().length === 0, 2_000, 'the cut');
    append(file, j.human('снова', { parent: null }), j.text('Снова'));
    await waitFor(() => chat.items().length === 2, 2_000, 'the new conversation');
    replace(file);
    await waitFor(() => resets() === 1, 2_000, 'read anew');
    expect(chat.items().map(textOf)).toEqual(['снова', 'Снова']);
  });

  it('other last-prompt lines say nothing of a rewind; a leaf the journal has not shown drops nothing', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'), j.tail(), JSON.stringify({ type: 'last-prompt', leafUuid: '00000000-0000-0000-0000-000000000000', explicit: true, sessionId: SESSION }));
    append(file, j.rewound('ffffffff-0000-4000-8000-000000000000'));
    const { chat } = open(file);
    await chat.start();
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз']);
  });
});

describe('the rewind in the journal (T-210)', () => {
  const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

  /** the board's rewind (T-212): the cut point → the mark, as app.ts writes it before Claude Code goes on */
  const rewindTo = async (chat: JournalChat, file: string, id: string) => {
    const p = chat.cutPoint!(id)!;
    await writeRewindMark(file, rewindMark(file, p.cut, p.leaf));
    await chat.readNow!();
    return p;
  };

  it('the mark Claude Code goes on from: the last row kept before the message, the message cut; the chat reads it', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'));
    const kept = j.lastUuid;
    append(file, j.stop(), j.human('два'), j.text('Два'), j.stop());
    const { chat } = open(file);
    await chat.start();
    const two = chat.items().find((i) => textOf(i) === 'два')!;
    await rewindTo(chat, file, two.id);
    expect(JSON.parse(lines(file).at(-1)!)).toEqual({ type: 'last-prompt', leafUuid: kept, explicit: true, rewound: true, cutUuid: two.id, sessionId: SESSION });
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз']);
  });

  it('the server restarted with no message after the rewind: a chat read from the start has no rewound messages either', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'), j.stop(), j.human('два'), j.text('Два'), j.stop(), j.human('три'), j.text('Три'));
    const first = open(file);
    await first.chat.start();
    const two = first.chat.items().find((i) => textOf(i) === 'два')!;
    await rewindTo(first.chat, file, two.id);
    first.chat.stop();
    const again = open(file);
    await again.chat.start();
    expect(again.chat.items().map(textOf)).toEqual(['раз', 'Раз']);
    // and the next message, on the branch before «два», shows after them
    append(file, j.human('снова', { parent: JSON.parse(lines(file).at(-1)!).leafUuid }), j.text('Снова'));
    await waitFor(() => again.chat.items().length === 4, 2_000, 'the new branch');
    const anew = open(file);
    await anew.chat.start();
    expect(anew.chat.items().map(textOf)).toEqual(['раз', 'Раз', 'снова', 'Снова']);
  });

  it('rewound to the first message: the mark keeps nothing, a chat read anew is empty', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'), j.stop(), j.human('два'), j.text('Два'));
    const { chat } = open(file);
    await chat.start();
    const one = chat.items()[0].id;
    await rewindTo(chat, file, one);
    expect(JSON.parse(lines(file).at(-1)!)).toMatchObject({ leafUuid: null, rewound: true, cutUuid: one });
    const anew = open(file);
    await anew.chat.start();
    expect(anew.chat.items()).toEqual([]);
  });

  it('a mark of another journal (before /clear) or of a message the chat never had: nothing leaves', async () => {
    const file = path.join(tmpDir(), `${SESSION}.jsonl`);
    const j = new Journal();
    append(file, j.human('раз'), j.text('Раз'), JSON.stringify({ type: 'last-prompt', leafUuid: null, explicit: true, rewound: true, cutUuid: 'not-here', sessionId: SESSION }));
    const { chat } = open(file);
    await chat.start();
    expect(chat.items().map(textOf)).toEqual(['раз', 'Раз']);
  });
});
