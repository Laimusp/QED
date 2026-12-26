/**
 * The agents of a session (T-053): their folder (`<id>/subagents/agent-<agentId>.jsonl` + `.meta.json`) and what the
 * session's journal says of them — the call, its result, the notification of the end, a teammate's idle notice.
 * A session of real lines, their text made up (a parent agent, its fork, an agent whose journal lost its end), then cases.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CWD, Journal, SESSION, copyFixture, notification, tmpDir } from './lines-testkit.js';
import { agentsDir, createJournalChat } from './journal.js';
import { Agents, CUT_NOTE, RESUME_SLACK_MS } from './subagents.js';
import type { JournalChat } from './types.js';

const chats: JournalChat[] = [];
afterEach(() => {
  for (const c of chats.splice(0)) c.stop();
});

/** An agents' folder with the given agents: journal lines and the card. */
function folder(agents: Record<string, { lines?: string[]; meta?: Record<string, unknown> }>): string {
  const dir = path.join(tmpDir(), SESSION, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  for (const [id, a] of Object.entries(agents)) {
    if (a.lines) fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), a.lines.map((l) => `${l}\n`).join(''));
    if (a.meta) fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(a.meta));
  }
  return dir;
}

function agents(dir: string): Agents {
  const a = new Agents({ cwd: CWD });
  a.setDir(dir);
  return a;
}

describe('a session of real lines: the folder and the journal together', () => {
  it('a parent with a fork, an agent whose journal lost its end, agents only launched', async () => {
    const dir = tmpDir();
    const file = copyFixture('session', dir);
    const done = new Date('2026-10-24T16:10:00.000Z');
    for (const f of fs.readdirSync(agentsDir(file))) if (f.endsWith('.meta.json')) fs.utimesSync(path.join(agentsDir(file), f), done, done);
    const chat = createJournalChat({ file, cwd: 'C:\\Users\\dev\\projects\\notes-app\\.qed\\wt\\T-049', pollMs: 1_000, onOps: () => {} });
    chats.push(chat);
    await chat.start();
    const list = chat.agents();
    // in the order they started; the fork — at the call that made it, not at the conversation it copied
    expect(list.map((a) => [a.id, a.started])).toEqual([
      ['ada00000000001254', '2026-10-24T15:44:06.292Z'],
      ['ada00000000001255', '2026-10-24T15:44:33.325Z'],
      ['ada00000000001256', '2026-10-24T15:44:47.125Z'],
      ['ada00000000001257', '2026-10-24T15:45:06.827Z'],
      ['ada00000000001259', '2026-10-24T15:46:23.223Z'],
    ]);
    const byId = Object.fromEntries(list.map((a) => [a.id, a]));
    // ended by the notification in the session's journal (its usage says how many calls)
    expect(byId.ada00000000001254).toMatchObject({
      tool_use: 'toolu_demo00000000000000001178',
      description: 'Study the sync-kit sample project',
      type: 'general-purpose',
      state: 'done',
      ended: '2026-10-24T16:02:22.688Z',
      background: true,
      steps: 87,
    });
    expect(byId.ada00000000001254.result).toBeTruthy();
    // the notification came mid-turn (queued_command), its agent has no journal here
    expect(byId.ada00000000001255).toMatchObject({ state: 'done', ended: '2026-10-24T16:36:29.937Z', steps: 111 });
    // launched, nothing more known
    expect(byId.ada00000000001256).toMatchObject({ state: 'running', steps: 0, background: true });
    expect(byId.ada00000000001256).not.toHaveProperty('ended');
    // its journal lost the last lines; the card says it finished
    expect(byId.ada00000000001257).toMatchObject({ state: 'done', ended: done.toISOString(), steps: 7 });
    expect(byId.ada00000000001257.last).toMatch(/^Команда · /);
    // a fork of ae948…: its parent, its own calls only
    expect(byId.ada00000000001259).toMatchObject({ type: 'fork', parent: 'ada00000000001254', state: 'done', steps: 2 });
    // the rows of the calls follow their agents
    const rows = Object.fromEntries(chat.items().filter((i) => i.kind === 'agent').map((i) => [i.id, i.kind === 'agent' ? [i.agent, i.status] : []]));
    expect(rows).toEqual({
      toolu_demo00000000000000001178: ['ada00000000001254', 'ok'],
      toolu_demo00000000000000001179: ['ada00000000001255', 'ok'],
      toolu_demo00000000000000001180: ['ada00000000001256', 'running'],
      toolu_demo00000000000000001181: ['ada00000000001257', 'ok'],
    });
    // an agent's own conversation; a fork's starts after the call that made it
    const fork = await chat.agentItems('ada00000000001259');
    expect(fork?.length).toBeGreaterThan(0);
    expect(fork?.some((i) => i.kind === 'user' && i.text.startsWith('Ты — исследователь'))).toBe(false);
    const parent = await chat.agentItems('ada00000000001254');
    expect(parent?.[0]).toMatchObject({ kind: 'user' });
    expect(await chat.agentItems('ada00000000001256')).toEqual([]);
    expect(await chat.agentItems('nope')).toBeNull();
  });
});

describe('cases', () => {
  it('an end told, then the agent writes on later than RESUME_SLACK_MS — it works again', async () => {
    const a = new Journal({ side: true, agentId: 'a1', start: '2026-10-24T10:00:00.000Z' });
    const dir = folder({ a1: { lines: [a.userLine('задача'), a.text('сделал')], meta: { agentType: 'Explore', description: 'd', toolUseId: 'toolu_1' } } });
    const list = agents(dir);
    list.called('toolu_1', { description: 'd', type: 'Explore', background: true, at: '2026-10-24T09:59:59.000Z' });
    list.answered('toolu_1', { id: 'a1', status: 'async_launched' }, false, '2026-10-24T10:00:00.000Z');
    await list.poll();
    expect(list.notified({ taskId: 'a1', toolUseId: 'toolu_1', status: 'completed', summary: 'Agent "d" finished', result: 'итог' }, '2026-10-24T10:00:03.000Z')).toEqual({ description: 'd' });
    expect(list.list()[0]).toMatchObject({ state: 'done', result: 'итог', ended: '2026-10-24T10:00:03.000Z' });
    a.tick(RESUME_SLACK_MS + 10_000);
    fs.appendFileSync(path.join(dir, 'agent-a1.jsonl'), `${a.text('ещё работа')}\n`);
    await list.poll();
    expect(list.list()[0]).toMatchObject({ state: 'running', last: 'ещё работа' });
    expect(list.list()[0]).not.toHaveProperty('ended');
  });

  it('stopped to wait for its own background work (live 2.1.330, T-271): it works though its card says finished; a stop or the final end ends it', async () => {
    const a = new Journal({ side: true, agentId: 'a1', start: '2026-11-23T16:51:03.000Z' });
    const dir = folder({ a1: { lines: [a.userLine('задача'), a.text('жду команду')], meta: { agentType: 'general-purpose', description: 'Фон', toolUseId: 'toolu_1', requestShape: 'background', finished: true } } });
    const list = agents(dir);
    list.called('toolu_1', { description: 'Фон', type: 'general-purpose', background: true, at: '2026-11-23T16:51:02.000Z' });
    list.answered('toolu_1', { id: 'a1', status: 'async_launched' }, false, '2026-11-23T16:51:02.500Z');
    await list.poll();
    list.notified({ taskId: 'a1', toolUseId: 'toolu_1', status: 'completed', summary: 'Agent "Фон" is waiting on its own background work', result: 'жду команду', interim: true }, '2026-11-23T16:51:07.000Z');
    // the interim answer shows under a working agent; no end yet
    expect(list.list()[0]).toMatchObject({ state: 'running', result: 'жду команду' });
    expect(list.list()[0]).not.toHaveProperty('ended');
    // an older end read later does not take its place
    list.notified({ taskId: 'a1', status: 'completed', summary: 'Agent "Фон" finished', result: 'старый' }, '2026-11-23T16:51:06.000Z');
    expect(list.list()[0].state).toBe('running');
    list.notified({ taskId: 'a1', status: 'completed', summary: 'Agent "Фон" finished', result: 'ПРОВЕРКА-ФОН' }, '2026-11-23T16:51:25.000Z');
    expect(list.list()[0]).toMatchObject({ state: 'done', result: 'ПРОВЕРКА-ФОН', ended: '2026-11-23T16:51:25.000Z' });
    // waits again (given more work), then stopped by Claude: a stop is no wait
    list.notified({ taskId: 'a1', status: 'completed', summary: 'Agent "Фон" is waiting on its own background work', interim: true }, '2026-11-23T16:52:00.000Z');
    expect(list.list()[0].state).toBe('running');
    list.notified({ taskId: 'a1', status: 'killed', summary: 'Agent "Фон" was stopped by Claude', interim: true }, '2026-11-23T16:52:10.000Z');
    expect(list.list()[0]).toMatchObject({ state: 'stopped', ended: '2026-11-23T16:52:10.000Z' });
  });

  it('a teammate: spawned under a name, idle — done with its answer; given work again — works', async () => {
    const a = new Journal({ side: true, agentId: 'ajournal-ada0000000001253', start: '2026-10-24T10:00:00.000Z' });
    const dir = folder({ 'ajournal-ada0000000001253': { lines: [a.userLine('<teammate-message teammate_id="team-lead" summary="Задача">\nделай\n</teammate-message>')], meta: { agentType: 'journal', description: 'Journal to chat model', name: 'journal', taskKind: 'in_process_teammate', requestShape: 'background' } } });
    const list = agents(dir);
    list.called('toolu_t', { description: 'Journal to chat model', type: '', background: false, at: '2026-10-24T09:59:59.000Z' });
    list.answered('toolu_t', { id: 'ajournal-ada0000000001253', status: 'teammate_spawned', name: 'journal' }, false, '2026-10-24T10:00:00.000Z');
    await list.poll();
    expect(list.list()[0]).toMatchObject({ id: 'ajournal-ada0000000001253', tool_use: 'toolu_t', type: 'journal', state: 'running', background: true });
    list.peer({ from: 'journal', text: 'Отчёт', body: 'Отчёт целиком', idle: true }, '2026-10-24T10:30:00.000Z');
    expect(list.list()[0]).toMatchObject({ state: 'done', result: 'Отчёт целиком', ended: '2026-10-24T10:30:00.000Z' });
    list.peer({ from: 'journal', text: 'просто сообщение' }, '2026-10-24T10:31:00.000Z');
    expect(list.list()[0].state).toBe('done');
    a.tick(3_600_000);
    fs.appendFileSync(path.join(dir, 'agent-ajournal-ada0000000001253.jsonl'), `${a.text('новая задача')}\n`);
    await list.poll();
    expect(list.list()[0].state).toBe('running');
  });

  it("a teammate's answer Claude Code cut to 4000 characters: the card shows the whole one from the agent's journal (T-058)", async () => {
    const report = `## Отчёт\n${'длинная строка отчёта агента\n'.repeat(1_000)}Итог: три находки.`;
    const cut = `${report.slice(0, 4_000)}\n[result truncated — ask the agent for the rest via SendMessage]`;
    const a = new Journal({ side: true, agentId: 'aprobe-0123456789abcdef', start: '2026-10-24T10:00:00.000Z' });
    const dir = folder({ 'aprobe-0123456789abcdef': { lines: [a.userLine('задача'), a.text('Читаю файлы.'), a.text(report)], meta: { agentType: 'general-purpose', description: 'probe', name: 'probe' } } });
    const list = agents(dir);
    list.called('toolu_p', { description: 'probe', type: 'general-purpose', background: false, at: '2026-10-24T09:59:59.000Z' });
    list.answered('toolu_p', { id: 'aprobe-0123456789abcdef', status: 'teammate_spawned', name: 'probe' }, false, '2026-10-24T10:00:00.000Z');
    await list.poll();
    list.peer({ from: 'probe', text: 'Отчёт', body: cut, idle: true }, '2026-10-24T10:00:05.000Z');
    expect(list.list()[0]).toMatchObject({ state: 'done', result: report });
  });

  it('a cut answer and a journal that lost its end: the start that came and a word that it is only the start; a whole long answer stays whole', async () => {
    const start = `Начало отчёта${'.'.repeat(3_990)}`;
    const a = new Journal({ side: true, agentId: 'alost-0123456789abcdef' });
    const dir = folder({ 'alost-0123456789abcdef': { lines: [a.userLine('задача'), a.text('Читаю файлы.')], meta: { agentType: 'general-purpose', description: 'lost', name: 'lost' } } });
    const list = agents(dir);
    await list.poll();
    list.peer({ from: 'lost', text: 'Отчёт', body: `${start}\n[result truncated — ask the agent for the rest via SendMessage]`, idle: true }, '2026-10-24T10:00:05.000Z');
    expect(list.list()[0].result).toBe(`${start}\n\n${CUT_NOTE}`);
    // the drain's budget took the whole answer: the agent's own text, or only the word when its journal has none
    const d = new Journal({ side: true, agentId: 'adrain-0123456789abcdef' });
    const dirD = folder({
      'adrain-0123456789abcdef': { lines: [d.userLine('задача'), d.text('Отчёт агента целиком')], meta: { agentType: 'general-purpose', description: 'drain', name: 'drain' } },
      'aempty-0123456789abcdef': { lines: [d.userLine('задача')], meta: { agentType: 'general-purpose', description: 'empty', name: 'empty' } },
    });
    const listD = agents(dirD);
    await listD.poll();
    const drained = "[result truncated — this drain's results exceeded 16000 characters]";
    listD.peer({ from: 'drain', text: '', body: drained, idle: true }, '2026-10-24T10:00:06.000Z');
    listD.peer({ from: 'empty', text: '', body: drained, idle: true }, '2026-10-24T10:00:06.000Z');
    const byId = Object.fromEntries(listD.list().map((x) => [x.id, x.result]));
    expect(byId).toEqual({ 'adrain-0123456789abcdef': 'Отчёт агента целиком', 'aempty-0123456789abcdef': CUT_NOTE });
    // a background agent: its notification brings the answer whole, past CHAT_TEXT_MAX
    const long = `Отчёт\n${'строка\n'.repeat(3_000)}конец`;
    const b = new Journal({ side: true, agentId: 'a1' });
    const dir2 = folder({ a1: { lines: [b.userLine('задача'), b.text('кусок')], meta: { agentType: 'Explore', description: 'd', toolUseId: 'toolu_1' } } });
    const list2 = agents(dir2);
    await list2.poll();
    list2.notified({ taskId: 'a1', toolUseId: 'toolu_1', status: 'completed', summary: 'Agent "d" finished', result: long }, '2026-10-24T10:00:03.000Z');
    expect(list2.list()[0].result).toBe(long);
  });

  it('a nested agent without `parentAgentId`: its parent is the agent whose journal holds its call', async () => {
    const p = new Journal({ side: true, agentId: 'aP' });
    const call = p.call('Agent', { description: 'вложенный', prompt: 'x' }, 'toolu_nested');
    const c = new Journal({ side: true, agentId: 'aC', start: '2026-10-24T10:05:00.000Z' });
    const dir = folder({
      aP: { lines: [p.userLine('родитель'), call.line], meta: { agentType: 'general-purpose', description: 'P', toolUseId: 'toolu_p' } },
      aC: { lines: [c.userLine('вложенный')], meta: { agentType: 'Explore', description: 'C', toolUseId: 'toolu_nested' } },
    });
    const list = agents(dir);
    list.called('toolu_p', { description: 'P', type: 'general-purpose', background: true, at: '2026-10-24T09:00:00.000Z' });
    await list.poll();
    const byId = Object.fromEntries(list.list().map((x) => [x.id, x]));
    expect(byId.aC.parent).toBe('aP');
    expect(byId.aP).not.toHaveProperty('parent');
  });

  it('a fork whose journal was read before its card: read again, counted from its call', async () => {
    const parent = new Journal({ side: true, agentId: 'aF' });
    const copied = [parent.userLine('задача родителя')];
    for (let i = 0; i < 3; i++) {
      const x = parent.call('Read', { file_path: `${CWD}\\p${i}.ts` });
      copied.push(x.line, parent.result(x.id, 'p'));
    }
    const spawn = parent.call('Agent', { description: 'форк', subagent_type: 'fork', prompt: 'p' }, 'toolu_fork');
    const own = parent.call('Grep', { pattern: 'своё' });
    const dir = folder({ aF: { lines: [...copied, spawn.line, own.line] } });
    const list = agents(dir);
    await list.poll();
    expect(list.list()[0].steps).toBe(5);
    fs.writeFileSync(path.join(dir, 'agent-aF.meta.json'), JSON.stringify({ agentType: 'fork', isFork: true, description: 'форк', toolUseId: 'toolu_fork', parentAgentId: 'aX' }));
    await list.poll();
    await list.poll();
    expect(list.list()[0]).toMatchObject({ steps: 1, last: 'Поиск · своё', parent: 'aX', started: expect.any(String) });
    const items = await list.items('aF');
    expect(items?.map((i) => i.id)).toEqual([own.id]);
  });

  it('a journal rewritten under what was read: counted anew; many lines between two looks — one change', async () => {
    const a = new Journal({ side: true, agentId: 'aR' });
    const dir = folder({ aR: { lines: [a.userLine('задача')], meta: { agentType: 'Explore', description: 'R' } } });
    const list = agents(dir);
    await list.poll();
    list.takeOps();
    const lines: string[] = [];
    for (let i = 0; i < 50; i++) lines.push(a.call('Glob', { pattern: `*.${i}` }).line);
    fs.appendFileSync(path.join(dir, 'agent-aR.jsonl'), lines.map((l) => `${l}\n`).join(''));
    await list.poll();
    const ops = list.takeOps();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ op: 'agent', agent: { id: 'aR', steps: 50, last: 'Поиск файлов · *.49' } });
    await list.poll();
    expect(list.takeOps()).toEqual([]); // nothing new — nothing told
    const b = new Journal({ side: true, agentId: 'aR' });
    fs.writeFileSync(path.join(dir, 'agent-aR.jsonl'), `${b.userLine('другая задача, другой файл длиннее прежнего на много-много байт, чтобы он стал больше')}\n${b.call('Read', { file_path: 'x' }).line}\n`);
    await list.poll();
    expect(list.list()[0]).toMatchObject({ steps: 1, last: 'Чтение · x' });
  });

  it('callsOf (T-126): the agent’s latest calls with what they do and whether their result came; a rewrite starts them anew', async () => {
    const a = new Journal({ side: true, agentId: 'aC' });
    const one = a.call('Bash', { command: 'rm -rf build', description: 'Remove' });
    const two = a.call('Read', { file_path: 'x' });
    const dir = folder({ aC: { lines: [a.userLine('задача'), one.line, two.line, a.result(two.id, 'x')], meta: { agentType: 'general-purpose', description: 'C' } } });
    const list = agents(dir);
    await list.poll();
    expect(list.callsOf('aC')).toEqual([
      { id: one.id, name: 'Bash', input: { command: 'rm -rf build', description: 'Remove' }, done: false },
      { id: two.id, name: 'Read', input: { file_path: 'x' }, done: true },
    ]);
    fs.appendFileSync(path.join(dir, 'agent-aC.jsonl'), `${a.result(one.id, 'удалено')}\n`);
    await list.poll();
    expect(list.callsOf('aC').map((c) => c.done)).toEqual([true, true]);
    expect(list.callsOf('нет')).toEqual([]);
    // only the latest are kept
    const many: string[] = [];
    for (let i = 0; i < 60; i++) many.push(a.call('Glob', { pattern: `*.${i}` }).line);
    fs.appendFileSync(path.join(dir, 'agent-aC.jsonl'), many.map((l) => `${l}\n`).join(''));
    await list.poll();
    expect(list.callsOf('aC')).toHaveLength(50);
    expect(list.callsOf('aC').at(-1)?.input).toEqual({ pattern: '*.59' });
  });

  it("a card with nothing to show (Claude Code's own helper after a plan: agent_type '', no journal, no call) is not listed", async () => {
    const dir = folder({ aHelper: { meta: { agentType: '', isBuiltIn: true, requestShape: 'background' } }, aReal: { meta: { agentType: 'Explore', description: 'настоящий' } } });
    const list = agents(dir);
    await list.poll();
    expect(list.list().map((a) => a.id)).toEqual(['aReal']);
    expect(list.takeOps().map((o) => (o.op === 'agent' ? o.agent.id : ''))).toEqual(['aReal']);
  });

  it('no folder yet, a card that does not parse, files of other kinds — nothing breaks', async () => {
    const list = agents(path.join(tmpDir(), 'none', 'subagents'));
    await list.poll();
    expect(list.list()).toEqual([]);
    const dir = folder({ aB: { lines: ['{"broken'] } });
    fs.writeFileSync(path.join(dir, 'agent-aB.meta.json'), '{"agentType":');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    const list2 = agents(dir);
    await list2.poll();
    expect(list2.list()).toEqual([expect.objectContaining({ id: 'aB', state: 'running', steps: 0, description: '' })]);
    const none = agents(dir);
    expect(await none.items('aB')).toBeNull(); // not looked at yet: not known
  });
});

describe('nested agents (T-130)', () => {
  const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms);
  const card = (dir: string, id: string, meta: Record<string, unknown>, at: Date) => {
    const f = path.join(dir, `agent-${id}.meta.json`);
    fs.writeFileSync(f, JSON.stringify(meta));
    fs.utimesSync(f, at, at);
  };
  /** A notification as Claude Code 2.1.316 writes it into the journal of the agent that started the one that ended. */
  const noticeLine = (j: Journal, n: Parameters<typeof notification>[0]) =>
    j.userLine(`[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.\n\n${notification(n)}`, { isMeta: true, origin: { kind: 'task-notification', producer: 'session-task' } });
  const launched = (j: Journal, call: string, id: string, description: string) =>
    j.result(call, [{ type: 'text', text: `Async agent launched successfully.\nagentId: ${id}` }], { data: { isAsync: true, status: 'async_launched', agentId: id, description } });

  /**
   * The session of T-129: the agent started two agents in the background and stopped to wait for them — its card says
   * `finished`, no notification comes to the session; the first one ended, the agent woke, said it still waits and
   * stopped again. It works till the second one ends.
   */
  it('an agent that waits for the agents it started works until the last of them ends', async () => {
    const p = new Journal({ side: true, agentId: 'aP', start: '2026-10-31T14:34:44.000Z' });
    const c1 = p.call('Agent', { description: 'C1', subagent_type: 'general-purpose', prompt: 'x', run_in_background: true }, 'toolu_c1');
    const r1 = launched(p, 'toolu_c1', 'aC1', 'C1');
    const c2 = p.call('Agent', { description: 'C2', subagent_type: 'general-purpose', prompt: 'y', run_in_background: true }, 'toolu_c2');
    const r2 = launched(p, 'toolu_c2', 'aC2', 'C2');
    const wait = p.text('Both research agents are running in the background. I will wait for them.');
    const waitAt = p.tick(0);
    const k1 = new Journal({ side: true, agentId: 'aC1', start: '2026-10-31T14:35:46.000Z' });
    const k2 = new Journal({ side: true, agentId: 'aC2', start: '2026-10-31T14:36:03.000Z' });
    const dir = folder({
      aP: { lines: [p.userLine('задача'), c1.line, r1, c2.line, r2, wait] },
      aC1: { lines: [k1.userLine('C1'), k1.call('WebFetch', { url: 'https://example.com' }).line] },
      aC2: { lines: [k2.userLine('C2'), k2.call('WebSearch', { query: 'q' }).line] },
    });
    const pMeta = { agentType: 'general-purpose', description: 'P', toolUseId: 'toolu_p', requestShape: 'background', finished: true };
    card(dir, 'aP', pMeta, later(waitAt, 1_000));
    card(dir, 'aC1', { agentType: 'general-purpose', description: 'C1', toolUseId: 'toolu_c1', parentAgentId: 'aP', requestShape: 'background' }, later(waitAt, 0));
    card(dir, 'aC2', { agentType: 'general-purpose', description: 'C2', toolUseId: 'toolu_c2', parentAgentId: 'aP', requestShape: 'background' }, later(waitAt, 0));
    const list = agents(dir);
    list.called('toolu_p', { description: 'P', type: 'general-purpose', background: true, at: '2026-10-31T14:34:43.000Z' });
    list.answered('toolu_p', { id: 'aP', status: 'async_launched' }, false, '2026-10-31T14:34:44.000Z');
    await list.poll();
    const state = () => Object.fromEntries(list.list().map((x) => [x.id, x.state]));
    // its card says finished, but both of its agents work
    expect(state()).toEqual({ aP: 'running', aC1: 'running', aC2: 'running' });
    expect(list.list().find((x) => x.id === 'aP')).not.toHaveProperty('ended');
    expect(list.list().find((x) => x.id === 'aP')).not.toHaveProperty('result');

    // the first one ended: its card, its notification in the agent's journal; the agent woke, said it waits, stopped
    const end1 = later(waitAt, 133_000);
    card(dir, 'aC1', { agentType: 'general-purpose', description: 'C1', toolUseId: 'toolu_c1', parentAgentId: 'aP', requestShape: 'background', finished: true }, end1);
    p.tick(133_000);
    fs.appendFileSync(path.join(dir, 'agent-aP.jsonl'), `${noticeLine(p, { taskId: 'aC1', toolUseId: 'toolu_c1', status: 'completed', summary: 'Agent "C1" finished', result: 'итог C1' })}\n${p.text('C1 is done. Still waiting on C2.')}\n`);
    card(dir, 'aP', pMeta, later(p.tick(0), 500));
    await list.poll();
    expect(state()).toEqual({ aP: 'running', aC1: 'done', aC2: 'running' });
    expect(list.list().find((x) => x.id === 'aC1')).toMatchObject({ parent: 'aP', result: 'итог C1' });

    // the second one ended: the agent wrote its answer, the session got the notification of its end
    p.tick(480_000);
    const end2 = p.tick(0);
    card(dir, 'aC2', { agentType: 'general-purpose', description: 'C2', toolUseId: 'toolu_c2', parentAgentId: 'aP', requestShape: 'background', finished: true }, new Date(end2));
    fs.appendFileSync(path.join(dir, 'agent-aP.jsonl'), `${noticeLine(p, { taskId: 'aC2', toolUseId: 'toolu_c2', status: 'completed', summary: 'Agent "C2" finished' })}\n${p.text('# Отчёт P')}\n`);
    const final = p.tick(0);
    card(dir, 'aP', pMeta, later(final, 20));
    await list.poll();
    list.notified({ taskId: 'aP', status: 'completed', summary: 'Agent "P" finished', result: '# Отчёт P' }, later(final, 23).toISOString());
    expect(state()).toEqual({ aP: 'done', aC1: 'done', aC2: 'done' });
    expect(list.list().find((x) => x.id === 'aP')).toMatchObject({ result: '# Отчёт P', ended: later(final, 23).toISOString() });
  });

  it("a nested agent's end is told for its parents too; each keeps the time of its own end", async () => {
    const p = new Journal({ side: true, agentId: 'aP', start: '2026-10-31T10:00:00.000Z' });
    const k = new Journal({ side: true, agentId: 'aK', start: '2026-10-31T10:00:05.000Z' });
    const g = new Journal({ side: true, agentId: 'aG', start: '2026-10-31T10:00:10.000Z' });
    const dir = folder({ aP: { lines: [p.userLine('P'), p.text('жду')] }, aK: { lines: [k.userLine('K'), k.text('жду своего')] }, aG: { lines: [g.userLine('G')] } });
    // a foreground agent: the session got its answer; its agent and the agent of that one still work
    card(dir, 'aP', { agentType: 'Plan', description: 'P', toolUseId: 'toolu_p', finished: true }, new Date('2026-10-31T10:00:30.000Z'));
    card(dir, 'aK', { agentType: 'Explore', description: 'K', toolUseId: 'toolu_k', parentAgentId: 'aP', finished: true }, new Date('2026-10-31T10:00:30.000Z'));
    card(dir, 'aG', { agentType: 'Explore', description: 'G', toolUseId: 'toolu_g', parentAgentId: 'aK' }, new Date('2026-10-31T10:00:30.000Z'));
    const list = agents(dir);
    list.called('toolu_p', { description: 'P', type: 'Plan', background: false, at: '2026-10-31T09:59:59.000Z' });
    list.answered('toolu_p', { id: 'aP', status: 'completed', text: 'план' }, false, '2026-10-31T10:00:31.000Z');
    await list.poll();
    expect(list.list().map((x) => [x.id, x.state])).toEqual([['aP', 'running'], ['aK', 'running'], ['aG', 'running']]);
    list.takeOps();
    // only the deepest one changes: its parents change with it
    card(dir, 'aG', { agentType: 'Explore', description: 'G', toolUseId: 'toolu_g', parentAgentId: 'aK', finished: true }, new Date('2026-10-31T10:05:00.000Z'));
    await list.poll();
    const ops = list.takeOps();
    expect(Object.fromEntries(ops.map((o) => (o.op === 'agent' ? [o.agent.id, [o.agent.state, o.agent.ended]] : [])))).toEqual({
      aG: ['done', '2026-10-31T10:05:00.000Z'],
      aK: ['done', '2026-10-31T10:00:30.000Z'],
      aP: ['done', '2026-10-31T10:00:31.000Z'],
    });
    expect(list.list().find((x) => x.id === 'aP')?.result).toBe('план');
  });

  it("a foreground nested agent ends by its call's result in the parent's journal, though its card never said so", async () => {
    const p = new Journal({ side: true, agentId: 'aP', start: '2026-10-31T10:00:00.000Z' });
    const call = p.call('Agent', { description: 'F', subagent_type: 'Explore', prompt: 'x' }, 'toolu_f');
    const res = p.result('toolu_f', [{ type: 'text', text: 'итог F' }], { data: { status: 'completed', agentId: 'aF', content: [{ type: 'text', text: 'итог F' }], totalToolUseCount: 3 } });
    // a SendMessage result that names the agent is no end of it and does not take its call
    const send = p.call('SendMessage', { to: 'aF', message: 'ещё' }, 'toolu_send');
    const sent = p.result('toolu_send', 'sent', { data: { status: 'completed', agentId: 'aF' } });
    const f = new Journal({ side: true, agentId: 'aF', start: '2026-10-31T10:00:02.000Z' });
    const dir = folder({
      aP: { lines: [p.userLine('P'), call.line, res, send.line, sent], meta: { agentType: 'general-purpose', description: 'P', toolUseId: 'toolu_p', finished: true } },
      aF: { lines: [f.userLine('F')], meta: { agentType: 'Explore', description: 'F', toolUseId: 'toolu_f', parentAgentId: 'aP' } },
    });
    const list = agents(dir);
    await list.poll();
    const byId = Object.fromEntries(list.list().map((x) => [x.id, x]));
    expect(byId.aF).toMatchObject({ tool_use: 'toolu_f', state: 'done', result: 'итог F', steps: 3, ended: '2026-10-31T10:00:02.000Z' });
    expect(byId.aP.state).toBe('done');
  });

  it('a failure or a stop of the parent shows at once; an older end does not take the place of a newer one', async () => {
    const p = new Journal({ side: true, agentId: 'aP', start: '2026-10-31T10:00:00.000Z' });
    const k = new Journal({ side: true, agentId: 'aK', start: '2026-10-31T10:00:05.000Z' });
    const dir = folder({
      aP: { lines: [p.userLine('P')], meta: { agentType: 'general-purpose', description: 'P', toolUseId: 'toolu_p' } },
      aK: { lines: [k.userLine('K')], meta: { agentType: 'Explore', description: 'K', toolUseId: 'toolu_k', parentAgentId: 'aP' } },
    });
    const list = agents(dir);
    await list.poll();
    list.notified({ taskId: 'aP', status: 'failed', summary: 'Agent "P" failed' }, '2026-10-31T10:10:00.000Z');
    expect(list.list().find((x) => x.id === 'aP')).toMatchObject({ state: 'failed', ended: '2026-10-31T10:10:00.000Z' });
    // the same agent's earlier end, read later (a fork's copy of the conversation): the newer one stays
    list.notified({ taskId: 'aP', status: 'completed', summary: 'Agent "P" finished' }, '2026-10-31T10:01:00.000Z');
    expect(list.list().find((x) => x.id === 'aP')).toMatchObject({ state: 'failed', ended: '2026-10-31T10:10:00.000Z' });
    expect(list.list().find((x) => x.id === 'aK')?.state).toBe('running');
  });
});
