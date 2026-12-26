#!/usr/bin/env node
// A fake of Antigravity's `agy acp` (T-250) for the tests of the live session: ACP over stdio (JSON-RPC 2.0, one JSON
// per line), shaped as agy 1.5.14 answered live on 22.11 (acp-probe logs). Not `fake-agy.mjs` (its `models` and
// `--version` serve other tests).
//   agy acp …                  → the ACP server
//   agy --conversation <id> …  → «the terminal»: prints a line, waits ~FAKE_AGY_TUI_MS (default 300) and exits 0
// env FAKE_AGY_STATE — a folder where conversations are kept (`session/load` replays them); FAKE_AGY_LOG — a file each
// received message is appended to (JSON lines).
// What a prompt's text asks (its first word):
//   run: <cmd>   a `run_command` call (completed, output «out:<cmd>»), then «done»
//   edit: <f>    a `write_file` of <f> then an `edit_file` (diffs)
//   ask:         an `ask_question` («Which color?», Red / Blue) and the turn ends (agy without forms)
//   slow:        works until `session/cancel` (→ cancelled) or a second prompt (the first ends at once, end_turn)
//   fail:        the prompt's answer is a JSON-RPC error of the quota
//   batch:       agy 1.6: failed command, sibling read, then end_turn (optional recovery)
//   perm:        asks `session/request_permission` and goes on with the answer's option in its text
//   think:       a thought, then the text
//   bg:          the turn ends; ~100 ms later a turn of agy's own: a text and a usage_update (a subagent's report)
//   bgcmd:       a `run_command` stays `in_progress` past end_turn; ~200 ms later it completes, thinks, runs a tool, then answers
//   bgstay:      a `run_command` stays `in_progress` past end_turn and does NOT finish on its own (for restart/rejoin tests)
//   bgdaemon:    a `run_command` with IsDaemon=true stays `in_progress` past end_turn
//   bgsub:       an `invoke_subagent` stays `in_progress` past end_turn; ~200 ms later it completes and answers
//   livesub: [ms] an `invoke_subagent` as agy 1.5.14 does it (live 23.11): its call `completed` at once with nothing in
//                it, the subagent's files in `<--gemini-dir>/<--app-data-dir>/brain/` (subagents.ts) — a step, its
//                report after ~ms (default 400), then a turn of agy's own with the answer; `livesub: hang` — no report
//   bgtimer:     a `schedule` stays `in_progress` past end_turn
//   bgchain:     bg command completes → self-turn starts a second bg command and replies → second completes and answers
//   anything else → «ok: <text>»
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const argOf = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : '';
};
/** agy's data folder of the conversations (`--gemini-dir` + `--app-data-dir`): where subagents' files go; '' — none given */
const brainDir = () => {
  const g = argv.indexOf('--gemini-dir');
  const a = argv.indexOf('--app-data-dir');
  return g >= 0 && argv[g + 1] ? path.join(argv[g + 1], a >= 0 && argv[a + 1] ? argv[a + 1] : 'antigravity-cli', 'brain') : '';
};
const stateDir = argOf('--state') || process.env.FAKE_AGY_STATE || '';
const logFile = argOf('--log') || process.env.FAKE_AGY_LOG || '';

if (argv[0] !== 'acp') {
  const i = argv.indexOf('--conversation');
  process.stdout.write(`FAKE TUI ${i >= 0 ? argv[i + 1] : ''}\r\n`);
  setTimeout(() => process.exit(0), Number(process.env.FAKE_AGY_TUI_MS || 300));
} else {
  acp();
}

function acp() {
  const sessions = new Map(); // id → { history: [update], cwd }
  const turns = new Map(); // session → { id, cancelled, resolveWait }
  let nextId = 1;
  const waiting = new Map();

  const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const note = (sessionId, update) => {
    const s = sessions.get(sessionId);
    if (s) s.history.push(update);
    send({ method: 'session/update', params: { sessionId, update } });
    save(sessionId);
  };
  const file = (id) => (stateDir ? path.join(stateDir, `${id}.json`) : '');
  const save = (id) => {
    const f = file(id);
    const s = sessions.get(id);
    if (!f || !s) return;
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(f, JSON.stringify(s));
  };
  const load = (id) => {
    if (sessions.has(id)) return sessions.get(id);
    const f = file(id);
    if (!f || !fs.existsSync(f)) return null;
    const s = JSON.parse(fs.readFileSync(f, 'utf8'));
    sessions.set(id, s);
    return s;
  };
  const modelsEnv = argOf('--models') || process.env.FAKE_AGY_MODELS || '';
  const allowedIds = modelsEnv ? modelsEnv.split(',').map((x) => x.trim()).filter(Boolean) : null;
  const splitId = (id) => {
    const m2 = /^(.*)-(low|medium|high|xhigh)$/.exec(id);
    return m2 ? { model: m2[1], level: m2[2] } : { model: id, level: 'high' };
  };
  const config = (s) => [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: allowedIds
        ? [...new Set(allowedIds.map((id) => splitId(id).model))].map((value) => ({ value, name: value }))
        : [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }],
    },
    { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: s.level, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: s.mode ?? 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
  ];
  const sessionResult = (id, s) => ({
    sessionId: id,
    models: {
      availableModels: allowedIds
        ? allowedIds.map((modelId) => ({ modelId, name: modelId }))
        : [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' }, { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' }, { modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }],
      currentModelId: `${s.model}-${s.level}`,
    },
    configOptions: config(s),
  });
  const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 170 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const text = (sid, t) => note(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });

  async function prompt(m) {
    const sid = m.params?.sessionId;
    const s = load(sid);
    if (!s) return send({ id: m.id, error: { code: -32602, message: `session not found: ${sid}` } });
    const parts = Array.isArray(m.params?.prompt) ? m.params.prompt : [];
    const words = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    const own = words.replace(/<qed-context>[\s\S]*?<\/qed-context>/g, '').trim();
    for (const p of parts) s.history.push({ sessionUpdate: 'user_message_chunk', content: p.type === 'image' ? { type: 'image', mimeType: p.mimeType, data: '' } : p });
    save(sid);
    const was = turns.get(sid);
    if (was) {
      // a prompt into the turn under way: the first one ends at once, the turn goes on with this one
      turns.delete(sid);
      send({ id: was.id, result: { stopReason: 'end_turn' } });
      was.wake?.('steered');
    }
    const turn = { id: m.id, cancelled: false, wake: null };
    turns.set(sid, turn);
    const end = (result) => {
      if (turns.get(sid) !== turn) return;
      turns.delete(sid);
      send({ id: m.id, result });
    };
    await sleep(5);
    if (turns.get(sid) !== turn) return;
    if (turn.cancelled) return end({ stopReason: 'cancelled', usage });
    if (own.startsWith('fail:')) {
      turns.delete(sid);
      return send({ id: m.id, error: { code: -32603, message: 'You have exhausted your quota on this model.', data: { status: 'RESOURCE_EXHAUSTED' } } });
    }
    if (own.startsWith('fail503:')) {
      turns.delete(sid);
      return send({
        id: m.id,
        error: { code: -32603, message: 'UNAVAILABLE (code 503): No capacity available for model gemini-4-neon-high', data: { status: 'UNAVAILABLE' } },
      });
    }
    if (own.startsWith('slow:')) {
      const why = await new Promise((r) => {
        turn.wake = r;
      });
      if (why === 'cancel') return end({ stopReason: 'cancelled', usage });
      return;
    }
    if (own.startsWith('batch:')) {
      const call = 'call_' + randomUUID();
      const recover = own === 'batch: recover';
      if (own === 'batch: cancelled') text(sid, 'Проверяю файлы.');
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'run_command', kind: 'execute', status: 'in_progress' });
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, status: own === 'batch: cancelled' ? 'cancelled' : 'failed' });
      note(sid, { sessionUpdate: 'tool_call', toolCallId: 'call_' + randomUUID(), name: 'read_file', kind: 'read',
        status: recover ? 'completed' : 'failed', rawOutput: { output: recover ? 'content' : 'Step was canceled' } });
      if (recover) text(sid, 'Файл прочитан.');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('think:')) note(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it.\n\n' } });
    if (own.startsWith('run:')) {
      const cmd = own.slice(4).trim();
      const call = `call_${randomUUID().slice(0, 8)}`;
      const args = { CommandLine: cmd, WaitMsBeforeAsync: 5000, toolSummary: 'run it' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'run_command', args, status: 'in_progress', kind: 'execute', title: cmd, rawInput: args });
      await sleep(5);
      const out = `Created At: x\nCompleted At: y\nCommand exited with code 0.\n\nCommand output:\nout:${cmd}`;
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'run_command', args, status: 'completed', kind: 'execute', title: cmd, rawInput: args, rawOutput: { output: out, exit_code: 0 }, content: [{ type: 'content', content: { type: 'text', text: out } }] });
      text(sid, 'done');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('edit:')) {
      const f = own.slice(5).trim();
      const p = `/${f.replace(/\\/g, '/')}`;
      const w = `call_w${randomUUID().slice(0, 6)}`;
      note(sid, { sessionUpdate: 'tool_call', toolCallId: w, name: 'write_file', args: { Content: 'hi', Path: f }, status: 'in_progress', kind: 'edit', title: 'File', locations: [{ path: f }], rawInput: { Content: 'hi', Path: f } });
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, name: 'write_file', status: 'completed', kind: 'edit', locations: [{ path: p }], rawOutput: {}, content: [{ type: 'diff', path: p, newText: 'hi' }] });
      const e = `call_e${randomUUID().slice(0, 6)}`;
      note(sid, { sessionUpdate: 'tool_call', toolCallId: e, name: 'edit_file', args: { Path: f, Target: 'hi', Replacement: 'hi there' }, status: 'in_progress', kind: 'edit', title: 'File', rawInput: { Path: f, Target: 'hi', Replacement: 'hi there' } });
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: e, name: 'edit_file', status: 'completed', kind: 'edit', locations: [{ path: p }], rawOutput: {}, content: [{ type: 'diff', path: p, newText: 'hi there', oldText: 'hi' }] });
      text(sid, 'edited');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('ask:')) {
      const call = `call_a${randomUUID().slice(0, 6)}`;
      const args = { questions: [{ is_multi_select: false, options: ['(Recommended) Red', 'Blue'], question: 'Which color?' }] };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'ask_question', args, status: 'in_progress', kind: 'other', title: 'Run ask_question', rawInput: args });
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'ask_question', args, status: 'pending', kind: 'other', title: 'Run ask_question', rawInput: args });
      text(sid, '\nWhich color?\n- [1] (Recommended) Red\n- [2] Blue\n');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('perm:')) {
      const kind = own.slice(5).trim();
      const id = String(nextId++);
      const toolCall =
        kind === 'read'
          ? { toolCallId: 'call_p', name: 'read_file', kind: 'read', status: 'pending' }
          : kind === 'git'
            ? { toolCallId: 'call_p', name: 'run_command', kind: 'execute', args: { CommandLine: 'git status -s; echo ---DIFF---; git diff --stat HEAD' }, status: 'pending' }
            : kind === 'write'
              ? { toolCallId: 'call_p', name: 'run_command', kind: 'execute', args: { CommandLine: 'rm -rf src' }, status: 'pending' }
              : { toolCallId: 'call_p', name: 'run_command', status: 'pending' };
      const options =
        kind === 'read' || kind === 'git' || kind === 'write'
          ? [
              { optionId: 'allow_always', name: 'Always', kind: 'allow_always' },
              { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject_always', name: 'Never', kind: 'reject_always' },
              { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
            ]
          : [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ];
      const answer = await new Promise((r) => {
        waiting.set(id, r);
        send({ id, method: 'session/request_permission', params: { sessionId: sid, toolCall, options } });
      });
      text(sid, `permission:${answer?.result?.outcome?.optionId ?? 'none'}`);
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('bg:')) {
      // a subagent in the background: the turn ends at once, agy reports its answer later in a turn of its own
      text(sid, 'жду субагента');
      end({ stopReason: 'end_turn', usage });
      setTimeout(() => {
        text(sid, 'субагент ответил');
        note(sid, { sessionUpdate: 'usage_update', used: 100, size: 1048576 });
      }, 100);
      return;
    }
    if (own.startsWith('bgcmd:')) {
      const cmd = own.slice(6).trim() || 'python transcribe.py';
      const call = `call_bg_${randomUUID().slice(0, 8)}`;
      const args = { CommandLine: cmd, WaitMsBeforeAsync: 10000, toolSummary: 'Transcribe audio' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'run_command', args, status: 'in_progress', kind: 'execute', title: cmd, rawInput: args });
      text(sid, 'Расшифровываю запись на видеокарте.');
      note(sid, { sessionUpdate: 'usage_update', used: 100, size: 1048576 });
      end({ stopReason: 'end_turn', usage });
      setTimeout(async () => {
        const out = `Command exited with code 0.\n\nCommand output:\n02:14:30`;
        note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'run_command', args, status: 'completed', kind: 'execute', title: cmd, rawInput: args, rawOutput: { output: out, exit_code: 0 }, content: [{ type: 'content', content: { type: 'text', text: out } }] });
        await sleep(120);
        note(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Found timestamp 02:14:30.' } });
        await sleep(120);
        text(sid, 'Таймкод: 02:14:30.\nТебе: посмотреть этот отрывок?');
        note(sid, { sessionUpdate: 'usage_update', used: 120, size: 1048576 });
      }, 200);
      return;
    }
    if (own.startsWith('bgstay:')) {
      const cmd = own.slice(7).trim() || 'python transcribe.py';
      const call = `call_stay_${randomUUID().slice(0, 8)}`;
      const args = { CommandLine: cmd, WaitMsBeforeAsync: 10000, toolSummary: 'Long job' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'run_command', args, status: 'in_progress', kind: 'execute', title: cmd, rawInput: args });
      text(sid, 'Запустил долгую задачу в фоне.');
      note(sid, { sessionUpdate: 'usage_update', used: 100, size: 1048576 });
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('bgdaemon:')) {
      const cmd = own.slice(9).trim() || 'node server.js';
      const call = `call_d_${randomUUID().slice(0, 8)}`;
      const args = { CommandLine: cmd, WaitMsBeforeAsync: 500, IsDaemon: true, toolSummary: 'Dev server' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'run_command', args, status: 'in_progress', kind: 'execute', title: cmd, rawInput: args });
      text(sid, 'Сервер поднят.\nТебе: проверь в браузере.');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('bgsub:')) {
      const call = `call_sub_${randomUUID().slice(0, 8)}`;
      const args = { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Найди все тесты' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'invoke_subagent', args, status: 'in_progress', kind: 'other', title: 'invoke_subagent', rawInput: args });
      text(sid, 'Отправил субагента искать тесты.');
      end({ stopReason: 'end_turn', usage });
      setTimeout(() => {
        note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'invoke_subagent', args, status: 'completed', kind: 'other', title: 'invoke_subagent', rawInput: args, content: [{ type: 'content', content: { type: 'text', text: 'нашёл 12 тестов' } }] });
        text(sid, 'Субагент нашёл 12 тестов.');
        note(sid, { sessionUpdate: 'usage_update', used: 120, size: 1048576 });
      }, 200);
      return;
    }
    if (own.startsWith('livesub:')) {
      const word = own.slice(8).trim();
      const hang = word === 'hang';
      const after = Number(word) > 0 ? Number(word) : 400;
      const call = `call_${Date.now()}${Math.floor(Math.random() * 1000)}`;
      const child = randomUUID();
      const args = { Prompt: 'Найди все тесты\nи посчитай их', Role: 'Test Finder', TypeName: 'self' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'invoke_subagent', args, status: 'in_progress', kind: 'other', title: 'Run invoke_subagent', rawInput: args });
      const brain = brainDir();
      const sys = (c) => path.join(brain, c, '.system_generated');
      const iso = () => new Date().toISOString();
      const put = (f, o) => {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, JSON.stringify(o));
      };
      const step = (o) => {
        const f = path.join(sys(child), 'logs', 'transcript.jsonl');
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.appendFileSync(f, `${JSON.stringify({ created_at: iso(), status: 'DONE', ...o })}\n`);
      };
      if (brain) {
        put(path.join(sys(sid), 'subagents', `${child}.json`), { conversationId: child, subagentDescriptor: { typeName: 'self', role: 'Test Finder' }, state: 'SUBAGENT_STATE_ALIVE', spawnStepIndex: 2 });
        put(path.join(sys(child), 'messages', `${randomUUID()}.json`), { id: randomUUID(), recipient: child, sender: sid, timestamp: iso(), content: args.Prompt, sourceMetadata: { tool: { conversationId: sid, stepIndex: 2, toolCall: { id: call, name: 'invoke_subagent' } } } });
        step({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso()} sender=${sid} priority=MESSAGE_PRIORITY_HIGH content=${args.Prompt}\n</SYSTEM_MESSAGE>` });
        step({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify('npx vitest list'), WaitMsBeforeAsync: '5000' } }] });
      }
      await sleep(15);
      note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'invoke_subagent', args, status: 'completed', kind: 'other', title: 'Run invoke_subagent', rawInput: args });
      text(sid, 'Запустил субагента.');
      note(sid, { sessionUpdate: 'usage_update', used: 100, size: 1048576 });
      end({ stopReason: 'end_turn', usage });
      if (!brain) return;
      setTimeout(async () => {
        step({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: 'Command exited with code 0.\n\nCommand output:\n12 tests' });
        if (hang) return;
        step({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'send_message', args: { Message: JSON.stringify('нашёл 12 тестов'), Recipient: JSON.stringify(sid) } }] });
        put(path.join(sys(sid), 'messages', `${randomUUID()}.json`), { id: randomUUID(), recipient: sid, sender: child, timestamp: iso(), content: 'нашёл 12 тестов', sourceMetadata: { tool: { conversationId: child, stepIndex: 3, toolCall: { id: 'call_send', name: 'send_message' } } } });
        step({ step_index: 4, source: 'MODEL', type: 'GENERIC', content: `Message sent to "${sid}".` });
        step({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Ответ отправлен.' });
        await sleep(150);
        note(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'The subagent reported.' } });
        await sleep(100);
        text(sid, 'Субагент нашёл 12 тестов.');
        note(sid, { sessionUpdate: 'usage_update', used: 120, size: 1048576 });
      }, after);
      return;
    }
    if (own.startsWith('bgtimer:')) {
      const call = `call_tm_${randomUUID().slice(0, 8)}`;
      const args = { DurationSeconds: 60, Prompt: 'Проверь сборку' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call, name: 'schedule', args, status: 'in_progress', kind: 'other', title: 'schedule', rawInput: args });
      text(sid, 'Поставил таймер на минуту.');
      return end({ stopReason: 'end_turn', usage });
    }
    if (own.startsWith('bgchain:')) {
      const call1 = `call_c1_${randomUUID().slice(0, 6)}`;
      const args1 = { CommandLine: 'npm test', WaitMsBeforeAsync: 5000, toolSummary: 'Tests' };
      note(sid, { sessionUpdate: 'tool_call', toolCallId: call1, name: 'run_command', args: args1, status: 'in_progress', kind: 'execute', title: 'npm test', rawInput: args1 });
      text(sid, 'Гоняю тесты.');
      end({ stopReason: 'end_turn', usage });
      setTimeout(async () => {
        note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call1, name: 'run_command', args: args1, status: 'completed', kind: 'execute', title: 'npm test', rawInput: args1, rawOutput: { output: 'ok', exit_code: 0 } });
        const call2 = `call_c2_${randomUUID().slice(0, 6)}`;
        const args2 = { CommandLine: 'qed done T-1', WaitMsBeforeAsync: 5000, toolSummary: 'Release' };
        note(sid, { sessionUpdate: 'tool_call', toolCallId: call2, name: 'run_command', args: args2, status: 'in_progress', kind: 'execute', title: 'qed done T-1', rawInput: args2 });
        text(sid, 'Запустил выкладку.');
        note(sid, { sessionUpdate: 'usage_update', used: 110, size: 1048576 });
        await sleep(300);
        note(sid, { sessionUpdate: 'tool_call_update', toolCallId: call2, name: 'run_command', args: args2, status: 'completed', kind: 'execute', title: 'qed done T-1', rawInput: args2, rawOutput: { output: 'released', exit_code: 0 } });
        text(sid, 'Выкладка прошла.\nТебе: проверь прод.');
        note(sid, { sessionUpdate: 'usage_update', used: 130, size: 1048576 });
      }, 150);
      return;
    }
    if (own) text(sid, `ok: ${own}`);
    end({ stopReason: 'end_turn', usage });
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(m)}\n`);
      handle(m);
    }
  });
  process.stdin.on('end', () => process.exit(0));

  function handle(m) {
    if (!m.method && m.id !== undefined && waiting.has(String(m.id))) {
      const w = waiting.get(String(m.id));
      waiting.delete(String(m.id));
      w(m);
      return;
    }
    const p = m.params ?? {};
    switch (m.method) {
      case 'initialize':
        return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.14' } } });
      case 'authenticate':
        return send({ id: m.id, result: {} });
      case 'session/new': {
        const id = randomUUID();
        const def = allowedIds?.[0] ? splitId(allowedIds[0]) : { model: 'gemini-4-neon', level: 'high' };
        const s = { history: [], cwd: p.cwd, model: def.model, level: def.level, system: p._meta?.antigravity?.systemPrompt?.append ?? '' };
        sessions.set(id, s);
        save(id);
        send({ id: m.id, result: sessionResult(id, s) });
        send({ method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact the conversation now.' }, { name: 'qed-task', description: 'QED task' }] } } });
        return;
      }
      case 'session/load': {
        const s = load(p.sessionId);
        if (!s) return send({ id: m.id, error: { code: -32602, message: `conversation not found: ${p.sessionId}` } });
        for (const u of s.history) send({ method: 'session/update', params: { sessionId: p.sessionId, update: u } });
        return send({ id: m.id, result: sessionResult(p.sessionId, s) });
      }
      case 'session/resume': {
        const s = load(p.sessionId);
        if (!s) return send({ id: m.id, error: { code: -32602, message: 'not found' } });
        return send({ id: m.id, result: sessionResult(p.sessionId, s) });
      }
      case 'session/close':
        if (stateDir && p.sessionId && fs.existsSync(file(p.sessionId))) sessions.delete(p.sessionId);
        return send({ id: m.id, result: {} });
      case 'session/list':
        return send({ id: m.id, result: { sessions: [...sessions.keys()].map((id) => ({ sessionId: id, cwd: sessions.get(id).cwd, title: 'x' })) } });
      case 'session/set_model': {
        // a whole id of the list: the family and the level at once (agy 1.5.14 answers `{}` and tells the options)
        const s = load(p.sessionId);
        const m2 = /^(.*)-(low|medium|high|xhigh)$/.exec(String(p.modelId ?? ''));
        if (!s || !m2 || (allowedIds && !allowedIds.includes(String(p.modelId)))) return send({ id: m.id, error: { code: -32602, message: `unknown model ${p.modelId}` } });
        s.model = m2[1];
        s.level = m2[2];
        save(p.sessionId);
        send({ id: m.id, result: {} });
        send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: config(s) } } });
        return;
      }
      case 'session/set_config_option': {
        const s = load(p.sessionId);
        if (!s) return send({ id: m.id, error: { code: -32602, message: 'not found' } });
        if (p.configId === 'model') {
          if (allowedIds && !allowedIds.some((id) => id === p.value || id.startsWith(`${p.value}-`))) {
            return send({ id: m.id, error: { code: -32602, message: `model unavailable: ${p.value}` } });
          }
          s.model = p.value;
        }
        if (p.configId === 'thought_level') {
          if (allowedIds && !allowedIds.includes(`${s.model}-${p.value}`)) {
            return send({ id: m.id, error: { code: -32602, message: `level unavailable: ${s.model}-${p.value}` } });
          }
          s.level = p.value;
        }
        if (p.configId === 'mode') s.mode = p.value;
        save(p.sessionId);
        send({ id: m.id, result: { configOptions: config(s) } });
        send({ method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: config(s) } } });
        return;
      }
      case 'session/prompt':
        void prompt(m);
        return;
      case 'session/cancel': {
        const t = turns.get(p.sessionId);
        if (t) {
          t.cancelled = true;
          t.wake?.('cancel');
        }
        return;
      }
      default:
        if (m.id !== undefined && m.method) send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
    }
  }
}
