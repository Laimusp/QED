/**
 * The start of a deferred task end to end (T-202): the server with the real `qed` CLI (no fake runner) on a temporary
 * project — the pass finds the card that is due, makes the task's worktree, `qed start --timer` there takes the time off
 * the card and writes the note, the session's Claude Code (a fake) starts with `/qed-task T-NNN`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustDeferred } from '../shared/deferred-trust.js';
import { commit } from '../shared/git.js';
import { initCachedTestRepo } from '../../test/helpers/repo.js';
import { startedByTimer } from '../shared/schema.js';
import { newTask, readTask, taskPath } from '../shared/store.js';
import { ModelsService, parseModels } from './models.js';
import { startServer, type RunningServer } from './serve.js';
import { loadTask } from './state.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(here, '../../fixtures');
const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');
const ENV_KEYS = ['QED_CLAUDE_BIN', 'QED_FAKE_SLEEP_MS', 'QED_HOME', 'CLAUDE_CODE_SESSION_ID', 'QED_TASK', 'QED_PORT'] as const;

describe('a deferred task starts by itself: the server and the real CLI (T-202)', () => {
  let dir: string;
  let root: string;
  let srv: RunningServer;
  const logs: string[] = [];
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-отложенная-'));
    root = path.join(dir, 'repo');
    // the user's own ~/.qed stays out of it: recent projects, settings, the permissions of commands
    process.env.QED_HOME = path.join(dir, 'home');
    fs.mkdirSync(process.env.QED_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.QED_HOME, 'settings.json'), JSON.stringify({ time_zone: 'UTC' }));
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.QED_FAKE_SLEEP_MS = '20000';
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.QED_TASK;
    delete process.env.QED_PORT;
    // the fixture project: tasks share nothing — each gets its own worktree (`parallel.mode: worktree`)
    fs.cpSync(path.join(FIXTURES, 'repo'), root, { recursive: true });
    initCachedTestRepo(root);
    fs.writeFileSync(path.join(root, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
    commit(root, 'init');
    srv = await startServer({
      root,
      port: 0,
      staticDir: path.join(dir, 'no-ui'),
      recentFile: path.join(dir, 'recent.json'),
      settingsFile: path.join(process.env.QED_HOME, 'settings.json'),
      log: (l) => void logs.push(l),
      models: new ModelsService({ cwd: () => root, read: async () => ({ models: parseModels(JSON.parse(fs.readFileSync(path.join(FIXTURES, 'models-response.json'), 'utf8')))! }) }),
    });
  }, 60_000);

  afterAll(async () => {
    await srv?.close();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* a file of the worktree held a moment: the system's temp folder is swept anyway */
    }
  }, 60_000);

  it(
    'the pass starts the card that is due in its own worktree: the time goes, the note is written, the session is live; the one ahead waits',
    async () => {
      const due = newTask(root, { title: 'Проверить обновления', text: 'Проверить обновления\nсравнить журнал с вчерашним', start_at: '2026-01-01T10:00:00+03:00' });
      const foreign = newTask(root, { title: 'Чужая отложенная', text: 'Чужая отложенная', start_at: '2026-01-01T09:00:00+03:00' });
      const ahead = newTask(root, { title: 'Проверить через год', text: 'Проверить через год', start_at: `${new Date().getUTCFullYear() + 1}-06-01T10:00:00+03:00` });
      trustDeferred(root, due.id, due.start_at!);
      trustDeferred(root, ahead.id, ahead.start_at!);
      commit(root, 'отложенные задачи');
      expect(srv.app.sessions.liveForIn(root, due.id)).toBeUndefined();

      await srv.app.deferred.tick();

      // T-279 K1: untrusted card with past start_at was NOT started
      expect(srv.app.sessions.liveForIn(root, foreign.id)).toBeUndefined();
      expect(loadTask(root, foreign.id)).toMatchObject({ status: 'backlog', start_at: foreign.start_at });
      expect(fs.existsSync(path.join(root, '.qed', 'wt', foreign.id))).toBe(false);
      expect(logs.some((l) => l.includes(foreign.id) && l.includes('не ставилась по времени на этом ПК'))).toBe(true);

      const s = srv.app.sessions.liveForIn(root, due.id);
      expect(s, logs.slice(-8).join(' | ')).toBeDefined();
      const wt = path.join(root, '.qed', 'wt', due.id);
      expect(s).toMatchObject({ task: due.id, worktree: true, cwd: wt });
      // the card where it is live — the task's worktree: in work, no time, the note its session reads
      const card = readTask(wt, due.id);
      expect(card.status).toBe('doing');
      expect(card.start_at).toBeUndefined();
      expect(card.sessions).toEqual([s!.session_id]);
      expect(fs.readFileSync(taskPath(wt, due.id), 'utf8')).not.toContain('start_at');
      expect(startedByTimer(card)).toBe(true);
      expect(card.body).toMatch(/— отложенная задача запущена по времени 01\.01\.2026 в 07:00 UTC \(с опозданием на \d+ д(?: \d+ ч)?\): на старте без вопросов\n/);
      // the board shows that copy, so the next pass finds nothing due and starts nothing
      expect(loadTask(root, due.id)).toMatchObject({ status: 'doing' });
      expect(loadTask(root, due.id)?.start_at).toBeUndefined();
      expect(logs.some((l) => l.includes(`${due.id} «Проверить обновления»: запущена по времени (01.01.2026 в 07:00 UTC)`))).toBe(true);
      const said = logs.length;
      await srv.app.deferred.tick();
      expect(logs.slice(said).filter((l) => l.includes('по времени'))).toEqual([]);
      // the one ahead waits in the queue with its time
      expect(srv.app.sessions.liveForIn(root, ahead.id)).toBeUndefined();
      expect(loadTask(root, ahead.id)).toMatchObject({ status: 'backlog', start_at: ahead.start_at });
      expect(fs.existsSync(path.join(root, '.qed', 'wt', ahead.id))).toBe(false);
    },
    90_000,
  );
});
