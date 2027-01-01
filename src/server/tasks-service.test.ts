import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerMessage } from '../shared/api.js';
import type { DecisionRecord } from '../shared/schema.js';
import { newTask, writeRecord, writeTask } from '../shared/store.js';
import { trustCommands } from '../shared/trust.js';
import { App } from './app.js';
import { journalFile } from './chat/paths.js';
import type { PtyBackend, PtySpawnOptions } from './pty.js';
import type { Runner } from './runner.js';
import type { TasksService } from './tasks-service.js';

class StubPty extends EventEmitter implements PtyBackend {
  spawn(_o: PtySpawnOptions): { pid: number } {
    return { pid: 1234 };
  }
  has(): boolean {
    return false;
  }
  isLive(): boolean {
    return false;
  }
  pid(): number | undefined {
    return undefined;
  }
  wasKilled(): boolean {
    return false;
  }
  liveIds(): string[] {
    return [];
  }
  write(): boolean {
    return false;
  }
  resize(): boolean {
    return false;
  }
  scrollback(): Buffer {
    return Buffer.alloc(0);
  }
  async snapshot() {
    return null;
  }
  async screen() {
    return null;
  }
  kill(): boolean {
    return false;
  }
  release(): void {}
  killAll(): void {}
}

const dirs: string[] = [];
const apps: App[] = [];

afterEach(async () => {
  for (const a of apps.splice(0)) await a.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeProject(parent: string, name: string, config = 'version: 1\n'): string {
  const root = path.join(parent, name);
  fs.mkdirSync(path.join(root, '.qed', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(root, '.qed', 'decisions'), { recursive: true });
  fs.mkdirSync(path.join(root, '.qed', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(root, '.qed', 'config.yaml'), config);
  return root;
}

function makeApp(dir: string, runner: Runner) {
  const app = new App({
    port: 0,
    pty: new StubPty(),
    watch: false,
    mergeRetryMs: 0,
    runner,
    recentFile: path.join(dir, 'recent.json'),
    settingsFile: path.join(dir, 'settings.json'),
    log: () => undefined,
  });
  apps.push(app);
  return app;
}

describe('TasksService cross-repo createTask, pendingReleasesIn & removeJournals (T-427)', () => {
  it('reads card and starts qed link in the original project when setRepo switches mid-createTask', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tasks-create-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');
    // Project B already has its own T-001 so a wrong lookup against ctx.root would return B's card
    newTask(repoB, { title: 'Чужая задача проекта B' });

    type RunOut = Awaited<ReturnType<Runner['run']>>;
    let newEntered!: () => void;
    const onNewEntered = new Promise<void>((r) => {
      newEntered = r;
    });
    let finishNew!: (r: RunOut) => void;
    const newHold = new Promise<RunOut>((r) => {
      finishNew = r;
    });
    let finishLink!: (r: RunOut) => void;
    const linkHold = new Promise<RunOut>((r) => {
      finishLink = r;
    });
    const linkCalls: Array<{ args: string[]; cwd?: string }> = [];

    const runner: Runner = {
      run: async (args, opts) => {
        if (args[0] === 'new') {
          newTask(repoA, { title: 'Новая задача проекта A' });
          newEntered();
          return newHold;
        }
        if (args[0] === 'link') {
          linkCalls.push({ args: [...args], cwd: opts?.cwd });
          return linkHold;
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const app = makeApp(dir, runner);
    await app.setRepo(repoA);

    const creating = app.createTask({ text: 'Новая задача проекта A' });
    await onNewEntered;

    // Switch the board to repoB while `qed new` for repoA is still running
    await app.setRepo(repoB);
    const broadcastsOnB: ServerMessage[] = [];
    const onBroadcast = (msg: ServerMessage) => broadcastsOnB.push(msg);
    app.on('message', onBroadcast);

    finishNew({ code: 0, stdout: JSON.stringify({ id: 'T-001' }), stderr: '' });
    const res = await creating;

    // Card must come from repoA, not repoB
    expect(res.task.id).toBe('T-001');
    expect(res.task.title).toBe('Новая задача проекта A');
    // No task/images/state broadcast leaked to repoB
    expect(broadcastsOnB).toEqual([]);
    // `qed link` must start for repoA, never repoB
    expect(linkCalls).toHaveLength(1);
    expect(linkCalls[0].args).toEqual(['link', 'T-001', '--repo', repoA]);
    expect(linkCalls[0].cwd).toBe(repoA);
    // Linking state belongs strictly to repoA, not the currently open repoB
    expect(app.linkingIds()).toEqual([]);
    expect(await app.waitLink('T-001', repoA, 0)).toEqual({ linking: true, waited: false });
    expect(await app.waitLink('T-001', repoB, 0)).toEqual({ linking: false, waited: false });

    finishLink({ code: 0, stdout: '{}', stderr: '' });
    await new Promise((r) => setTimeout(r, 15));
    expect(broadcastsOnB.some((m) => m.type === 'link-result' || m.type === 'task')).toBe(false);
    expect(await app.waitLink('T-001', repoA, 0)).toEqual({ linking: false, waited: false });
    app.off('message', onBroadcast);
  });

  it('includes in-flight pending releases in buildState().releases for the matching project only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tasks-rel-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a', 'version: 1\nrelease:\n  mode: command\n  command: echo deploy\n');
    const repoB = makeProject(dir, 'repo-b');
    trustCommands(repoA, [{ kind: 'release', command: 'echo deploy' }]);

    type RunOut = Awaited<ReturnType<Runner['run']>>;
    let finishRelease!: (r: RunOut) => void;
    const releaseHold = new Promise<RunOut>((r) => {
      finishRelease = r;
    });
    const runner: Runner = {
      run: (args) => (args[0] === 'release' ? releaseHold : Promise.resolve({ code: 0, stdout: '{}', stderr: '' })),
    };

    const app = makeApp(dir, runner);
    await app.setRepo(repoA);

    const tasksSvc = (app as unknown as { tasksService: TasksService }).tasksService;
    const releasing = tasksSvc.releaseInBackground(repoA, 'T-001', { root: repoA, base: '' });

    // Before `.qed/release/T-001.json` exists on disk, buildState().releases must expose the pending running entry
    const stateA = app.buildState();
    expect(stateA.releases).toEqual([expect.objectContaining({ task: 'T-001', status: 'running' })]);

    // Pending release for repoA must not appear in repoB's state
    await app.setRepo(repoB);
    expect(app.buildState().releases).toEqual([]);

    await app.setRepo(repoA);
    finishRelease({ code: 0, stdout: '{}', stderr: '' });
    await releasing;
    expect(app.buildState().releases).toEqual([]);
  });

  it('removes only UUID Claude Code journals on deleteTask and never deletes non-UUID sibling folders', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tasks-del-'));
    dirs.push(dir);
    const claudeHome = path.join(dir, 'claude-home');
    fs.mkdirSync(claudeHome, { recursive: true });
    const prevClaudeHome = process.env.QED_CLAUDE_HOME;
    process.env.QED_CLAUDE_HOME = claudeHome;

    try {
      const repoA = makeProject(dir, 'repo-a');
      const validUuid = '11111111-2222-4333-8444-555555555555';
      const card = newTask(repoA, { title: 'Удаляемая задача' });
      writeTask(repoA, { ...card, sessions: [validUuid, 'memory'] });

      const validJournal = journalFile(repoA, validUuid);
      const validFolder = validJournal.slice(0, -'.jsonl'.length);
      const projectDir = path.dirname(validJournal);
      const memoryDir = path.join(projectDir, 'memory');
      const memoryFile = path.join(memoryDir, 'MEMORY.md');
      const memoryJsonl = path.join(projectDir, 'memory.jsonl');
      fs.mkdirSync(validFolder, { recursive: true });
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.writeFileSync(validJournal, '{}\n');
      fs.writeFileSync(memoryFile, '# keep me\n');
      fs.writeFileSync(memoryJsonl, '{}\n');

      const runner: Runner = {
        run: async (args) => {
          if (args[0] === 'delete') {
            return { code: 0, stdout: JSON.stringify({ sessions: [validUuid, 'memory'], warnings: [] }), stderr: '' };
          }
          return { code: 0, stdout: '{}', stderr: '' };
        },
      };

      const app = makeApp(dir, runner);
      await app.setRepo(repoA);

      await app.deleteTask(card.id);

      expect(fs.existsSync(validJournal)).toBe(false);
      expect(fs.existsSync(validFolder)).toBe(false);
      // Non-UUID sibling directories/files such as `memory` must never be removed
      expect(fs.existsSync(memoryFile)).toBe(true);
      expect(fs.existsSync(memoryJsonl)).toBe(true);
    } finally {
      if (prevClaudeHome === undefined) delete process.env.QED_CLAUDE_HOME;
      else process.env.QED_CLAUDE_HOME = prevClaudeHome;
    }
  });

  it('reads updated card/record from original root and skips cross-repo broadcasts on patchTask, acceptRecord and deleteTask', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-tasks-cross-'));
    dirs.push(dir);
    const repoA = makeProject(dir, 'repo-a');
    const repoB = makeProject(dir, 'repo-b');

    const cardA = writeTask(repoA, { ...newTask(repoA, { title: 'Задача A' }), status: 'doing' });
    newTask(repoB, { title: 'Чужая задача B' });

    const recId = 'D-2026-12-31-T001';
    const makeRec = (title: string, status: DecisionRecord['status'] = 'provisional'): DecisionRecord => ({
      id: recId,
      task: 'T-001',
      title,
      date: '2026-12-31',
      class: 1,
      status,
      confidence: 'high',
      supersedes: [],
      files: [],
      tags: [],
      keywords: [],
      reusable: true,
      revisit_when: '',
      model: 'test',
      human_reviewed: false,
      body: `## Решение\n${title}\n`,
      path: '',
    });
    const recA = writeRecord(repoA, makeRec('Запись A'));
    writeRecord(repoB, makeRec('Чужая запись B'));

    type RunOut = Awaited<ReturnType<Runner['run']>>;
    let entered!: () => void;
    let release!: (r: RunOut) => void;
    let nextEntered = new Promise<void>((r) => {
      entered = r;
    });
    let nextHold = new Promise<RunOut>((r) => {
      release = r;
    });
    const resetGate = () => {
      nextEntered = new Promise<void>((r) => {
        entered = r;
      });
      nextHold = new Promise<RunOut>((r) => {
        release = r;
      });
    };

    const runner: Runner = {
      run: async (args) => {
        if (args[0] === 'pause') {
          writeTask(repoA, { ...cardA, status: 'backlog' });
          entered();
          return nextHold;
        }
        if (args[0] === 'accept') {
          writeRecord(repoA, { ...recA, title: 'Принятая запись A', status: 'accepted' });
          writeTask(repoA, { ...cardA, status: 'backlog', decisions: [recId] });
          entered();
          return nextHold;
        }
        if (args[0] === 'delete') {
          entered();
          return nextHold;
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    };

    const app = makeApp(dir, runner);
    await app.setRepo(repoA);

    // 1) patchTask(pause): switch A -> B while CLI runs
    const pausing = app.patchTask('T-001', { action: 'pause' });
    await nextEntered;
    await app.setRepo(repoB);
    const msgsB: ServerMessage[] = [];
    const onMsg = (m: ServerMessage) => msgsB.push(m);
    app.on('message', onMsg);

    release({ code: 0, stdout: '{}', stderr: '' });
    const pauseRes = await pausing;
    expect(pauseRes.task.title).toBe('Задача A');
    expect(pauseRes.task.status).toBe('backlog');
    expect(msgsB).toEqual([]);

    // 2) acceptRecord: switch A -> B while `qed accept` runs
    app.off('message', onMsg);
    await app.setRepo(repoA);
    resetGate();
    const accepting = app.patchTask('T-001', { action: 'accept', record: recId });
    await nextEntered;
    await app.setRepo(repoB);
    msgsB.length = 0;
    app.on('message', onMsg);

    release({ code: 0, stdout: '{}', stderr: '' });
    const acceptRes = await accepting;
    expect(acceptRes.task.title).toBe('Задача A');
    expect(acceptRes.messages.join('\n')).toContain('Принятая запись A');
    expect(msgsB).toEqual([]);

    // 3) deleteTask (failure code=1 AND success code=0): switch A -> B while `qed delete` runs
    app.off('message', onMsg);
    await app.setRepo(repoA);
    resetGate();
    const failingDelete = app.deleteTask('T-001');
    await nextEntered;
    await app.setRepo(repoB);
    msgsB.length = 0;
    app.on('message', onMsg);

    release({ code: 1, stdout: '', stderr: 'занято' });
    await expect(failingDelete).rejects.toMatchObject({ status: 409 });
    expect(msgsB).toEqual([]);

    app.off('message', onMsg);
    await app.setRepo(repoA);
    resetGate();
    const deleting = app.deleteTask('T-001');
    await nextEntered;
    await app.setRepo(repoB);
    msgsB.length = 0;
    app.on('message', onMsg);

    release({ code: 0, stdout: JSON.stringify({ sessions: [], warnings: [] }), stderr: '' });
    await deleting;
    expect(msgsB).toEqual([]);
    // repoB's T-001 must remain untouched
    expect(app.buildState().tasks.map((t) => t.title)).toEqual(['Чужая задача B']);
    app.off('message', onMsg);
  });
});
