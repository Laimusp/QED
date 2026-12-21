import { describe, expect, it, vi } from 'vitest';
import { CHAT_SEND_MAX } from '../../shared/api.js';
import { DONE_MARKER_RE } from '../../shared/schema.js';
import {
  ASK_GONE,
  AskBook,
  ChatRefusal,
  PERMISSION_DENY_DEFAULT,
  PERMISSION_WAITS,
  PLAN_REJECT_DEFAULT,
  PlanDecisions,
  askItem,
  heldAskLine,
  parseAskInput,
  parsePermissionInput,
  parsePlanPermission,
  permissionModeOf,
  planApprovedBody,
  planRejectedBody,
  type AskInput,
  type HookAnswer,
} from './asks.js';

const QUESTIONS = [
  { question: 'Какой цвет?', header: 'Цвет', options: [{ label: 'синий', description: 'как море' }, { label: 'красный', description: '' }], multiSelect: false },
  { question: 'Что ещё?', header: 'Ещё', options: [{ label: 'ничего', description: '' }], multiSelect: true },
];

function input(tool: string, extra: Record<string, unknown> = {}): unknown {
  return {
    session_id: 'cc-1',
    transcript_path: 'C:\\x\\cc-1.jsonl',
    hook_event_name: 'PreToolUse',
    permission_mode: 'plan',
    tool_name: tool,
    tool_input: tool === 'AskUserQuestion' ? { questions: QUESTIONS } : { plan: '## План\n1. Сделать', planFilePath: 'C:\\plans\\p.md' },
    tool_use_id: 'toolu_01',
    ...extra,
  };
}

function hold(book: AskBook, tool = 'AskUserQuestion', session = 's1'): { id: string; got: HookAnswer[] } {
  const got: HookAnswer[] = [];
  const a = parseAskInput(input(tool)) as AskInput;
  const held = book.hold(session, a, (b) => got.push(b));
  return { id: held.id, got };
}

function refusal(fn: () => unknown): ChatRefusal {
  try {
    fn();
  } catch (e) {
    if (e instanceof ChatRefusal) return e;
    throw e;
  }
  throw new Error('не отказал');
}

describe('PreToolUse input of a held call', () => {
  it('AskUserQuestion and ExitPlanMode are held; another tool or a call without an id is not', () => {
    expect(parseAskInput(input('AskUserQuestion'))).toMatchObject({ kind: 'question', toolUseId: 'toolu_01', sessionId: 'cc-1', transcriptPath: 'C:\\x\\cc-1.jsonl' });
    expect(parseAskInput(input('ExitPlanMode'))).toMatchObject({ kind: 'plan', toolUseId: 'toolu_01' });
    expect(parseAskInput(input('Bash'))).toBeNull();
    expect(parseAskInput(input('toString'))).toBeNull();
    expect(parseAskInput(input('AskUserQuestion', { tool_use_id: undefined }))).toBeNull();
    expect(parseAskInput(input('AskUserQuestion', { tool_use_id: '../x' }))).toBeNull();
    expect(parseAskInput([1])).toBeNull();
    expect(parseAskInput(input('AskUserQuestion', { agent_id: 'a1' }))?.agentId).toBe('a1');
  });

  it('the item until the journal brings its own: the questions / the plan of the input', () => {
    const q = askItem(parseAskInput(input('AskUserQuestion'))!, '2026-10-24T10:00:00.000Z');
    expect(q).toEqual({ kind: 'question', id: 'toolu_01', at: '2026-10-24T10:00:00.000Z', questions: QUESTIONS });
    const p = askItem(parseAskInput(input('ExitPlanMode'))!, 't');
    expect(p).toEqual({ kind: 'plan', id: 'toolu_01', at: 't', plan: '## План\n1. Сделать' });
    // malformed questions are skipped, not fatal
    const bad = askItem(parseAskInput(input('AskUserQuestion', { tool_input: { questions: [1, { question: '' }, { question: 'Да?', options: [{ label: 'да' }, 5] }] } }))!, 't');
    expect(bad).toMatchObject({ questions: [{ question: 'Да?', header: '', options: [{ label: 'да', description: '' }], multiSelect: false }] });
  });
});

describe('AskBook: the first answer counts', () => {
  it('a question: allow + updatedInput with the answers; a second answer → 409 «уже ответили»', () => {
    const book = new AskBook();
    const { id, got } = hold(book);
    const r = book.answer('s1', { ask: id, answers: { 'Какой цвет?': 'синий', 'Что ещё?': ' ничего ' } });
    expect(r.outcome).toEqual({ kind: 'question', answers: { 'Какой цвет?': 'синий', 'Что ещё?': 'ничего' } });
    expect(got).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { questions: QUESTIONS, answers: { 'Какой цвет?': 'синий', 'Что ещё?': 'ничего' } },
        },
      },
    ]);
    const again = refusal(() => book.answer('s1', { ask: id, answers: { 'Какой цвет?': 'красный', 'Что ещё?': 'x' } }));
    expect(again.status).toBe(409);
    expect(again.message).toBe('на этот вопрос уже ответили');
    expect(got).toHaveLength(1);
    expect(book.size()).toBe(0);
  });

  it('the plan, approved or sent back: its PreToolUse gets {} (the decision goes to the PermissionRequest after it)', () => {
    const book = new AskBook();
    const a = hold(book, 'ExitPlanMode');
    expect(book.answer('s1', { ask: a.id, approve: true }).outcome).toEqual({ kind: 'plan', outcome: 'approved' });
    expect(a.got).toEqual([{}]);
    expect(refusal(() => book.answer('s1', { ask: a.id, approve: false })).message).toBe('план уже утвердили');
    const b = hold(book, 'ExitPlanMode');
    expect(book.answer('s1', { ask: b.id, approve: false, feedback: '  без миграции  ' }).outcome).toEqual({ kind: 'plan', outcome: 'rejected', feedback: 'без миграции' });
    expect(b.got).toEqual([{}]);
    expect(refusal(() => book.answer('s1', { ask: b.id, approve: true })).message).toBe('план уже вернули на доработку');
    const c = hold(book, 'ExitPlanMode');
    expect(book.answer('s1', { ask: c.id, approve: false, feedback: '   ' }).outcome).toEqual({ kind: 'plan', outcome: 'rejected' });
  });

  it('the plan’s PermissionRequest: allow + its input + the mode before the plan; deny with exactly the words', () => {
    const input = { plan: '## План', planFilePath: 'C:\\plans\\p.md' };
    expect(planApprovedBody(input, 'bypassPermissions')).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] } },
    });
    // the mode unknown: Claude Code picks one
    expect(planApprovedBody(input, undefined)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: input } } });
    expect(planRejectedBody('  без миграции ')).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'без миграции' } } });
    expect(planRejectedBody('')).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: PLAN_REJECT_DEFAULT } } });
  });

  it('PlanDecisions: one decision per session, taken once, gone after its time or when forgotten', () => {
    vi.useFakeTimers();
    try {
      const plans = new PlanDecisions(60_000);
      expect(plans.take('s1')).toBeNull();
      plans.arm('s1', true);
      expect(plans.take('s2')).toBeNull();
      expect(plans.take('s1')).toEqual({ approve: true, feedback: '' });
      expect(plans.take('s1')).toBeNull();
      plans.arm('s1', false, 'иначе');
      expect(plans.take('s1')).toEqual({ approve: false, feedback: 'иначе' });
      plans.arm('s1', true);
      vi.advanceTimersByTime(60_001);
      expect(plans.take('s1')).toBeNull();
      plans.arm('s1', true);
      plans.forget('s1');
      expect(plans.take('s1')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a body of the plan’s PermissionRequest is no call to hold; it is read as one', () => {
    const perm = { session_id: 'cc-1', transcript_path: 't.jsonl', permission_mode: 'plan', hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: '## План' } };
    expect(parseAskInput({ ...perm, tool_use_id: 'toolu_x' })).toBeNull();
    expect(parsePlanPermission(perm)).toEqual({ sessionId: 'cc-1', input: { plan: '## План' }, transcriptPath: 't.jsonl', permissionMode: 'plan' });
    expect(parsePlanPermission({ ...perm, tool_name: 'AskUserQuestion' })).toBeNull();
    expect(parsePlanPermission({ ...perm, hook_event_name: 'PreToolUse' })).toBeNull();
    expect(parsePlanPermission([1])).toBeNull();
    expect(parseAskInput(input('ExitPlanMode'))?.permissionMode).toBe('plan');
    expect(permissionModeOf({ permission_mode: 'bypassPermissions' })).toBe('bypassPermissions');
    expect(permissionModeOf({ permission_mode: 'by pass' })).toBeUndefined();
    expect(permissionModeOf(null)).toBeUndefined();
  });

  it('terminal: true → {} (Claude Code shows its window); a later answer is told to go there', () => {
    const book = new AskBook();
    const { id, got } = hold(book);
    expect(book.answer('s1', { ask: id, terminal: true }).outcome).toEqual({ kind: 'let-go' });
    expect(got).toEqual([{}]);
    expect(refusal(() => book.answer('s1', { ask: id, answers: { 'Какой цвет?': 'синий', 'Что ещё?': 'x' } })).message).toMatch(/терминал/);
  });

  it('a request Claude Code dropped, a call let go, an unknown id, another session’s id → 409 «закрыт»', () => {
    const book = new AskBook();
    const a = hold(book);
    expect(book.drop(a.id)?.toolUseId).toBe('toolu_01');
    expect(a.got).toEqual([]); // nothing to answer: the request is gone
    expect(refusal(() => book.answer('s1', { ask: a.id, answers: {} })).message).toBe(ASK_GONE.question);
    const b = hold(book, 'ExitPlanMode');
    book.letGo(b.id);
    expect(b.got).toEqual([{}]);
    const late = refusal(() => book.answer('s1', { ask: b.id, approve: true }));
    expect(late.status).toBe(409);
    expect(late.message).toBe(ASK_GONE.plan);
    expect(refusal(() => book.answer('s1', { ask: 'nope', approve: true })).status).toBe(409);
    const c = hold(book, 'AskUserQuestion', 's2');
    expect(refusal(() => book.answer('s1', { ask: c.id, answers: { 'Какой цвет?': 'синий', 'Что ещё?': 'x' } })).message).toBe(ASK_GONE.question);
    expect(c.got).toEqual([]);
    book.letGoAll();
    expect(c.got).toEqual([{}]);
  });

  it('not an answer to this call → 400, and the call stays held', () => {
    const book = new AskBook();
    const q = hold(book);
    for (const body of [
      null,
      [1],
      { answers: { 'Какой цвет?': 'синий' } },
      { ask: q.id },
      { ask: q.id, answers: 'синий' },
      { ask: q.id, answers: { 'Какой цвет?': 'синий' } },
      { ask: q.id, answers: { 'Какой цвет?': 'синий', 'Что ещё?': '  ' } },
      { ask: q.id, answers: { 'Какой цвет?': 'синий', 'Что ещё?': 'x', 'Чужой?': 'y' } },
      { ask: q.id, answers: { 'Какой цвет?': 5, 'Что ещё?': 'x' } },
      { ask: q.id, answers: { 'Какой цвет?': 'x'.repeat(CHAT_SEND_MAX + 1), 'Что ещё?': 'x' } },
      { ask: q.id, terminal: 'да' },
    ]) {
      const e = refusal(() => book.answer('s1', body));
      expect(e.status, JSON.stringify(body)?.slice(0, 80)).toBe(400);
      expect(e.message).not.toMatch(DONE_MARKER_RE);
    }
    const p = hold(book, 'ExitPlanMode');
    for (const body of [{ ask: p.id }, { ask: p.id, approve: 'да' }, { ask: p.id, approve: false, feedback: 5 }]) expect(refusal(() => book.answer('s1', body)).status).toBe(400);
    expect(book.size()).toBe(2);
    expect(q.got).toEqual([]);
    expect(p.got).toEqual([]);
  });

  it('respond throwing (the request is gone) does not break the book', () => {
    const book = new AskBook();
    const a = book.hold('s1', parseAskInput(input('ExitPlanMode'))!, () => {
      throw new Error('socket closed');
    });
    expect(book.answer('s1', { ask: a.id, approve: true }).outcome).toEqual({ kind: 'plan', outcome: 'approved' });
    expect(book.size()).toBe(0);
  });
});

describe('PermissionRequest of a tool (T-095)', () => {
  const perm = (tool: string, extra: Record<string, unknown> = {}) => ({
    session_id: 'cc-1',
    transcript_path: 'C:\\x\\cc-1.jsonl',
    permission_mode: 'default',
    hook_event_name: 'PermissionRequest',
    tool_name: tool,
    tool_input: { command: 'rm -rf build', description: 'Remove the build folder' },
    ...extra,
  });

  it('any tool but the plan and the question is held, under an id of its own; another event is not', () => {
    const a = parsePermissionInput(perm('Bash'))!;
    expect(a).toMatchObject({ kind: 'permission', tool: 'Bash', sessionId: 'cc-1', transcriptPath: 'C:\\x\\cc-1.jsonl', permissionMode: 'default', input: { command: 'rm -rf build' } });
    expect(a.toolUseId).toMatch(/^perm:[0-9a-f-]{36}$/);
    expect(parsePermissionInput(perm('Bash')).toolUseId).not.toBe(a.toolUseId);
    expect(parsePermissionInput(perm('mcp__codex__codex', { agent_id: 'a1' }))).toMatchObject({ kind: 'permission', tool: 'mcp__codex__codex', agentId: 'a1' });
    // the plan has its own path, the question's window is the question itself
    expect(parsePermissionInput(perm('ExitPlanMode'))).toBeNull();
    expect(parsePermissionInput(perm('AskUserQuestion'))).toBeNull();
    expect(parsePermissionInput({ ...perm('Bash'), hook_event_name: 'PreToolUse' })).toBeNull();
    expect(parsePermissionInput({ ...perm('Bash'), tool_name: 'a b' })).toBeNull();
    expect(parsePermissionInput(perm(''))).toBeNull();
    expect(parsePermissionInput(null)).toBeNull();
    expect(parsePermissionInput([perm('Bash')])).toBeNull();
    // a PermissionRequest is no PreToolUse of a held call
    expect(parseAskInput(perm('Bash'))).toBeNull();
  });

  it('allowed — allow; denied — deny with the person’s words or a line that it may not go round; once', () => {
    const book = new AskBook();
    const hold = () => {
      const got: HookAnswer[] = [];
      const held = book.hold('s1', parsePermissionInput(perm('Bash'))!, (b) => got.push(b));
      return { held, got };
    };
    const a = hold();
    expect(a.held).toMatchObject({ kind: 'permission', tool: 'Bash', questions: [] });
    expect(heldAskLine(a.held)).toBe(PERMISSION_WAITS);
    expect(book.answer('s1', { ask: a.held.id, approve: true }).outcome).toEqual({ kind: 'permission', outcome: 'allowed' });
    expect(a.got).toEqual([{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }]);
    const e = refusal(() => book.answer('s1', { ask: a.held.id, approve: false }));
    expect(e.status).toBe(409);
    expect(e.message).toBe('это уже разрешили');

    const b = hold();
    expect(book.answer('s1', { ask: b.held.id, approve: false }).outcome).toEqual({ kind: 'permission', outcome: 'denied' });
    expect(b.got).toEqual([{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: PERMISSION_DENY_DEFAULT } } }]);
    expect(refusal(() => book.answer('s1', { ask: b.held.id, approve: true })).message).toBe('это уже запретили');

    const c = hold();
    book.answer('s1', { ask: c.held.id, approve: false, feedback: '  не трогай build  ' });
    expect(c.got).toEqual([{ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'не трогай build' } } }]);
    for (const t of [PERMISSION_DENY_DEFAULT, PERMISSION_WAITS, ASK_GONE.permission]) expect(t).not.toMatch(DONE_MARKER_RE);
  });

  it('«в терминале» leaves it held (its window is there already); not an answer — 400; let go — {} and «не нужно»', () => {
    const book = new AskBook();
    const got: HookAnswer[] = [];
    const held = book.hold('s1', parsePermissionInput(perm('Bash'))!, (b) => got.push(b));
    expect(book.answer('s1', { ask: held.id, terminal: true }).outcome).toEqual({ kind: 'let-go' });
    expect(got).toEqual([]);
    expect(book.size()).toBe(1);
    for (const body of [{ ask: held.id }, { ask: held.id, approve: 'да' }, { ask: held.id, approve: false, feedback: 5 }, { ask: held.id, approve: false, feedback: 'x'.repeat(CHAT_SEND_MAX + 1) }]) {
      const e = refusal(() => book.answer('s1', body));
      expect(e.status).toBe(400);
      expect(e.message).toMatch(/^ответ на разрешение/);
    }
    book.letGo(held.id);
    expect(got).toEqual([{}]);
    expect(refusal(() => book.answer('s1', { ask: held.id, approve: true })).message).toBe(ASK_GONE.permission);
  });
});
