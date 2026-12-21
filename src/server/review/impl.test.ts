import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ValidationFailure, buildProgram } from '../../cli.js';
import { claimsDone } from '../../shared/schema.js';
import { PACKAGE_ROOT } from '../../shared/self.js';
import { readReview, writeReview } from '../../shared/store.js';
import { killChild } from '../proc.js';
import { stopReview, type ReviewShow } from './impl.js';
import { lockPath } from './run.js';
import { snapshotsDir } from './snapshot.js';
import { FAKE_AGY, FAKE_CODEX, makeProject, pidGone, tmp, type Project } from './testkit.js';

const ENV_KEYS = ['QED_CODEX_BIN', 'QED_AGY_BIN', 'QED_HOME', 'FAKE_DUMP', 'FAKE_CODEX', 'FAKE_AGY', 'QED_PORT'] as const;
const saved: Record<string, string | undefined> = {};
const made: string[] = [];
beforeAll(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.QED_CODEX_BIN = FAKE_CODEX;
  process.env.QED_AGY_BIN = FAKE_AGY;
});
afterEach(() => {
  for (const k of ['FAKE_CODEX', 'FAKE_AGY', 'QED_PORT'] as const) delete process.env[k];
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function project(o: Parameters<typeof makeProject>[0] = { worktree: true }): Project {
  const p = makeProject(o);
  const home = tmp('qed-review-home-');
  const dump = tmp('qed-review-dump-');
  process.env.QED_HOME = home;
  process.env.FAKE_DUMP = dump;
  made.push(p.root, home, dump, snapshotsDir(p.root));
  return p;
}

/** `qed …` in this process: what it printed (stdout lines) or what it threw. */
async function qed(args: string[]): Promise<{ out: string[]; error: unknown }> {
  const out: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(' '));
  try {
    await buildProgram().parseAsync(['node', 'qed', ...args]);
    return { out, error: null };
  } catch (e) {
    return { out, error: e };
  } finally {
    console.log = orig;
  }
}

describe('qed review (the command)', () => {
  it('--run, --show, --outcome, --show --take: the whole cycle from the task worktree', async () => {
    const p = project();
    const run = await qed(['--repo', p.task, 'review', p.id, '--run', '--helpers', 'codex,antigravity', '--agy-model', 'm-high', '--json']);
    expect(run.error).toBeNull();
    const ran = JSON.parse(run.out.join('\n')) as { review: { status: string } };
    expect(ran.review.status).toBe('ok');

    const show = await qed(['--repo', p.task, 'review', p.id, '--show', '--json']);
    const s = JSON.parse(show.out.join('\n')) as ReviewShow;
    expect(s.review?.status).toBe('ok');
    expect(s.running).toBe(false);
    expect(s.snapshot_dir && fs.existsSync(path.join(s.snapshot_dir, '.qed-review.md'))).toBe(true);
    expect(s.task_file && fs.existsSync(s.task_file)).toBe(true);
    expect(Object.keys(s.answers).sort()).toEqual(['antigravity', 'codex']);
    for (const f of Object.values(s.answers)) expect(path.isAbsolute(f!) && fs.existsSync(f!)).toBe(true);

    const text = await qed(['--repo', p.task, 'review', p.id, '--show']);
    expect(text.out[0]).toMatch(/^второе мнение T-001 «Сделать сложение»: ответили · круг 1 · \d\d:\d\d$/);
    // the seconds are the fake's real time: under a full parallel run it answers in 2 s and more
    expect(text.out.some((l) => /^Codex: ответил за \d+ с — 1 блокирующее, 1 серьёзное, 1 мелкое$/.test(l)), text.out.join('\n')).toBe(true);
    expect(text.out.some((l) => l.startsWith('итог разбора не записан'))).toBe(true);
    for (const l of text.out) expect(claimsDone(l), l).toBe(false);

    const outcome = await qed(['--repo', p.task, 'review', p.id, '--outcome', '--accepted', '2', '--rejected', '1', '--summary', 'исправлен знак в b']);
    expect(outcome.error).toBeNull();
    expect(outcome.out).toEqual(['итог разбора записан: принято 2, отклонено 1 — исправлен знак в b']);
    const r = readReview(p.root, p.id)!;
    expect(r.outcome).toMatchObject({ accepted: 2, rejected: 1, summary: 'исправлен знак в b' });
    expect(r.delivered).toBeTruthy(); // an outcome means the answers were taken

    const bad = await qed(['--repo', p.task, 'review', p.id, '--outcome', '--accepted', 'два', '--rejected', '1']);
    expect(bad.error).toBeInstanceOf(ValidationFailure);
  });

  it('--show --take marks the answers taken; without a review — one line', async () => {
    const p = project();
    const none = await qed(['--repo', p.root, 'review', p.id, '--show']);
    expect(none.out).toEqual(['второго мнения у T-001 «Сделать сложение» ещё не было']);
    await qed(['--repo', p.root, 'review', p.id, '--run', '--helpers', 'codex', '--json']);
    expect(readReview(p.root, p.id)?.delivered).toBeUndefined();
    await qed(['--repo', p.root, 'review', p.id, '--show', '--take']);
    expect(readReview(p.root, p.id)?.delivered).toBeTruthy();
  });

  it('refusals are exit 1 (ValidationFailure), the models failing exit 2 (Error)', async () => {
    const p = project();
    for (const args of [
      ['review', 'T-1', '--show'],
      ['review', p.id, '--round', '3'],
      ['review', p.id, '--run', '--helpers', 'gpt'],
      ['review', p.id, '--run', '--skip', 'codex'],
      ['review', p.id, '--stop'],
      ['review', p.id, '--show', '--stop'],
      ['review', p.id, '--outcome', '--accepted', '1', '--rejected', '0'],
    ]) {
      const r = await qed(['--repo', p.root, ...args]);
      expect(r.error, args.join(' ')).toBeInstanceOf(ValidationFailure);
      for (const l of (r.error as ValidationFailure).lines) expect(claimsDone(l), l).toBe(false);
    }
    process.env.FAKE_CODEX = 'crash';
    const failed = await qed(['--repo', p.root, 'review', p.id, '--run', '--helpers', 'codex']);
    expect(failed.error).toBeInstanceOf(Error);
    expect(failed.error).not.toBeInstanceOf(ValidationFailure);
    expect((failed.error as Error).message).toBe('второе мнение: ответа нет — ни одна модель не ответила');
    expect(failed.out.some((l) => l.startsWith('Codex: не ответил — нет связи с OpenAI'))).toBe(true);
  });

  it('--skip names a model left out and why; --helpers limits who runs', async () => {
    const p = project();
    const r = await qed(['--repo', p.root, 'review', p.id, '--run', '--helpers', 'codex,antigravity', '--skip', 'antigravity=Antigravity: не выполнен вход → набери agy', '--json']);
    expect(r.error).toBeNull();
    const review = readReview(p.root, p.id)!;
    expect(review.helpers.map((h) => [h.id, h.status])).toEqual([
      ['codex', 'ok'],
      ['antigravity', 'skipped'],
    ]);
    expect(review.helpers[1].reason).toBe('Antigravity: не выполнен вход → набери agy');
  });
});

describe('qed review from a session of the board', () => {
  let server: http.Server;
  let port = 0;
  let current = '';
  let answer: { status: number; body: unknown } = { status: 202, body: {} };
  const posts: Array<{ url: string; body: unknown }> = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        if (req.url === '/api/repos') {
          res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ current, recent: [] }));
          return;
        }
        posts.push({ url: req.url ?? '', body: data ? JSON.parse(data) : null });
        res.writeHead(answer.status, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('the board shows this project: the server runs it, the command does not wait; the worktree names the main checkout', async () => {
    const p = project();
    current = p.root;
    process.env.QED_PORT = String(port);
    answer = { status: 202, body: { task: p.id, status: 'running', round: 1, kind: 'code', started: 'x', snapshot: '', base: '', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'skipped', reason: 'Antigravity: не выполнен вход' }] } };
    posts.length = 0;
    const r = await qed(['--repo', p.task, 'review', p.id]);
    expect(r.error).toBeNull();
    expect(posts).toEqual([{ url: `/api/tasks/${p.id}/review`, body: { repo: p.root } }]);
    expect(r.out[0]).toBe('второе мнение T-001 «Сделать сложение» идёт на доске: смотрят Codex');
    expect(r.out).toContain('Antigravity: пропущен — не выполнен вход');
    for (const l of r.out) expect(claimsDone(l), l).toBe(false);
    expect(readReview(p.root, p.id)).toBeNull(); // nothing ran here

    posts.length = 0;
    await qed(['--repo', p.task, 'review', p.id, '--round', '2']);
    expect(posts[0].body).toEqual({ repo: p.root, round: 2 });
  });

  it('T-203: --after asks the board for after the work; its order is the line; no board — refused; --stop cancels an order', async () => {
    const p = project();
    current = p.root;
    process.env.QED_PORT = String(port);
    answer = { status: 202, body: { task: p.id, status: 'queued', round: 1, kind: 'code', started: '2026-11-06T22:10:00.000Z', snapshot: '', base: '', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] } };
    posts.length = 0;
    const r = await qed(['--repo', p.task, 'review', p.id, '--after']);
    expect(r.error).toBeNull();
    expect(posts).toEqual([{ url: `/api/tasks/${p.id}/review`, body: { repo: p.root, after: true } }]);
    expect(r.out[0]).toBe('второе мнение T-001 «Сделать сложение» заказано: Codex, Antigravity посмотрят, когда ты закончишь работу строкой «Тебе: закрыть задачу — кнопка «Готово»…»');
    for (const l of r.out) expect(claimsDone(l), l).toBe(false);
    expect((await qed(['--repo', p.task, 'review', p.id, '--after', '--round', '2'])).error).toBeInstanceOf(ValidationFailure);
    expect((await qed(['--repo', p.task, 'review', p.id, '--after', '--show'])).error).toBeInstanceOf(ValidationFailure);
    // no board for this session: nobody would start it later
    delete process.env.QED_PORT;
    const alone = await qed(['--repo', p.task, 'review', p.id, '--after']);
    expect(alone.error).toBeInstanceOf(ValidationFailure);
    expect((alone.error as ValidationFailure).lines).toEqual(['T-001 «Сделать сложение»: второе мнение после работы заказывает доска, а её у этой сессии нет', `→ в конце работы, перед строкой закрытия: qed review ${p.id}`]);
    // an order in the file: --show tells it, --stop cancels it
    writeReview(p.root, { task: p.id, status: 'queued', round: 1, kind: 'code', started: '2026-11-06T22:10:00.000Z', snapshot: '', base: '', helpers: [{ id: 'codex', status: 'waiting' }] });
    const shown = await qed(['--repo', p.task, 'review', p.id, '--show']);
    expect(shown.out[0]).toMatch(/^второе мнение T-001 «Сделать сложение»: после работы агента · круг 1 · /);
    expect(shown.out[1]).toContain(`Codex посмотрят, когда агент предложит закрыть задачу (отменить — qed review ${p.id} --stop)`);
    const stopped = await qed(['--repo', p.task, 'review', p.id, '--stop']);
    expect(stopped.error).toBeNull();
    expect(readReview(p.root, p.id)).toMatchObject({ status: 'stopped', reason: 'заказ отменён', helpers: [] });
  });

  it("the board's refusal is the command's; another project open there — the review runs here (and finds no model)", async () => {
    const p = project();
    process.env.QED_PORT = String(port);
    current = p.root;
    answer = { status: 409, body: { error: 'T-001 «Сделать сложение»: второе мнение не запущено — нет моделей, готовых к работе', details: ['Codex: лимит до 14:30'] } };
    const refused = await qed(['--repo', p.root, 'review', p.id]);
    expect(refused.error).toBeInstanceOf(ValidationFailure);
    expect((refused.error as ValidationFailure).lines).toEqual(['T-001 «Сделать сложение»: второе мнение не запущено — нет моделей, готовых к работе', 'Codex: лимит до 14:30']);

    current = path.join(p.root, 'другой проект');
    posts.length = 0;
    const local = await qed(['--repo', p.root, 'review', p.id]);
    expect(posts).toEqual([]);
    expect(local.error).toBeInstanceOf(ValidationFailure);
    expect(String((local.error as ValidationFailure).lines[0])).toContain('нет подключённых моделей');
  });
});

describe('qed review --stop', () => {
  it('kills the running review with its models and writes «stopped»; the lock goes', async () => {
    const p = project();
    // one node with tsx's loader instead of tsx's CLI wrapper: faster under parallel suite load and no extra wrapper process
    const loader = pathToFileURL(path.join(PACKAGE_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const child = spawn(process.execPath, ['--import', loader, path.join(PACKAGE_ROOT, 'src', 'cli.ts'), 'review', p.id, '--run', '--helpers', 'codex', '--repo', p.root], {
      env: { ...process.env, FAKE_CODEX: 'hang' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let output = '';
    child.stdout?.on('data', (d) => (output += String(d)));
    child.stderr?.on('data', (d) => (output += String(d)));
    try {
      await expect
        .poll(
          () => {
            if (child.exitCode !== null) throw new Error(`qed review --run вышел раньше времени (код ${child.exitCode}): ${output.trim()}`);
            return readReview(p.root, p.id)?.helpers[0]?.pid ?? null;
          },
          { timeout: 45_000, interval: 200 },
        )
        .not.toBeNull();
      const before = readReview(p.root, p.id)!;
      expect(before.status).toBe('running');
      expect(pidGone(before.pid!)).toBe(false);
      // the pid is in the review as soon as codex is spawned; the fake writes its pid file a moment later
      const pidFile = path.join(process.env.FAKE_DUMP!, 'codex.pid');
      await expect.poll(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', { timeout: 15_000, interval: 100 }).toBe(true);
      const codexPid = Number(fs.readFileSync(pidFile, 'utf8'));
      const stopped = await stopReview(p.root, p.id);
      expect(stopped?.status).toBe('stopped');
      expect(stopped?.helpers[0]).toMatchObject({ status: 'stopped', reason: 'остановлено человеком' });
      expect(readReview(p.root, p.id)?.status).toBe('stopped');
      expect(fs.existsSync(lockPath(p.root, p.id))).toBe(false);
      await expect.poll(() => pidGone(before.pid!) && pidGone(codexPid), { timeout: 15_000 }).toBe(true);
      // nothing to stop now; a new review may start
      expect(await stopReview(p.root, p.id)).toBeNull();
    } finally {
      killChild(child);
    }
  }, 90_000);

  it('T-198: a review that died long ago, its pid now another program’s — «Остановить» kills nobody, the review is stopped', async () => {
    const p = project();
    const died = Date.now() - 60_000;
    // what Windows does: the freed pid goes to the next process — here one started after the review's moment
    const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => stranger.once('spawn', r));
      const pid = stranger.pid!;
      const started = new Date(died).toISOString();
      const helper = { id: 'codex' as const, status: 'running' as const, started, pid, pid_at: died };
      writeReview(p.root, { task: p.id, status: 'running', round: 1, kind: 'code', started, pid, pid_at: died, snapshot: '', base: '', helpers: [helper] });
      expect(readReview(p.root, p.id)?.status).toBe('running'); // «some process has this pid» is all a state can tell
      const stopped = await stopReview(p.root, p.id);
      expect(stopped).toMatchObject({ status: 'stopped', reason: 'остановлено человеком' });
      expect(stopped?.pid_at).toBeUndefined();
      expect(stopped?.helpers[0]?.pid_at).toBeUndefined();
      // an older state, no moment of its own: the second it started in
      writeReview(p.root, { task: p.id, status: 'running', round: 1, kind: 'code', started, pid, snapshot: '', base: '', helpers: [] });
      expect((await stopReview(p.root, p.id))?.status).toBe('stopped');
      // the lock of a long-dead review: its pid alive under another program
      fs.writeFileSync(lockPath(p.root, p.id), JSON.stringify({ pid, at: started, pid_at: died }));
      expect((await stopReview(p.root, p.id))?.status).toBe('stopped');
      await new Promise((r) => setTimeout(r, 300));
      expect(stranger.exitCode).toBeNull();
      expect(pidGone(pid)).toBe(false);
    } finally {
      stranger.kill();
    }
  }, 60_000);
});
