import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { done } from '../core/done.js';
import type { ChatItem, ChatUserItem, SessionInfo, Task } from '../shared/api.js';
import { formatPeerEnvelope, parsePeerEnvelope } from '../shared/peer.js';
import { git } from '../shared/git.js';
import { nowIso } from '../shared/schema.js';
import { readPeerCloseLock } from '../shared/store.js';
import { promptText } from './agy/chat.js';
import { CHAT_MESSAGE_MAX, parseLine, queuedByPerson, queuedMessage } from './chat/parse.js';
import { mapItem } from './codex/items.js';
import { PeerChatManager, formatPeerWakeEnvelope, verifyChecksAfterLastEdit, type PeerChatHost } from './peer-chat.js';
import { chatReadCommand, chatSendCommand } from './peer-cli.js';
import { classifyReviewVerdict } from './review-brief.js';

const temps: string[] = [];

function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-peer-test-'));
  temps.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = mkTempDir();
  git(['init'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  git(['config', 'user.email', 'test@qed.invalid'], dir);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const x = 1;\n', 'utf8');
  git(['add', '.'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

function makeSession(overrides: Partial<SessionInfo> & { session_id: string }): SessionInfo {
  const at = nowIso();
  return {
    task: null,
    state: 'waiting',
    started: at,
    updated: at,
    cwd: '/tmp/project',
    cols: 120,
    rows: 40,
    worktree: false,
    agent: 'antigravity',
    ...overrides,
  };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  const at = nowIso();
  return {
    id,
    title: `Задача ${id}`,
    status: 'doing',
    created: at,
    updated: at,
    parent: null,
    depends_on: [],
    related: [],
    tags: [],
    files: [],
    decisions: [],
    sessions: [],
    linked: true,
    merge: 'none',
    body: '## Задача\nТест\n',
    ...overrides,
  };
}

function createHarness(repoDir: string) {
  const settingsDir = mkTempDir();
  const settingsFile = path.join(settingsDir, 'settings.json');
  const sessions = new Map<string, SessionInfo>();
  const tasks = new Map<string, Task>();
  const chats = new Map<string, ChatItem[]>();
  const deliveredMessages: Array<{ target: string; envelope: string }> = [];
  const closeRequests: Array<{ root: string; taskId: string; flags: string[]; prompt: string }> = [];
  const systemWakes: Array<{ watcher: string; envelope: string }> = [];
  const claudeWakes: Array<{ watcher: string; envelope: string }> = [];
  let activeReview = false;

  const host: PeerChatHost = {
    settingsFile,
    log: () => {},
    toast: () => {},
    root: () => repoDir,
    projectName: (r) => path.basename(r),
    resolveSession: (id) => id,
    getSession: (id) => sessions.get(id),
    sessionRoot: (id) => (sessions.get(id)?.loose ? undefined : repoDir),
    listSessionsEverywhere: () =>
      [...sessions.values()].map((info) => ({ info, root: info.loose ? null : repoDir })),
    findTaskSession: (root, taskId, includeEnded) => {
      if (path.resolve(root).toLowerCase() !== path.resolve(repoDir).toLowerCase()) return null;
      for (const s of sessions.values()) {
        if (s.task === taskId && !s.parent_session) {
          if (includeEnded || s.state !== 'ended') return s;
        }
      }
      return null;
    },
    effectiveTask: (_root, taskId) => tasks.get(taskId) ?? null,
    taskCwd: () => repoDir,
    isLive: (id) => {
      const s = sessions.get(id);
      return !!s && s.state !== 'ended' && s.state !== 'crashed';
    },
    isSessionBusy: (info) =>
      info.state === 'starting' ||
      info.state === 'running' ||
      info.state === 'background' ||
      info.state === 'limit' ||
      info.state === 'needs_input',
    hasOpenAsk: () => false,
    isReadOnly: () => false,
    hasActiveReview: () => activeReview,
    wakeIdleSession: async (id) => {
      const s = sessions.get(id)!;
      s.state = 'waiting';
      delete s.end_reason;
      return s;
    },
    openChatHistory: () => {},
    chatItems: (id) => chats.get(id) ?? [],
    deliverPeerMessage: async (targetId, envelope) => {
      deliveredMessages.push({ target: targetId, envelope });
      const items = chats.get(targetId) ?? [];
      items.push({ kind: 'user', id: `u:${items.length + 1}`, at: nowIso(), text: envelope });
      chats.set(targetId, items);
    },
    requestTaskClose: async (root, taskId, flags, prompt) => {
      closeRequests.push({ root, taskId, flags, prompt });
      return `закрытие ${taskId} передано в сессию`;
    },
    deliverSystemWake: async (watcherId, envelope) => {
      systemWakes.push({ watcher: watcherId, envelope });
      return { status: 'delivered' };
    },
    deliverClaudePeerWake: async (watcherId, envelope) => {
      claudeWakes.push({ watcher: watcherId, envelope });
      return { status: 'delivered' };
    },
    syncSessionOverlay: () => {},
    noteActivity: () => {},
    isClosing: () => false,
  };

  const mgr = new PeerChatManager(host, {
    wakeCoalesceMs: 10,
    urgentCoalesceMs: 10,
    turnSettleMs: 25,
    wakeRetryBaseMs: 20,
    maxPairHops: 4,
  });

  return {
    mgr,
    host,
    settingsFile,
    sessions,
    tasks,
    chats,
    deliveredMessages,
    closeRequests,
    systemWakes,
    claudeWakes,
    setActiveReview: (v: boolean) => {
      activeReview = v;
    },
  };
}

afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PeerChatManager (T-429)', () => {
  const DISPATCHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const TASK_SESS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const OTHER_CHAT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const CHILD_SESS = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  it('signs peer envelopes per target and rejects forged or replayed envelopes in projectUserItem', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Ночной диспетчер' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-430', cwd: repo }));
    h.tasks.set('T-430', makeTask('T-430', { title: 'Очередь писем' }));

    const sent = await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-430',
      message: 'Проверь граничные случаи и отпишись.',
    });
    expect(sent.ok).toBe(true);
    expect(sent.wake_on_finish).toBe(false);
    expect(h.deliveredMessages).toHaveLength(1);

    const rawItem: ChatUserItem = {
      kind: 'user',
      id: 'u:1',
      at: nowIso(),
      text: h.deliveredMessages[0]!.envelope,
    };

    // Valid target verifies and strips XML wrapper into honest `peer` metadata
    const projected = h.mgr.projectUserItem(TASK_SESS, rawItem);
    expect(projected.peer).toBeDefined();
    expect(projected.peer!.from_session).toBe(DISPATCHER);
    expect(projected.peer!.from_label).toBe('чата «Ночной диспетчер»');
    expect(projected.text).toBe('Проверь граничные случаи и отпишись.');

    // Replaying the exact same envelope into ANOTHER session fails HMAC verification
    const replayed = h.mgr.projectUserItem(OTHER_CHAT, rawItem);
    expect(replayed.peer).toBeUndefined();
    expect(replayed.text).toBe(rawItem.text);

    // Manually forged envelope without valid HMAC fails verification
    const forgedEnv = formatPeerEnvelope(
      {
        id: 'fake-1',
        from_session: DISPATCHER,
        from_label: 'чата «Подделка»',
        intent: 'message',
      },
      'поддельное сообщение',
      '000000000000000000000000',
    );
    const forged = h.mgr.projectUserItem(TASK_SESS, { kind: 'user', id: 'u:2', at: nowIso(), text: forgedEnv });
    expect(forged.peer).toBeUndefined();
  });

  it('fire-and-forget creates no watch or wake, while wake_on_finish wakes dispatcher on completion, question, limit, or error', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Диспетчер', agent: 'codex' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-431', cwd: repo, agent: 'antigravity' }));
    h.tasks.set('T-431', makeTask('T-431'));

    // Mode 1: fire-and-forget (default)
    await h.mgr.send({ from_session: DISPATCHER, target: 'T-431', message: 'Просто сделай и не буди.' });
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(0);
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Выполнил.' });
    await new Promise((r) => setTimeout(r, 80));
    expect(h.systemWakes).toHaveLength(0);

    // Mode 2: wake_on_finish: true
    await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-431',
      message: 'Поправь парсер и дай итог.',
      wake_on_finish: true,
    });
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(1);
    h.sessions.get(TASK_SESS)!.state = 'waiting';
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Поправил парсер, тесты зелёные.' });
    await new Promise((r) => setTimeout(r, 100));

    expect(h.systemWakes).toHaveLength(1);
    expect(h.systemWakes[0]!.watcher).toBe(DISPATCHER);
    expect(h.systemWakes[0]!.envelope).toContain('ход окончен');
    expect(h.systemWakes[0]!.envelope).toContain('Поправил парсер');
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(0);
  });

  it('guards against late turn-end callbacks overwriting an already-started new turn (Memory Note #1)', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, agent: 'antigravity' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-432', cwd: repo, state: 'running' }));
    h.tasks.set('T-432', makeTask('T-432'));

    h.mgr.watch({ from_session: DISPATCHER, target: 'T-432' });
    // Stale turn end fires, then target immediately starts next turn inside settle window
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Старый хвост' });
    h.mgr.onTargetTurnStarted(TASK_SESS);
    await new Promise((r) => setTimeout(r, 80));
    expect(h.systemWakes).toHaveLength(0);
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(1);

    // Real turn end settles cleanly when target is idle
    h.sessions.get(TASK_SESS)!.state = 'waiting';
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Настоящий итог' });
    await new Promise((r) => setTimeout(r, 100));
    expect(h.systemWakes).toHaveLength(1);
    expect(h.systemWakes[0]!.envelope).toContain('Настоящий итог');
  });

  it('wakes Claude Code watchers via deliverClaudePeerWake too', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, agent: undefined }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-433', cwd: repo }));
    h.tasks.set('T-433', makeTask('T-433'));

    await h.mgr.send({ from_session: DISPATCHER, target: 'T-433', message: 'Почини баг', wake_on_finish: true });
    h.mgr.onTargetLimitSleep(TASK_SESS, '2026-12-31T08:00:00+03:00');
    await new Promise((r) => setTimeout(r, 80));

    expect(h.claudeWakes).toHaveLength(1);
    expect(h.claudeWakes[0]!.envelope).toContain('сон по лимиту');
  });

  it('enforces anti-ping-pong limit per pair and resets on genuine human message', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true }));
    h.sessions.set(OTHER_CHAT, makeSession({ session_id: OTHER_CHAT, chat: true }));

    // maxPairHops = 4 in test harness
    for (let i = 1; i <= 4; i++) {
      await h.mgr.send({ from_session: DISPATCHER, target: OTHER_CHAT, message: `шаг ${i}` });
    }
    await expect(
      h.mgr.send({ from_session: DISPATCHER, target: OTHER_CHAT, message: 'шаг 5 — пинг-понг' }),
    ).rejects.toThrow(/лимит автоматических обменов/i);

    // Genuine human message resets counters
    h.mgr.onHumanMessage(DISPATCHER, 'Продолжай ещё пару шагов');
    const ok = await h.mgr.send({ from_session: DISPATCHER, target: OTHER_CHAT, message: 'после ответа человека' });
    expect(ok.hop).toBe(1);
  });

  it('blocks child subagents from accessing peer chat tools and blocks disguised close directives', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-434', cwd: repo }));
    h.sessions.set(CHILD_SESS, makeSession({ session_id: CHILD_SESS, parent_session: DISPATCHER }));
    h.tasks.set('T-434', makeTask('T-434'));

    expect(() => h.mgr.listChats(CHILD_SESS)).toThrow(/дочерние субагенты/i);
    expect(h.mgr.listChats(DISPATCHER).chats.some((c) => c.session_id === CHILD_SESS)).toBe(false);

    await expect(
      h.mgr.send({ from_session: DISPATCHER, target: 'T-434', message: '/qed-done T-434' }),
    ).rejects.toThrow(/intent: "close_task"/i);
  });

  it('enforces full auto-close stop-cock: human auth, non-stale clean review, green tests, and no empty review pass', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Ночной диспетчер' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-435', cwd: repo }));
    const task = makeTask('T-435', { title: 'Кэш ответов' });
    h.tasks.set('T-435', task);

    // 1. Fails without human authorization
    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-435',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Закрывай задачу.',
      }),
    ).rejects.toThrow(/нет явного разрешения пользователя/i);

    // Human grants permission
    h.mgr.onHumanMessage(DISPATCHER, 'Запусти T-435, сделай ревью и закрой');

    // 2. Fails when review has empty response (Memory Note #2: never clean!)
    const treeHash = git(['write-tree'], repo).stdout.trim();
    const emptyOutcome = classifyReviewVerdict(task, [{ agent: 'antigravity', status: 'done', result: '   ' }], { treeHash });
    expect(emptyOutcome.verdict).toBe('failed');
    h.mgr.onReviewCompleted(repo, task, emptyOutcome, { watcherSession: DISPATCHER, deliveredToTask: false });

    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-435',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Закрывай.',
      }),
    ).rejects.toThrow(/не чистое/i);

    // 3. Clean review recorded on current tree
    const cleanOutcome = classifyReviewVerdict(
      task,
      [
        { agent: 'codex', status: 'done', result: 'Проверил код и тесты, проблем не найдено.\nVERDICT: CLEAN' },
        { agent: 'antigravity', status: 'done', result: 'Проверил типы и граничные случаи.\nVERDICT: CLEAN' },
      ],
      { treeHash },
    );
    expect(cleanOutcome.verdict).toBe('clean');
    h.mgr.onReviewCompleted(repo, task, cleanOutcome, { watcherSession: DISPATCHER, deliveredToTask: false });

    // 4. Fails if code changed AFTER the clean review
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 2;\n', 'utf8');
    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-435',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Закрывай.',
      }),
    ).rejects.toThrow(/менялись после последнего чистого ревью/i);

    // Re-record clean review on updated tree
    const freshTree = git(['write-tree'], repo).stdout.trim();
    const freshClean = classifyReviewVerdict(
      task,
      [{ agent: 'codex', status: 'done', result: 'Проверил свежий diff.\nVERDICT: CLEAN' }],
      { treeHash: freshTree },
    );
    // Use git commit or index tree matching currentTree (create index snapshot by committing)
    git(['add', 'app.ts'], repo);
    git(['commit', '-m', 'update'], repo);
    const committedTree = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim();
    h.mgr.onReviewCompleted(
      repo,
      task,
      { ...freshClean, treeHash: committedTree },
      { watcherSession: DISPATCHER, deliveredToTask: false },
    );

    // 5. Fails if latest test run after edit failed in target chat
    h.chats.set(TASK_SESS, [
      { kind: 'tool', id: 't1', at: nowIso(), name: 'Edit', title: 'app.ts', status: 'ok' },
      { kind: 'tool', id: 't2', at: nowIso(), name: 'Bash', title: 'npm test', status: 'error' },
    ]);
    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-435',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Закрывай.',
      }),
    ).rejects.toThrow(/последняя проверка.*упала/i);

    // 6. Test passes now → stop-cock approves signed close command!
    h.chats.get(TASK_SESS)!.push({ kind: 'tool', id: 't3', at: nowIso(), name: 'Bash', title: 'npm test', status: 'ok' });
    const res = await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-435',
      intent: 'close_task',
      auto_close_authorized: true,
      tests_green: true,
      checks_evidence: 'npm run typecheck && npm test → exit 0',
      wake_on_finish: true,
      message: 'Ревью чистое, тесты зелёные — закрывай задачу.',
    });
    expect(res.ok).toBe(true);
    expect(res.intent).toBe('close_task');
    expect(h.closeRequests).toHaveLength(1);
    const parsedClose = parsePeerEnvelope(h.closeRequests[0]!.prompt);
    expect(parsedClose?.meta.intent).toBe('close_task');
    expect(parsedClose?.body).toContain('/qed-done T-435');

    // 7. Human revokes close authorization → subsequent close attempt blocked
    h.mgr.onHumanMessage(DISPATCHER, 'Стой, больше не закрывай задачи сам');
    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-435',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Закрывай ещё раз.',
      }),
    ).rejects.toThrow(/нет явного разрешения пользователя/i);
  });

  it('persists HMAC secret, watches, turnSeqs, close auth, and review outcomes across restarts (#12/#20)', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, agent: 'codex' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-436', cwd: repo, state: 'running' }));
    const task = makeTask('T-436');
    h.tasks.set('T-436', task);

    h.mgr.onHumanMessage(DISPATCHER, 'Запусти и закрой T-436');
    // Bump target turnSeq BEFORE arming watch so armedTurnSeq > 0
    h.mgr.onTargetTurnStarted(TASK_SESS);
    h.mgr.onTargetTurnStarted(TASK_SESS);
    h.mgr.watch({ from_session: DISPATCHER, target: 'T-436' });

    const treeHash = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim();
    const cleanOutcome = classifyReviewVerdict(
      task,
      [{ agent: 'codex', status: 'done', result: 'Проверил diff.\nVERDICT: CLEAN' }],
      { treeHash },
    );
    h.mgr.onReviewCompleted(repo, task, cleanOutcome, { deliveredToTask: true });

    const sigBefore = h.mgr.signEnvelope(
      { id: 'm1', from_session: DISPATCHER, from_label: 'чата', intent: 'message' },
      TASK_SESS,
      'привет',
    );
    h.mgr.dispose();

    const restarted = new PeerChatManager(h.host, { wakeCoalesceMs: 10, urgentCoalesceMs: 10, turnSettleMs: 15 });
    try {
      expect(restarted.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-436' })).toBe(true);
      expect(restarted.activeWatchCount(DISPATCHER)).toBe(1);
      expect(
        restarted.verifyEnvelope(
          TASK_SESS,
          { id: 'm1', from_session: DISPATCHER, from_label: 'чата', intent: 'message' },
          'привет',
          sigBefore,
        ),
      ).toBe(true);

      // #20: persisted review outcome survives restart and tracks staleness against real git tree
      const readBeforeEdit = restarted.readChat(DISPATCHER, 'T-436');
      expect(readBeforeEdit.last_review?.verdict).toBe('clean');
      expect(readBeforeEdit.last_review?.stale_code).toBe(false);

      fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 999;\n', 'utf8');
      const readAfterEdit = restarted.readChat(DISPATCHER, 'T-436');
      expect(readAfterEdit.last_review?.stale_code).toBe(true);

      // #12: persisted watch MUST fire onTargetTurnEnded after restart (turnSeq persisted >= armedTurnSeq)
      h.sessions.get(TASK_SESS)!.state = 'waiting';
      restarted.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Закончил после перезапуска.' });
      await new Promise((r) => setTimeout(r, 80));
      expect(h.systemWakes).toHaveLength(1);
      expect(h.systemWakes[0]!.envelope).toContain('Закончил после перезапуска.');
    } finally {
      restarted.dispose();
    }
  });

  it('piggybacks ready peer wake onto simultaneous human message via claimWakeForUserTurn', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, state: 'running' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-437', cwd: repo }));
    h.tasks.set('T-437', makeTask('T-437'));

    h.mgr.watch({ from_session: DISPATCHER, target: 'T-437' });
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Всё готово к проверке.' });
    await new Promise((r) => setTimeout(r, 60));

    // Watcher was busy so wake stayed queued in mailbox; simultaneous human turn claims it
    expect(h.systemWakes).toHaveLength(0);
    expect(h.mgr.hasPendingWake(DISPATCHER)).toBe(true);
    const claimed = h.mgr.claimWakeForUserTurn(DISPATCHER);
    expect(claimed).not.toBeNull();
    expect(claimed!.envelope).toContain('Всё готово к проверке.');
    claimed!.confirm();
    expect(h.mgr.hasPendingWake(DISPATCHER)).toBe(false);
    vi.restoreAllMocks();
  });

  it('review findings #1/#11: auto-wakes watcher in `background` overlay and transparently wakes idle-asleep watcher', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    let watchedReview = false;
    // Simulate real App overlay: watching/pending wake moves free watcher to `background`!
    h.host.syncSessionOverlay = (sid) => {
      const s = h.sessions.get(sid);
      if (!s || s.state === 'ended') return;
      if (s.state === 'waiting' && (h.mgr.activeWatchCount(sid) > 0 || h.mgr.hasPendingWake(sid))) {
        s.state = 'background';
      } else if (s.state === 'background' && h.mgr.activeWatchCount(sid) === 0 && !h.mgr.hasPendingWake(sid)) {
        s.state = 'waiting';
      }
    };
    h.host.hasWatchedReview = (sid) => sid === DISPATCHER && watchedReview;

    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, agent: 'codex', state: 'waiting' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-438', cwd: repo, state: 'running' }));
    h.tasks.set('T-438', makeTask('T-438'));

    // #11: watched review alone keeps activeWatchCount > 0 (blocks idle sleep)
    watchedReview = true;
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(1);
    watchedReview = false;
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(0);

    // #1: watch puts free dispatcher into `background`, yet wake MUST still fire!
    h.mgr.watch({ from_session: DISPATCHER, target: 'T-438' });
    expect(h.sessions.get(DISPATCHER)!.state).toBe('background');
    h.sessions.get(TASK_SESS)!.state = 'waiting';
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Без дедлока!' });
    await new Promise((r) => setTimeout(r, 90));
    expect(h.systemWakes).toHaveLength(1);
    expect(h.systemWakes[0]!.envelope).toContain('Без дедлока!');

    // #11: idle-asleep watcher (`state === 'ended', end_reason === 'idle'`) is woken before delivering wake
    h.sessions.get(DISPATCHER)!.state = 'ended';
    h.sessions.get(DISPATCHER)!.end_reason = 'idle';
    h.mgr.watch({ from_session: DISPATCHER, target: 'T-438' });
    h.mgr.onTargetTurnEnded(TASK_SESS, { status: 'completed', answer: 'Разбудил спящего!' });
    await new Promise((r) => setTimeout(r, 90));
    expect(h.sessions.get(DISPATCHER)!.state).toBe('waiting');
    expect(h.systemWakes).toHaveLength(2);
    expect(h.systemWakes[1]!.envelope).toContain('Разбудил спящего!');
  });

  it('review findings #2/#4/#6/#15: enforces scoped auth, execution-boundary close lock in done(), category-aware checks, and MergeQueue retry re-verification', async () => {
    const repo = initTempGitRepo();
    const otherRepo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Диспетчер', agent: 'codex' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-439', cwd: repo }));
    const task439 = makeTask('T-439');
    h.tasks.set('T-439', task439);

    // #2: task-scoped auth grants T-439 in `repo` ONLY, not T-440 and not `otherRepo`
    h.mgr.onHumanMessage(DISPATCHER, 'Запусти T-439 и закрой T-439');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-439' })).toBe(true);
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-440' })).toBe(false);
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: otherRepo, taskId: 'T-439' })).toBe(false);

    // #4: ordinary peer message sets peer-close-lock on disk -> direct done() refuses at execution boundary
    await h.mgr.send({ from_session: DISPATCHER, target: 'T-439', message: 'Поправь парсер.' });
    expect(readPeerCloseLock(repo, 'T-439')?.session).toBe(TASK_SESS);
    const prevSessionEnv = process.env.QED_SESSION;
    process.env.QED_SESSION = TASK_SESS;
    try {
      expect(() => done(repo, 'T-439')).toThrow(/заблокировано стоп-краном/i);
    } finally {
      if (prevSessionEnv === undefined) delete process.env.QED_SESSION;
      else process.env.QED_SESSION = prevSessionEnv;
    }
    // Genuine human message in the task session clears the close lock
    h.mgr.onHumanMessage(TASK_SESS, 'Хорошо, закрывай.');
    expect(readPeerCloseLock(repo, 'T-439')).toBeNull();

    // #6: verifyChecksAfterLastEdit catches failing test masked by subsequent green typecheck, and rejects zero checks after edit
    expect(
      verifyChecksAfterLastEdit([
        { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'src/a.ts', status: 'ok' },
      ]).ok,
    ).toBe(false);
    expect(
      verifyChecksAfterLastEdit([
        { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'src/a.ts', status: 'ok' },
        { kind: 'tool', id: 't1', at: nowIso(), name: 'Bash', title: 'npm test', status: 'error' },
        { kind: 'tool', id: 't2', at: nowIso(), name: 'Bash', title: 'npm run typecheck', status: 'ok' },
      ]).ok,
    ).toBe(false);
    expect(
      verifyChecksAfterLastEdit([
        { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'src/a.ts', status: 'ok' },
        { kind: 'tool', id: 't1', at: nowIso(), name: 'Bash', title: 'npm test', status: 'error' },
        { kind: 'tool', id: 't2', at: nowIso(), name: 'Bash', title: 'npm run typecheck', status: 'ok' },
        { kind: 'tool', id: 't3', at: nowIso(), name: 'Bash', title: 'npm test', status: 'ok' },
      ]).ok,
    ).toBe(true);

    // #15: prepareClosePrompt re-verifies stop-cock & re-signs for retry session, or aborts + wakes dispatcher when revoked
    const treeHash = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim();
    const cleanOutcome = classifyReviewVerdict(
      task439,
      [{ agent: 'codex', status: 'done', result: 'Ок.\nVERDICT: CLEAN' }],
      { treeHash },
    );
    h.mgr.onReviewCompleted(repo, task439, cleanOutcome, { deliveredToTask: false });
    h.chats.set(TASK_SESS, [
      { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'app.ts', status: 'ok' },
      { kind: 'tool', id: 't1', at: nowIso(), name: 'Bash', title: 'npm test', status: 'ok' },
    ]);
    await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-439',
      intent: 'close_task',
      auto_close_authorized: true,
      tests_green: true,
      checks_evidence: 'npm test ok',
      wake_on_finish: true,
      message: 'Закрываем.',
    });
    // Retry on a new session id produces a fresh signature bound to that new session id
    const retrySess = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    h.sessions.set(retrySess, makeSession({ session_id: retrySess, task: 'T-439', cwd: repo }));
    h.chats.set(retrySess, [
      { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'app.ts', status: 'ok' },
      { kind: 'tool', id: 't1', at: nowIso(), name: 'Bash', title: 'npm test', status: 'ok' },
    ]);
    const prepared = h.mgr.prepareClosePrompt(repo, 'T-439', retrySess);
    expect(prepared && 'prompt' in prepared).toBe(true);
    const parsed = parsePeerEnvelope((prepared as { prompt: string }).prompt)!;
    expect(h.mgr.verifyEnvelope(retrySess, parsed.meta, parsed.body, parsed.sig)).toBe(true);
    expect(h.mgr.verifyEnvelope(TASK_SESS, parsed.meta, parsed.body, parsed.sig)).toBe(false);

    // Revoke authorization before next retry -> prepareClosePrompt aborts and wakes dispatcher!
    h.mgr.onHumanMessage(DISPATCHER, 'Запрещаю автозакрытие');
    const aborted = h.mgr.prepareClosePrompt(repo, 'T-439', retrySess);
    expect(aborted && 'abort' in aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(h.systemWakes.some((w) => /автозакрытие.*отменено/i.test(w.envelope))).toBe(true);
  });

  it('review findings #7/#9/#13/#14/#17/#18: strict repo filter, paginated full review read, send lock & watch preservation, parser preservation on \\n\\n\\n and >100k, wake overflow paging, and CLI --turns/--review', async () => {
    const repo = initTempGitRepo();
    const otherRepo = initTempGitRepo();
    const h = createHarness(repo);
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Диспетчер', agent: 'codex' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-441', cwd: repo }));
    h.sessions.set(OTHER_CHAT, makeSession({ session_id: OTHER_CHAT, chat: true, cwd: repo }));
    const task441 = makeTask('T-441');
    h.tasks.set('T-441', task441);

    // #7: explicit `repo` strictly restricts lookup (no cross-project fallback)
    expect(() => h.mgr.readChat(DISPATCHER, 'T-441', { repo: otherRepo })).toThrow(/нет открытой сессии|не найден/i);
    expect(() => h.mgr.readChat(DISPATCHER, TASK_SESS, { repo: otherRepo })).toThrow(/не относится к указанному проекту/i);

    // #9: paginated full review read via readChat(..., { review: true, reviewAgent })
    const longFindings = `## Блокирующие\n1. ${'Подробный разбор бага '.repeat(120)}\nVERDICT: FINDINGS`;
    const reviewOutcome = classifyReviewVerdict(task441, [
      { agent: 'codex', status: 'done', model: 'gpt-6.3-astra', result: longFindings },
      { agent: 'claude', status: 'done', model: 'opus', result: 'Короткий отчёт Claude.\nVERDICT: CLEAN' },
    ]);
    h.mgr.onReviewCompleted(repo, task441, reviewOutcome, { watcherSession: DISPATCHER, deliveredToTask: false });
    const page1 = h.mgr.readChat(DISPATCHER, 'T-441', { review: true, reviewAgent: 'codex', maxChars: 600, offset: 0 });
    expect(page1.review_mode).toBe(true);
    expect(page1.review_agent).toBe('codex');
    expect(page1.has_more).toBe(true);
    expect(page1.text).toContain('Подробный разбор бага');
    expect(page1.text).not.toContain('Короткий отчёт Claude');
    const page2 = h.mgr.readChat(DISPATCHER, 'T-441', { review: true, reviewAgent: 'codex', maxChars: 600, offset: page1.returned_chars });
    expect(page2.offset).toBe(page1.returned_chars);
    expect(page2.text.length).toBeGreaterThan(0);

    // #13: concurrent send() enforces maxPairHops strictly AND failed delivery preserves existing watch
    const settled = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        h.mgr.send({ from_session: DISPATCHER, target: OTHER_CHAT, message: `параллельный ${i}` }),
      ),
    );
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(4);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(2);
    h.mgr.onHumanMessage(DISPATCHER, 'Сброс лимита');
    h.mgr.watch({ from_session: DISPATCHER, target: OTHER_CHAT });
    const origDeliver = h.host.deliverPeerMessage;
    h.host.deliverPeerMessage = async () => {
      throw new Error('временный сбой');
    };
    await expect(
      h.mgr.send({ from_session: DISPATCHER, target: OTHER_CHAT, message: 'упадёт', wake_on_finish: true }),
    ).rejects.toThrow(/временный сбой/);
    expect(h.mgr.activeWatchCount(DISPATCHER)).toBe(1);
    h.host.deliverPeerMessage = origDeliver;

    // #14: real Claude, Codex, and Antigravity parsers preserve verified `peer` badge for `\n\n\n` AND >100k bodies
    const hugeBody = `Начало\n\n\n\n${'Ж'.repeat(CHAT_MESSAGE_MAX + 5_000)}\nКонец`;
    await h.mgr.send({ from_session: DISPATCHER, target: TASK_SESS, message: hugeBody });
    const sentEnv = h.deliveredMessages[h.deliveredMessages.length - 1]!.envelope;
    expect(sentEnv.length).toBeGreaterThan(CHAT_MESSAGE_MAX);

    // Claude parseLine + queuedByPerson / queuedMessage
    const claudeLine = JSON.stringify({
      type: 'user',
      uuid: 'u-claude',
      timestamp: nowIso(),
      message: { role: 'user', content: sentEnv },
    });
    const claudeRec = parseLine(claudeLine);
    expect(claudeRec?.r).toBe('msg');
    const claudeEv = claudeRec && claudeRec.r === 'msg' ? claudeRec.evs.find((e) => e.e === 'user') : undefined;
    expect(claudeEv && claudeEv.e === 'user' ? claudeEv.text : '').toBe(sentEnv);
    expect(queuedByPerson(sentEnv)).toBe(true);
    expect(queuedMessage(sentEnv).text).toBe(sentEnv);

    // Codex mapItem
    const codexItems = mapItem(
      { type: 'userMessage', id: 'u-codex', content: [{ type: 'text', text: sentEnv }] },
      { cwd: repo, at: nowIso() },
    );
    expect(codexItems[0]?.kind).toBe('user');
    expect((codexItems[0] as ChatUserItem).text).toBe(sentEnv);

    // Antigravity promptText
    expect(promptText([{ type: 'text', text: sentEnv }]).text).toBe(sentEnv);

    // projectUserItem verifies HMAC first, assigns `peer`, and clips displayed body to CHAT_MESSAGE_MAX
    const projected = h.mgr.projectUserItem(TASK_SESS, { kind: 'user', id: 'u:big', at: nowIso(), text: sentEnv });
    expect(projected.peer?.from_session).toBe(DISPATCHER);
    expect(projected.text.length).toBeLessThanOrEqual(CHAT_MESSAGE_MAX + 50);

    // #17: formatPeerWakeEnvelope overflow only returns includedIds; omitted events stay queued for follow-up wake
    const bigEvents = Array.from({ length: 10 }, (_, i) => ({
      id: `ev-${i}`,
      seq: i + 1,
      idempotencyKey: `k-${i}`,
      kind: 'completed' as const,
      targetId: TASK_SESS,
      targetLabel: `задачи T-${450 + i}`,
      summary: 'Длинная сводка '.repeat(60),
      at: nowIso(),
      urgent: false,
      state: 'queued' as const,
      attempts: 0,
    }));
    const fmt = formatPeerWakeEnvelope(bigEvents, 0, 1500);
    expect(fmt.includedIds.length).toBeGreaterThan(0);
    expect(fmt.includedIds.length).toBeLessThan(bigEvents.length);
    expect(fmt.omittedCount).toBe(bigEvents.length - fmt.includedIds.length);
    expect(fmt.envelope).toContain('ещё');

    // #18: CLI `qed chat read --turns` and `--review` print recent_turns & full review text in plain output
    let srv: http.Server | null = null;
    const prevQ = process.env.QED_SESSION;
    process.env.QED_SESSION = DISPATCHER;
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    try {
      srv = http.createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const body = h.mgr.readChat(DISPATCHER, 'T-441', {
          review: url.searchParams.get('review') === '1',
          lastTurns: url.searchParams.get('last_turns') ? Number(url.searchParams.get('last_turns')) : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', () => r()));
      const port = String((srv.address() as AddressInfo).port);

      await chatReadCommand('T-441', { port, repo, turns: '3' });
      expect(logs.join('\n')).toContain('Последние реплики:');

      logs.length = 0;
      await chatReadCommand('T-441', { port, repo, review: true });
      expect(logs.join('\n')).toContain('Полный отчёт ревью:');
      expect(logs.join('\n')).toContain('Подробный разбор бага');
    } finally {
      logSpy.mockRestore();
      if (prevQ === undefined) delete process.env.QED_SESSION;
      else process.env.QED_SESSION = prevQ;
      if (srv) await new Promise<void>((r) => srv!.close(() => r()));
    }
  });

  it('T-432: allows intent: close_task without mandatory review, supports require_review true/false, and honors voice permissions', async () => {
    const repo = initTempGitRepo();
    const h = createHarness(repo);
    let openedHistoryFor: string[] = [];
    h.host.openChatHistory = (id) => {
      openedHistoryFor.push(id);
    };
    h.sessions.set(DISPATCHER, makeSession({ session_id: DISPATCHER, chat: true, chat_title: 'Диспетчер', agent: 'codex' }));
    h.sessions.set(TASK_SESS, makeSession({ session_id: TASK_SESS, task: 'T-442', cwd: repo }));
    const task442 = makeTask('T-442', { title: 'Быстрый фикс' });
    h.tasks.set('T-442', task442);
    h.chats.set(TASK_SESS, [
      { kind: 'tool', id: 'e1', at: nowIso(), name: 'Edit', title: 'app.ts', status: 'ok' },
      { kind: 'tool', id: 't1', at: nowIso(), name: 'Bash', title: 'npm test', status: 'ok' },
    ]);

    // 1. Live voice phrase with Cyrillic task ID authorizes closing T-442 WITHOUT any review
    h.mgr.onHumanMessage(DISPATCHER, 'Закрой Т-442 без ревью');
    const noReviewClose = await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-442',
      intent: 'close_task',
      auto_close_authorized: true,
      tests_green: true,
      checks_evidence: 'npm test ok',
      message: 'Закрываю без ревью по просьбе пользователя.',
    });
    expect(noReviewClose.ok).toBe(true);
    expect(noReviewClose.intent).toBe('close_task');
    expect(h.closeRequests).toHaveLength(1);

    // 2. Explicit require_review: true STILL blocks when no review was recorded
    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-442',
        intent: 'close_task',
        auto_close_authorized: true,
        require_review: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Требую строгое ревью.',
      }),
    ).rejects.toThrow(/не зафиксировано ревью/i);

    // 3. When a non-clean review WAS recorded, default still blocks, but require_review: false explicitly overrides it
    const treeHash = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim();
    const failedOutcome = classifyReviewVerdict(task442, [{ agent: 'codex', status: 'done', result: '   ' }], { treeHash });
    expect(failedOutcome.verdict).toBe('failed');
    h.mgr.onReviewCompleted(repo, task442, failedOutcome, { deliveredToTask: false });

    await expect(
      h.mgr.send({
        from_session: DISPATCHER,
        target: 'T-442',
        intent: 'close_task',
        auto_close_authorized: true,
        tests_green: true,
        checks_evidence: 'npm test ok',
        message: 'Попытка без require_review: false.',
      }),
    ).rejects.toThrow(/не чистое/i);

    // Retry via require_review: false succeeds AND persists requireReview: false across prepareClosePrompt retries
    const skipRes = await h.mgr.send({
      from_session: DISPATCHER,
      target: 'T-442',
      intent: 'close_task',
      auto_close_authorized: true,
      require_review: false,
      tests_green: true,
      checks_evidence: 'npm test ok',
      message: 'Закрывай без ревью.',
    });
    expect(skipRes.ok).toBe(true);
    const retryPrepared = h.mgr.prepareClosePrompt(repo, 'T-442', TASK_SESS);
    expect(retryPrepared && 'prompt' in retryPrepared).toBe(true);

    // 4. Live voice mixed-question & ASR permissions work end-to-end across tasks (broad scope)
    h.mgr.onHumanMessage(DISPATCHER, 'Стой, запрещаю автозакрытие');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-442' })).toBe(false);

    h.mgr.onHumanMessage(DISPATCHER, 'я разрешаю автозакрытие, а почему не закрылась прошлая?');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-442' })).toBe(true);
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-499' })).toBe(true);

    h.mgr.onHumanMessage(DISPATCHER, 'отключи автозакрытие');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-499' })).toBe(false);

    h.mgr.onHumanMessage(DISPATCHER, 'даю разрешение на автозакрытие');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-499' })).toBe(true);

    h.mgr.onHumanMessage(DISPATCHER, 'без автозакрытия');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-499' })).toBe(false);

    h.mgr.onHumanMessage(DISPATCHER, 'закрыл следующую');
    expect(h.mgr.hasHumanCloseAuthorization(DISPATCHER, { root: repo, taskId: 'T-499' })).toBe(true);

    // 5. Fallback history scan opens chat history when cached closeAuth is absent
    const FRESH_DISP = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    h.sessions.set(FRESH_DISP, makeSession({ session_id: FRESH_DISP, chat: true, agent: 'codex' }));
    h.chats.set(FRESH_DISP, [
      { kind: 'user', id: 'u:hist', at: nowIso(), text: 'даю разрешение на автозакрытие, а почему раньше не работало?' },
    ]);
    openedHistoryFor = [];
    expect(h.mgr.hasHumanCloseAuthorization(FRESH_DISP, { root: repo, taskId: 'T-442' })).toBe(true);
    expect(openedHistoryFor).toContain(FRESH_DISP);

    // 6. CLI rejects conflicting --require-review and --skip-review together
    const prevQ = process.env.QED_SESSION;
    process.env.QED_SESSION = DISPATCHER;
    try {
      await expect(
        chatSendCommand('T-442', {
          text: 'Закрывай',
          close: true,
          authorized: true,
          requireReview: true,
          skipReview: true,
        }),
      ).rejects.toThrow(/--require-review.*--skip-review/i);
    } finally {
      if (prevQ === undefined) delete process.env.QED_SESSION;
      else process.env.QED_SESSION = prevQ;
    }
  });
});
