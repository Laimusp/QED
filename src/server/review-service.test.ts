import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addTask, isolateHome, makeRepo, writeFile } from '../core/testkit.js';
import type { HelperId, SessionInfo, SubagentStartResponse, SubagentWaitResponse } from '../shared/api.js';
import { commit, worktreeAdd } from '../shared/git.js';
import { readTask, setTaskStatus } from '../shared/store.js';
import type { HelperReviewCheck } from './helpers/registry.js';
import type { PushNotice } from './remote/notifier.js';
import { ReviewService, type ReviewServiceDeps } from './review-service.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

interface Harness {
  root: string;
  taskId: string;
  wt: string;
  service: ReviewService;
  parent: SessionInfo | null;
  busy: boolean;
  defaultAgents: HelperId[];
  checks: Partial<Record<HelperId, HelperReviewCheck>>;
  started: Array<Record<string, unknown>>;
  cancelled: Array<{ id: string; reason: string }>;
  typed: Array<{ sessionId: string; text: string }>;
  toasts: Array<{ level: string; message: string }>;
  notices: PushNotice[];
  published: number;
  wakes: number;
  typeFail: Error | null;
  settle: (childId: string, res: SubagentWaitResponse) => void;
  setParent: (next: SessionInfo | null) => void;
}

function makeHarness(opts: { withEdit?: boolean; idleAsleep?: boolean } = {}): Harness {
  const root = makeRepo();
  writeFile(root, 'src/index.ts', 'export const v = 1;\n');
  commit(root, 'init');
  const taskId = addTask(root, 'Живое ревью').id;
  commit(root, 'card');
  setTaskStatus(root, taskId, 'doing');
  const wt = path.join(root, '.qed', 'wt', taskId);
  worktreeAdd(root, wt, `qed/${taskId}`);
  if (opts.withEdit !== false) {
    writeFile(wt, 'src/index.ts', 'export const v = 2;\n');
  }

  let childSeq = 0;
  const waiters = new Map<string, (res: SubagentWaitResponse) => void>();
  const resolved = new Map<string, SubagentWaitResponse>();

  const h: Harness = {
    root,
    taskId,
    wt,
    service: null as unknown as ReviewService,
    parent: {
      session_id: 'parent-1',
      task: taskId,
      state: opts.idleAsleep ? 'ended' : 'waiting',
      end_reason: opts.idleAsleep ? 'idle' : undefined,
      started: '2026-12-26T10:00:00Z',
      updated: '2026-12-26T10:00:00Z',
      cwd: wt,
      cols: 120,
      rows: 30,
      worktree: true,
    },
    busy: false,
    defaultAgents: ['codex', 'claude'],
    checks: {
      codex: { id: 'codex', ok: true, model: 'gpt-5.4', effort: 'high' },
      antigravity: { id: 'antigravity', ok: true, model: 'gemini-4-neon', effort: 'high' },
      claude: { id: 'claude', ok: true, model: null, effort: 'medium' },
    },
    started: [],
    cancelled: [],
    typed: [],
    toasts: [],
    notices: [],
    published: 0,
    wakes: 0,
    typeFail: null,
    settle(childId, res) {
      const fn = waiters.get(childId);
      if (fn) {
        waiters.delete(childId);
        fn(res);
      } else {
        resolved.set(childId, res);
      }
    },
    setParent(next) {
      h.parent = next;
    },
  };

  const deps: ReviewServiceDeps = {
    log: () => undefined,
    root: () => root,
    effectiveTask: (id) => (id === taskId ? readTask(root, id) : null),
    taskIn: (_r, id) => (id === taskId ? readTask(root, id) : null),
    taskCwd: () => wt,
    defaultAgents: () => [...h.defaultAgents],
    checkAgent: async (id) => h.checks[id] ?? { id, ok: false, reason: `${id}: недоступен` },
    sessionForTask: () => h.parent,
    isSessionBusy: () => h.busy,
    wakeOrResumeSession: async () => {
      h.wakes++;
      if (!h.parent) return null;
      h.parent = { ...h.parent, state: 'waiting', end_reason: undefined };
      return h.parent;
    },
    startSubagent: async (raw) => {
      h.started.push(raw);
      const id = `child-${++childSeq}`;
      return { body: { session_id: id, status: 'running', agent: raw.agent as SubagentStartResponse['agent'], model: raw.model as string | undefined } };
    },
    waitSubagent: (childId) =>
      new Promise<SubagentWaitResponse>((resolve) => {
        const ready = resolved.get(childId);
        if (ready) {
          resolved.delete(childId);
          resolve(ready);
        } else {
          waiters.set(childId, resolve);
        }
      }),
    cancelSubagent: (id, reason) => {
      h.cancelled.push({ id, reason });
      h.settle(id, { session_id: id, status: 'stopped', error: reason });
    },
    typeInto: async (sessionId, text) => {
      if (h.typeFail) throw h.typeFail;
      h.typed.push({ sessionId, text });
    },
    publishTaskSession: () => {
      h.published++;
    },
    toast: (level, message) => h.toasts.push({ level, message }),
    notice: (n) => h.notices.push(n),
  };

  h.service = new ReviewService(deps);
  return h;
}

async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 25));
}

describe('ReviewService (T-395)', () => {
  it('launches live read-only subagents immediately when session is free and delivers /qed-review on settle', async () => {
    const h = makeHarness();
    const res = await h.service.request(h.taskId);

    expect(res).toEqual({
      state: 'running',
      agents: ['codex', 'claude'],
      children: [
        { agent: 'codex', session_id: 'child-1' },
        { agent: 'claude', session_id: 'child-2' },
      ],
    });
    expect(h.service.stateOf(h.root, h.taskId)).toEqual({ state: 'running', agents: ['codex', 'claude'] });
    expect(h.service.hasActiveOrQueued(h.root, h.taskId)).toBe(true);

    // Every child runs read-only, no_prompt, detached, with synthetic review:* tool_use_id; Claude uses 'default' when model is null
    expect(h.started).toHaveLength(2);
    expect(h.started[0]).toMatchObject({
      parent_session: 'parent-1',
      agent: 'codex',
      model: 'gpt-5.4',
      effort: 'high',
      mode: 'read-only',
      no_prompt: true,
      detach: true,
      cwd: h.wt,
    });
    expect(String(h.started[0].tool_use_id)).toMatch(/^review:/);
    expect(h.started[1]).toMatchObject({
      parent_session: 'parent-1',
      agent: 'claude',
      model: 'default',
      effort: 'medium',
      mode: 'read-only',
      no_prompt: true,
      detach: true,
    });

    // Rejects concurrent request while running
    await expect(h.service.request(h.taskId)).rejects.toMatchObject({ status: 409 });

    // Both reviewers finish → parent receives /qed-review with both session_ids
    h.settle('child-1', { session_id: 'child-1', status: 'done', result: 'Codex: баг в src/index.ts:1' });
    h.settle('child-2', { session_id: 'child-2', status: 'done', result: 'Claude: проблем не найдено' });
    await flush();

    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();
    expect(h.service.hasActiveOrQueued(h.root, h.taskId)).toBe(false);
    expect(h.typed).toHaveLength(1);
    expect(h.typed[0].sessionId).toBe('parent-1');
    expect(h.typed[0].text).toContain(`/qed-review ${h.taskId}`);
    expect(h.typed[0].text).toContain('session_id: child-1');
    expect(h.typed[0].text).toContain('session_id: child-2');
    expect(h.typed[0].text).toContain('Codex: баг в src/index.ts:1');
  });

  it('queues automatically when parent session is busy and fires on turn end without requiring the closing line', async () => {
    const h = makeHarness();
    h.busy = true;
    const res = await h.service.request(h.taskId);
    expect(res).toEqual({ state: 'queued', agents: ['codex', 'claude'] });
    expect(h.service.stateOf(h.root, h.taskId)).toEqual({ state: 'queued', agents: ['codex', 'claude'] });
    expect(h.started).toHaveLength(0);

    // Interrupted turn (completed=false) does NOT fire
    h.busy = false;
    h.service.onTurnEnded(h.root, h.taskId, 'parent-1', { state: 'waiting' }, false);
    await flush();
    expect(h.started).toHaveLength(0);

    // Agent asked the user a real question → stays queued!
    h.service.onTurnEnded(h.root, h.taskId, 'parent-1', { state: 'waiting', last_ask: 'Тебе: выбрать вариант А или Б?' }, true);
    await flush();
    expect(h.started).toHaveLength(0);
    expect(h.service.stateOf(h.root, h.taskId)?.state).toBe('queued');

    // Normal turn completion WITHOUT closing line → launches automatically!
    h.service.onTurnEnded(h.root, h.taskId, 'parent-1', { state: 'waiting' }, true);
    await flush();
    expect(h.started).toHaveLength(2);
    expect(h.service.stateOf(h.root, h.taskId)).toEqual({ state: 'running', agents: ['codex', 'claude'] });
  });

  it('wakes an idle-asleep session and launches immediately without misclassifying it as busy', async () => {
    const h = makeHarness({ idleAsleep: true });
    // Even if isSessionBusy returns true right after wake, wasLive=false guarantees immediate launch!
    h.busy = true;
    const res = await h.service.request(h.taskId);
    expect(h.wakes).toBe(1);
    expect(res.state).toBe('running');
    expect(h.started).toHaveLength(2);
  });

  it('supports one-off agent override even when defaults are empty, and stops queued or running reviews cleanly', async () => {
    const h = makeHarness();
    h.defaultAgents = [];
    // No defaults and no override → 409
    await expect(h.service.request(h.taskId)).rejects.toMatchObject({ status: 409 });

    // One-off override launches antigravity only
    h.busy = true;
    expect(await h.service.request(h.taskId, { agents: ['antigravity'] })).toEqual({ state: 'queued', agents: ['antigravity'] });
    // Cancel queued review
    await h.service.stop(h.taskId);
    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();

    // Start running then stop → cancels children and delivers NOTHING
    h.busy = false;
    await h.service.request(h.taskId, { agents: ['antigravity'] });
    expect(h.started).toHaveLength(1);
    await h.service.stop(h.taskId);
    await flush();
    expect(h.cancelled).toEqual([{ id: 'child-1', reason: 'ревью остановлено пользователем' }]);
    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();
    expect(h.typed).toHaveLength(0);
  });

  it('emits toast + push notice if parent session disappeared before delivery, and drops queued review on status/session end', async () => {
    const h = makeHarness();
    h.typeFail = new Error('сессия закрыта');
    await h.service.request(h.taskId, { agents: ['codex'] });
    h.settle('child-1', { session_id: 'child-1', status: 'done', result: 'Ок' });
    await flush();
    expect(h.toasts.some((t) => t.level === 'warn' && t.message.includes('ревью закончено'))).toBe(true);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0].url).toContain('parent-1');

    // Queued review cleared by dropTask or onSessionEnded
    h.busy = true;
    await h.service.request(h.taskId, { agents: ['codex'] });
    expect(h.service.stateOf(h.root, h.taskId)?.state).toBe('queued');
    h.service.dropTask(h.root, h.taskId, 'done');
    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();

    await h.service.request(h.taskId, { agents: ['codex'] });
    h.service.onSessionEnded('parent-1');
    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();
  });

  it('refuses empty diff with 409 and spawns zero subagents', async () => {
    const h = makeHarness({ withEdit: false });
    await expect(h.service.request(h.taskId)).rejects.toMatchObject({ status: 409 });
    expect(h.started).toHaveLength(0);
    expect(h.service.stateOf(h.root, h.taskId)).toBeUndefined();
  });
});
