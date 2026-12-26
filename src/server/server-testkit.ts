/**
 * HTTP + WS integration over a temporary copy of fixtures/repo. The `qed` CLI is replaced by an in-process
 * fake Runner (core/context commands live in other modules); `claude` is fixtures/fake-claude.mjs via QED_CLAUDE_BIN.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { makeTempDir } from '../../test/helpers/temp.js';
import type {
  AppState,
  TrustResponse,
  CreateSessionResponse,
  CreateSessionRequest,
  CreateTaskResponse,
  DeleteTaskResponse,
  ErrorResponse,
  HealthResponse,
  LinkWaitResponse,
  ModelsResponse,
  PatchTaskResponse,
  PickRepoResponse,
  ProjectPrefs,
  RecentReposResponse,
  ReleaseRun,
  ServerMessage,
  TaskResponse,
  SessionInfo,
  SettingsResponse,
} from '../shared/api.js';
import { DRAFT_TEXT_MAX, END_REASON_TASK_CLOSED, PINNED_MAX, TASK_TEXT_MAX, agentOf, chatHooks } from '../shared/api.js';
import { commit, git, gitOk, initTestRepo, isRepo } from '../shared/git.js';
import {
  ensureGitignore,
  ensureLayout,
  listRecordsForTask,
  newTask,
  readRecord,
  readSession,
  readTask,
  releaseDir,
  sessionPath,
  setTaskStatus,
  taskPath,
  textSha,
  writeFileAtomic,
  writeRecord,
  writeRelease,
  writeReview,
  worktreePath,
  writeSession,
  writeTask,
} from '../shared/store.js';
import type { RunSelfResult } from '../shared/self.js';
import { TASK_STATUS_LABEL, taskRef } from '../shared/labels.js';
import { mskIso } from '../shared/startat.js';
import { DONE_MARKER_RE, nowIso, type DecisionRecord, type Task } from '../shared/schema.js';
import { STATE_SETTLE_MS } from './app.js';
import { journalFile } from './chat/paths.js';
import { DIAG_WHAT_MAX } from './diag.js';
import { isLiveState } from './graph.js';
import { ModelsService, parseModels } from './models.js';
import { readProjects } from './projects.js';
import type { FolderPicker, PickOptions, PickResult } from './picker.js';
import type { Runner } from './runner.js';
import { resolveServeRoot, startServer, type RunningServer } from './serve.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(here, '../../fixtures');
export const FAKE_CLAUDE = path.join(FIXTURES, 'fake-claude.mjs');
export const WIN = process.platform === 'win32';

// ---------- fake `qed` CLI (in-process) --------------------------------------------------------------

export interface Fake extends Runner {
  calls: string[][];
  failLink: boolean;
  /** this many next `qed link` calls drop their answer as `qed link` does for a text changed meanwhile (T-107) */
  linkStale: number;
  /** `qed link` waits for this promise (when set) before writing — lets a test order link vs. session open */
  linkGate: Promise<void> | null;
  /** `qed link` finds the task an analysis (when set), as the search sets the kind of a new task */
  linkKind?: 'analysis';
  /** `qed init` prints no JSON (only the stderr warning) */
  initPlain: boolean;
  /** a command waits for its promise (when set) before it runs — holds a project's queue of CLI calls */
  gates: Partial<Record<string, Promise<void>>>;
  /** `qed done --defer-release` answers with this `release_from.base` (undefined — no release to run) */
  releaseBase?: string;
  /** `qed release run` refuses (the release failed) */
  failRelease?: boolean;
  /** `qed start` succeeds with this warning on stderr (T-225: work of the task left in the main checkout) */
  startWarn?: string;
}

/** «Связи» the fake `qed link` writes — the format of src/context/link.ts (plan §4): kind, number with title, reason. */
export const FAKE_LINKS = '- входит в T-002 «Кэш ответов API» — тест\n- связана с T-001 «Хранилище задач и решений в репо» — то же хранилище';

export function fakeRunner(): Fake {
  const ok = (stdout = ''): RunSelfResult => ({ code: 0, stdout, stderr: '' });
  const refuse = (...lines: string[]): RunSelfResult => ({ code: 1, stdout: '', stderr: lines.join('\n') + '\n' });
  const fake: Fake = {
    calls: [],
    failLink: false,
    linkStale: 0,
    linkGate: null,
    initPlain: false,
    gates: {},
    async run(args) {
      fake.calls.push(args);
      const gate = fake.gates[args[0]];
      if (gate) await gate;
      const ri = args.indexOf('--repo');
      const root = ri >= 0 ? args[ri + 1] : null;
      if (!root) return { code: 2, stdout: '', stderr: 'нет --repo' };
      const [cmd, a1] = args;
      const json = args.includes('--json');
      try {
        switch (cmd) {
          case 'new': {
            // commander semantics: the text comes after `--` (it may start with a dash)
            const dd = args.indexOf('--');
            const text = dd >= 0 ? args[dd + 1] : a1;
            if (!text || (dd < 0 && text.startsWith('-'))) return { code: 2, stdout: '', stderr: `error: unknown option '${text}'` };
            const ti = args.indexOf('--tags');
            const t = newTask(root, { title: text.split('\n')[0].slice(0, 80), text, tags: ti >= 0 ? args[ti + 1].split(',') : [] });
            return ok(json ? JSON.stringify({ id: t.id, task: t }) : `${t.id}\n`);
          }
          case 'link': {
            await new Promise((r) => setTimeout(r, 50));
            if (fake.linkGate) await fake.linkGate;
            const t = readTask(root, a1);
            if (fake.linkStale > 0) {
              fake.linkStale--;
              return refuse(`поиск связей для ${a1}: текст задачи изменился, пока искались связи — ответ по прежнему тексту отброшен (повторить — qed link ${a1})`);
            }
            if (fake.failLink) {
              writeTask(root, { ...t, linked: false });
              return refuse(`${a1}: Claude не ответил за 90 с`);
            }
            writeTask(root, {
              ...t,
              ...(fake.linkKind && { kind: fake.linkKind }),
              parent: 'T-002',
              related: ['T-001'],
              linked: true,
              link_reasons: { 'T-002': 'тест', 'T-001': 'то же хранилище' },
              body: t.body.replace('## Связи\n', `## Связи\n${FAKE_LINKS}\n`),
            });
            return ok();
          }
          case 'start': {
            const t = readTask(root, a1);
            const si = args.indexOf('--session');
            const sid = si >= 0 ? args[si + 1] : null;
            if (t.status !== 'doing') {
              const open = t.depends_on.filter((d) => {
                try {
                  return readTask(root, d).status !== 'done';
                } catch {
                  return false;
                }
              });
              if (open.length && !args.includes('--force') && !args.includes('--now') && !args.includes('--timer')) return refuse(...open.map((d) => `зависимость ${d} не закрыта`));
            }
            // core `qed start --timer` (T-202): only a task in the queue that waits for its time; any start takes the time away
            if (args.includes('--timer') && (t.status === 'doing' || !t.start_at)) return refuse(`${taskRef(t.id, t.title)} не ждёт запуска по времени`);
            const { start_at: _gone, ...card } = t;
            writeTask(root, { ...card, status: 'doing', sessions: sid && !t.sessions.includes(sid) ? [...t.sessions, sid] : t.sessions });
            if (fake.startWarn) return { code: 0, stdout: json ? '{"ok":true}' : '', stderr: `${fake.startWarn}\n` };
            return ok(json ? '{"ok":true}' : '');
          }
          case 'defer': {
            // core `qed defer <task> --off`: the start time goes, the card stays in the queue
            const { start_at: _gone, ...card } = readTask(root, a1);
            return ok(JSON.stringify(writeTask(root, card)));
          }
          case 'pause':
            setTaskStatus(root, a1, 'backlog');
            return ok();
          case 'drop': {
            const t = readTask(root, a1);
            writeTask(root, { ...t, status: 'dropped', body: `${t.body}\n- причина: ${args[args.indexOf('--reason') + 1]}\n` });
            return ok();
          }
          case 'delete': {
            // core `qed delete <task> --json`: a task in the queue or in work; the card goes, the JSON names its sessions
            const t = readTask(root, a1);
            if (t.status !== 'backlog' && t.status !== 'doing') return refuse(`${taskRef(t.id, t.title)} ${TASK_STATUS_LABEL[t.status]} — удалить можно только задачу из очереди или в работе`);
            fs.rmSync(taskPath(root, a1));
            return ok(JSON.stringify({ id: t.id, title: t.title, worktree: false, branch: false, sessions: t.sessions, unlinked: [], committed: [], warnings: [] }));
          }
          case 'close-request':
            return ok(JSON.stringify({ action: 'direct', generation: 'test-request', message: 'просьба сохранена' }));
          case 'session-finish': {
            const t = readTask(root, a1);
            return ok(JSON.stringify({ settled: t.status === 'done' && t.merge === 'none' }));
          }
          case 'done': {
            if (!listRecordsForTask(root, a1).some((r) => r.status !== 'draft')) return refuse('нет записи решения со status ≠ draft');
            setTaskStatus(root, a1, 'done');
            const from = fake.releaseBase !== undefined && args.includes('--defer-release') ? { root, base: fake.releaseBase } : null;
            return ok(json ? JSON.stringify({ release_from: from, release: null }) : '');
          }
          case 'release':
            return fake.failRelease ? refuse('ветка влита, но проект не выложен: шаг «сборка» — код выхода 1') : ok('{}');
          case 'init': {
            // core `qed init --json`: layout + .gitignore, JSON with `git`, a stderr warning when not a git repo
            const created = ensureLayout(root);
            ensureGitignore(root);
            const g = isRepo(root);
            const warn = g ? '' : 'папка не репозиторий git: коммиты и слияние веток работать не будут\n';
            // fake.initPlain: an output without JSON — the server falls back to the warning text
            if (fake.initPlain) return { code: 0, stdout: '', stderr: warn };
            return { code: 0, stdout: JSON.stringify({ root, created, gitignore: true, index: true, git: g }), stderr: warn };
          }
          case 'accept': {
            const rec = readRecord(root, a1);
            writeRecord(root, { ...rec, human_reviewed: true });
            return ok(json ? JSON.stringify({ id: rec.id, human_reviewed: true }) : `${rec.id}: human_reviewed: true\n`);
          }
          case 'kind': {
            // core `qed kind <task> <kind>`: a closed or cancelled task refuses; the kind goes in with the hand flag
            const t = readTask(root, a1);
            if (t.status === 'done' || t.status === 'dropped')
              return refuse(`${taskRef(t.id, t.title)} ${TASK_STATUS_LABEL[t.status]} — вид можно менять, только пока задача в очереди или в работе`);
            const next: Task = { ...t, kind_manual: true };
            if (args[2] === 'analysis') next.kind = 'analysis';
            else delete next.kind;
            return ok(JSON.stringify(writeTask(root, next)));
          }
          case 'edit': {
            // context `qed edit <task> --no-ai --json --repo <dir> -- <text>`: only a task in the queue, a changed text;
            // «Задача» replaced, the title from its first line, the found links dropped, `linked: false`
            const t = readTask(root, a1);
            const text = args[args.indexOf('--') + 1];
            const current = /## Задача\n([\s\S]*?)\n(?=\n## )/.exec(t.body)?.[1].trim() ?? '';
            if (t.status !== 'backlog') return refuse(`${taskRef(t.id, t.title)} ${TASK_STATUS_LABEL[t.status]} — текст меняют, только пока задача в очереди`);
            const bi = args.indexOf('--base-sha');
            if (bi >= 0 && args[bi + 1] !== textSha(current)) return refuse(`${taskRef(t.id, t.title)}: текст задачи изменили, пока его правили → открой правку заново`);
            if (current === text) return refuse(`${taskRef(t.id, t.title)}: текст не изменился — сохранять нечего`);
            const next: Task = {
              ...t,
              title: text.split('\n')[0].slice(0, 60),
              parent: null,
              depends_on: [],
              related: [],
              tags: [],
              linked: false,
              body: t.body.replace(/## Задача\n[\s\S]*?\n(?=\n## )/, `## Задача\n${text}\n`).replace(`${FAKE_LINKS}\n`, ''),
            };
            delete next.link_reasons;
            delete next.link_conflicts;
            return ok(JSON.stringify({ ok: true, task: writeTask(root, next), link: null }));
          }
          case 'unuse': {
            // context `qed unuse <task> <record> --json`: stdout {ok, task, builds_on} | {ok:false, task, error}, the refusal
            // line in stderr too; the server reads neither JSON — it re-reads the card, a refusal reaches it through stderr
            const t = readTask(root, a1);
            const record = args.at(-1); // `qed unuse <task> --json --repo <dir> -- <record>`
            const left = (t.builds_on ?? []).filter((b) => b.decision !== record);
            if (left.length === (t.builds_on ?? []).length) {
              const error = `${taskRef(t.id, t.title)} не опирается на ${record}`;
              return { code: 1, stdout: JSON.stringify({ ok: false, task: a1, error }), stderr: `${error}\n` };
            }
            const next: Task = { ...t, builds_on: left };
            if (!left.length) delete next.builds_on;
            writeTask(root, next);
            return ok(JSON.stringify({ ok: true, task: a1, builds_on: left }));
          }
          default:
            return { code: 2, stdout: '', stderr: `unknown command ${cmd}` };
        }
      } catch (e) {
        return { code: 2, stdout: '', stderr: (e as Error).message };
      }
    },
  };
  return fake;
}

// ---------- fake folder dialog ------------------------------------------------------------------------

export interface FakePicker extends FolderPicker {
  /** what the next dialog returns */
  next: PickResult;
  /** when set, the dialog stays «open» until it resolves */
  gate: Promise<void> | null;
  calls: PickOptions[];
}

export function fakePicker(): FakePicker {
  const p: FakePicker = {
    available: true,
    next: { path: null },
    gate: null,
    calls: [],
    async pick(opts) {
      p.calls.push(opts);
      if (p.gate) await p.gate;
      return p.next;
    },
  };
  return p;
}

// ---------- helpers ---------------------------------------------------------------------------------

export interface Conn {
  ws: WebSocket;
  all: ServerMessage[];
  send(m: unknown): void;
  waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => m is T, timeoutMs?: number): Promise<T>;
  wait(pred: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage>;
  close(): void;
}

export async function connect(url: string, headers?: Record<string, string>): Promise<Conn> {
  const ws = new WebSocket(url, { headers });
  const all: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  let cursor = 0;
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    all.push(m);
    for (const w of [...waiters]) {
      if (w.pred(m)) {
        waiters.splice(waiters.indexOf(w), 1);
        cursor = all.length;
        w.resolve(m);
      }
    }
  });
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const wait = (pred: (m: ServerMessage) => boolean, timeoutMs = 10_000): Promise<ServerMessage> => {
    for (let i = cursor; i < all.length; i++) {
      if (pred(all[i])) {
        cursor = i + 1;
        return Promise.resolve(all[i]);
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.splice(waiters.findIndex((w) => w.resolve === done), 1);
        const brief = (m: ServerMessage) =>
          m.type === 'session' ? `session(${m.session.session_id.slice(0, 8)}:${m.session.state}:${m.session.task})` : m.type === 'task' ? `task(${m.task.id})` : m.type;
        reject(new Error(`ws: не дождался сообщения за ${timeoutMs} мс; получено: ${all.map(brief).join(',')}`));
      }, timeoutMs);
      const done = (m: ServerMessage) => {
        clearTimeout(timer);
        resolve(m);
      };
      waiters.push({ pred, resolve: done });
    });
  };
  return {
    ws,
    all,
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor: (pred, timeoutMs) => wait(pred, timeoutMs) as never,
    wait,
    close: () => ws.close(),
  };
}

/** HTTP status the server answered a WS upgrade with (403 for a refused Origin); rejects when the socket opens. */
export function wsUpgradeStatus(url: string, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(url, { headers: { Origin: origin } });
    s.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      s.terminate();
    });
    s.on('open', () => {
      s.close();
      reject(new Error('принят'));
    });
    s.on('error', reject);
  });
}

export const isType =
  <K extends ServerMessage['type']>(type: K) =>
  (m: ServerMessage): m is Extract<ServerMessage, { type: K }> =>
    m.type === type;

export async function api<T = unknown>(base: string, method: string, p: string, body?: unknown, raw?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: T; text: string }> {
  let res: Response;
  try {
    res = await fetch(base + p, {
      method,
      headers: { ...(body !== undefined || raw !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // «fetch failed» alone does not say which request (T-150: a rare ECONNRESET, its request unknown)
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`${method} ${p}: ${(e as Error).message}${cause ? ` — ${cause.code ?? cause.message}` : ''}`, { cause: e });
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed as T, text };
}

export const strip = (s: string) => s.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

/** The fixture repo with one commit, in `parallel.mode: shared`: sessions in these tests are about the pty and the
 *  hooks, not the folder — the worktree tests switch the mode themselves (`setMode`). */
export function makeRepo(prefix: string): string {
  const root = makeTempDir(prefix);
  return copyCachedRepo(
    'server-shared-fixture',
    (dir) => {
      fs.cpSync(path.join(FIXTURES, 'repo'), dir, { recursive: true });
      const cfg = path.join(dir, '.qed', 'config.yaml');
      fs.writeFileSync(cfg, fs.readFileSync(cfg, 'utf8').replace('mode: worktree', 'mode: shared'));
      initTestRepo(dir);
      fs.writeFileSync(path.join(dir, '.gitignore'), '.qed/sessions/\n.qed/wt/\n');
      commit(dir, 'init');
    },
    root,
  );
}
