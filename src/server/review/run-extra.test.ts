import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ValidationFailure } from '../../cli.js';
import { commit, currentTree, gitOk } from '../../shared/git.js';
import { claimsDone } from '../../shared/schema.js';
import { readReview, readTask, reviewFilePath, writeReview, writeTask, writeTaskStart } from '../../shared/store.js';
import { AGY_PROMPT, CLAUDE_REVIEW_SETTINGS, CLAUDE_REVIEW_TOOLS, claudeReviewArgs, claudeReviewEnv, parseClaudeOutput } from './launch.js';
import { lockPath, runReview, type RunReviewInput } from './run.js';
import { slotsDir } from './slots.js';
import { snapshotDir, snapshotsDir } from './snapshot.js';
import { FAKE_AGY, FAKE_CLAUDE, FAKE_CODEX, gitView, makeHandProject, makeProject, pidGone, tmp, write, type Project } from './testkit.js';

const made: string[] = [];
const saved = { codex: process.env.QED_CODEX_BIN, agy: process.env.QED_AGY_BIN, claude: process.env.QED_CLAUDE_BIN };
beforeAll(() => {
  process.env.QED_CODEX_BIN = FAKE_CODEX;
  process.env.QED_AGY_BIN = FAKE_AGY;
  process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
});
afterAll(() => {
  if (saved.codex === undefined) delete process.env.QED_CODEX_BIN;
  else process.env.QED_CODEX_BIN = saved.codex;
  if (saved.agy === undefined) delete process.env.QED_AGY_BIN;
  else process.env.QED_AGY_BIN = saved.agy;
  if (saved.claude === undefined) delete process.env.QED_CLAUDE_BIN;
  else process.env.QED_CLAUDE_BIN = saved.claude;
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

interface Bench extends Project {
  home: string;
  dump: string;
  env: NodeJS.ProcessEnv;
  lines: string[];
}

function bench(o: Parameters<typeof makeProject>[0] = { worktree: true }, fake: { codex?: string; agy?: string; touch?: string } = {}): Bench {
  const p = makeProject(o);
  const home = tmp('qed-review-home-');
  const dump = tmp('qed-review-dump-');
  made.push(p.root, home, dump, snapshotsDir(p.root));
  const env: NodeJS.ProcessEnv = { ...process.env, QED_HOME: home, FAKE_DUMP: dump, FAKE_CODEX: fake.codex ?? 'findings', FAKE_AGY: fake.agy ?? 'findings', ...(fake.touch ? { FAKE_TOUCH: fake.touch } : {}) };
  return { ...p, home, dump, env, lines: [] };
}

function input(b: Bench, extra: Partial<RunReviewInput> = {}): RunReviewInput {
  return { root: b.task, task: b.id, helpers: ['codex', 'antigravity'], agyModel: 'gemini-test-high', env: b.env, echo: (l) => b.lines.push(l), ...extra };
}

const dumped = (b: Bench, name: string) => fs.readFileSync(path.join(b.dump, name), 'utf8');


describe('qed review --run: rounds, slots and locks', { timeout: 90_000 }, () => {
  it('a model that writes into the project: its answer is marked, and the line says so', async () => {
    const b = bench({ worktree: true });
    const target = path.join(b.task, 'src', 'by-codex.ts');
    b.env.FAKE_CODEX = 'touch';
    b.env.FAKE_TOUCH = target;
    const run = await runReview(input(b, { helpers: ['codex'] }));
    const codex = run.helpers.find((h) => h.id === 'codex')!;
    expect(fs.existsSync(target)).toBe(true);
    expect(codex.status).toBe('ok');
    expect(codex.touched).toBe(true);
    expect(codex.reason).toContain('менялись файлы проекта');
    expect(b.lines.some((l) => l.includes('ответ под сомнением'))).toBe(true);
  });

  it('refuses: not in the work, no model, one running; a lock of a dead process is taken over', async () => {
    const backlog = bench({ worktree: false, status: 'backlog' });
    await expect(runReview(input(backlog))).rejects.toThrow(/не в работе/);
    const b = bench();
    const none = runReview(input(b, { helpers: [], skip: { codex: 'Codex: не выполнен вход → codex login в терминале' } }));
    await expect(none).rejects.toBeInstanceOf(ValidationFailure);
    await expect(runReview(input(b, { helpers: [], skip: { codex: 'Codex: не выполнен вход' } }))).rejects.toThrow(/нет подключённых моделей[\s\S]*Codex: не выполнен вход/);
    fs.mkdirSync(path.dirname(lockPath(b.root, b.id)), { recursive: true });
    fs.writeFileSync(lockPath(b.root, b.id), JSON.stringify({ pid: process.pid, at: 'now' }));
    await expect(runReview(input(b))).rejects.toThrow(/второе мнение уже идёт/);
    fs.writeFileSync(lockPath(b.root, b.id), JSON.stringify({ pid: 2 ** 22 + 12345, at: 'long ago' }));
    expect((await runReview(input(b, { helpers: ['codex'] }))).status).toBe('ok');
  });

  it('round 2 only after round 1 with its outcome, carries what round 1 found; a third is refused', async () => {
    const b = bench();
    await expect(runReview(input(b, { round: 2 }))).rejects.toThrow(/только после первого/);
    const r1 = await runReview(input(b));
    await expect(runReview(input(b, { round: 2 }))).rejects.toThrow(/итог первого круга не записан/);
    writeReview(b.root, { ...r1, outcome: { accepted: 2, rejected: 1, at: 'now', summary: 'исправлен знак' } });
    const r2 = await runReview(input(b, { round: 2 }));
    expect(r2).toMatchObject({ status: 'ok', round: 2 });
    const task = fs.readFileSync(reviewFilePath(b.root, 'T-001.r2.task.md'), 'utf8');
    expect(task).toContain('## Прошлый круг (1)');
    expect(task).toContain('принято 2, отклонено 1. Итог: исправлен знак');
    expect(task).toContain('[blocker] src/app.ts:2');
    expect(task).not.toContain('src/old.ts:9'); // out of scope was not round 1's finding
    expect(fs.existsSync(reviewFilePath(b.root, 'T-001.r1.codex.md'))).toBe(true); // round 1 kept for the history
    writeReview(b.root, { ...r2, outcome: { accepted: 0, rejected: 0, at: 'now' } });
    await expect(runReview(input(b, { round: 2 }))).rejects.toThrow(/третьего круга нет/);
    // a new review from the button is round 1 again and clears both rounds' files
    const again = await runReview(input(b, { helpers: ['codex'] }));
    expect(again.round).toBe(1);
    expect(fs.existsSync(reviewFilePath(b.root, 'T-001.r2.codex.md'))).toBe(false);
  });

  it('an analysis: the write-up and the card instead of a diff, «оцени идею и удобство»', async () => {
    const b = bench({ worktree: true, kind: 'analysis' });
    write(b.task, '.qed/analysis/T-001.md', '# T-001 — разбор\n\n## Суть\nВыбор: вычитание через отдельную функцию.\n');
    const run = await runReview(input(b, { helpers: ['codex'] }));
    expect(run.kind).toBe('analysis');
    const task = fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.task.md'), 'utf8');
    expect(task).toContain('Выбор: вычитание через отдельную функцию.');
    expect(task).toContain('Оцени идею и удобство');
    expect(task).not.toContain('```diff');
  });

  it('waits for the place of agy that another review holds; a holder that is gone frees it', async () => {
    // Only the slot matters here. Taking a worktree snapshot under the full test run adds unrelated git work before the wait begins.
    const b = bench({ worktree: false });
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    try {
      fs.mkdirSync(slotsDir(b.env), { recursive: true });
      fs.writeFileSync(path.join(slotsDir(b.env), 'antigravity-0.lock'), JSON.stringify({ pid: holder.pid, task: 'T-999', at: Date.now() }));
      const going = runReview(input(b, { helpers: ['antigravity'] }));
      await expect.poll(() => b.lines.at(-1), { timeout: 45_000 }).toBe('Antigravity: ждёт очереди');
      expect(fs.existsSync(path.join(b.dump, 'agy-calls'))).toBe(false);
      expect(readReview(b.root, b.id)?.helpers[0].status).toBe('waiting');
      holder.kill();
      const run = await going;
      expect(run.status).toBe('ok');
      expect(fs.readdirSync(slotsDir(b.env)).filter((f) => f.endsWith('.lock'))).toEqual([]); // its own place given back
    } finally {
      holder.kill();
    }
  }, 120_000);
});

describe('T-241: Claude as a model of the second opinion', { timeout: 90_000 }, () => {
  it('answers from the snapshot only reading: commands and writes refused, no MCP, no hooks of QED, the task through stdin', async () => {
    const b = bench();
    b.env.QED_PORT = '4242';
    b.env.QED_SESSION = 'caller-session';
    const run = await runReview(input(b, { helpers: ['claude'] }));
    expect(run.status).toBe('ok');
    const claude = run.helpers.find((h) => h.id === 'claude')!;
    expect(claude).toMatchObject({ status: 'ok', answer: 'T-001.r1.claude.md', counts: { blocker: 0, major: 1, minor: 0, nit: 1 }, version: '2.1.316' });
    const task = fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.task.md'), 'utf8');
    expect(dumped(b, 'claude-stdin.md')).toBe(task);
    expect(path.resolve(dumped(b, 'claude-cwd.txt')).toLowerCase()).toBe(path.resolve(snapshotDir(b.root, b.id)).toLowerCase());
    const args = JSON.parse(dumped(b, 'claude-args.json')) as string[];
    expect(args.slice(0, 3)).toEqual(['-p', '--output-format', 'json']);
    expect(args).not.toContain('--disallowedTools');
    expect(args[args.indexOf('--tools') + 1]).toBe(CLAUDE_REVIEW_TOOLS);
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(CLAUDE_REVIEW_TOOLS);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(args).toContain('--no-session-persistence');
    expect(args[args.indexOf('--settings') + 1]).toBe(CLAUDE_REVIEW_SETTINGS);
    const env = JSON.parse(dumped(b, 'claude-env.json')) as Record<string, string>;
    // QED's hooks off (the run is no session of the task); the caller's session variables do not reach it
    expect(env.QED_HOOK_SKIP).toBe('1');
    expect(Object.keys(env).filter((k) => /^QED_/i.test(k) && k !== 'QED_HOOK_SKIP')).toEqual([]);
    expect(fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.claude.md'), 'utf8')).toContain('ВЕРДИКТ: 2 findings');
    expect(b.lines.some((l) => l.includes('смотрят Claude'))).toBe(true);
    for (const l of b.lines) expect(claimsDone(l), l).toBe(false);
  });

  it('a refused login: the reason says what to do; an empty answer is no answer', async () => {
    const b = bench();
    b.env.FAKE_CLAUDE = 'login';
    const run = await runReview(input(b, { helpers: ['claude'] }));
    expect(run.status).toBe('failed');
    expect(run.helpers[0]).toMatchObject({ id: 'claude', status: 'failed' });
    expect(run.helpers[0].reason).toMatch(/^Claude: /);
    const e = bench();
    e.env.FAKE_CLAUDE = 'empty';
    const empty = await runReview(input(e, { helpers: ['claude'] }));
    expect(empty.helpers[0]).toMatchObject({ id: 'claude', status: 'failed', reason: 'Claude: ответа нет' });
  });

  it('the arguments and the answer of `claude -p`', () => {
    expect(claudeReviewArgs(null)).not.toContain('--model');
    expect(claudeReviewArgs('opus').slice(-2)).toEqual(['--model', 'opus']);
    // T-243: its level — the flag and the variable Claude Code ranks above it
    expect(claudeReviewArgs('opus', 'high').slice(-4)).toEqual(['--effort', 'high', '--model', 'opus']);
    expect(claudeReviewArgs(null, null)).not.toContain('--effort');
    expect(claudeReviewEnv('high')).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'high' });
    expect(claudeReviewEnv(null)).toEqual({});
    expect(CLAUDE_REVIEW_TOOLS.split(',')).toEqual(['Read', 'Glob', 'Grep']);
    expect(JSON.parse(CLAUDE_REVIEW_SETTINGS)).toEqual({ disableAllHooks: true, outputStyle: 'default' });
    expect(parseClaudeOutput('{"type":"result","is_error":false,"result":"ok"}\n')).toEqual({ result: 'ok', isError: false });
    expect(parseClaudeOutput('noise\n{"type":"result","is_error":true,"result":"Please run /login"}')).toEqual({ result: 'Please run /login', isError: true });
    expect(parseClaudeOutput('{"type":"system"}')).toBeNull();
    expect(parseClaudeOutput('')).toBeNull();
  });
});

describe('T-115: the task\'s own diff, from where its code is by git', () => {
  function hand(): Bench {
    const p = makeHandProject();
    const home = tmp('qed-review-home-');
    const dump = tmp('qed-review-dump-');
    made.push(p.root, home, dump, snapshotsDir(p.root));
    return { ...p, home, dump, env: { ...process.env, QED_HOME: home, FAKE_DUMP: dump, FAKE_CODEX: 'findings', FAKE_AGY: 'findings' }, lines: [] };
  }
  const taskText = (b: Bench) => fs.readFileSync(reviewFilePath(b.root, `${b.id}.r1.task.md`), 'utf8');

  it('a worktree made by hand without .qed/ (T-115): its commits and uncommitted files, not the main checkout\'s foreign ones', async () => {
    const b = hand();
    const before = { task: gitView(b.task), main: gitView(b.root) };
    const run = await runReview(input(b, { root: b.root, helpers: ['codex'] }));
    expect(run.status).toBe('ok');
    expect(run.base).toBe(gitOk(['rev-parse', 'main'], b.root));
    const task = taskText(b);
    expect(task).toContain('+export const b = a - 1;'); // committed on its branch
    expect(task).toContain('+export const c = 4;'); // not committed in its worktree
    expect(task).toContain('src/new.ts');
    expect(task).not.toContain('stats/report.py');
    expect(task).not.toContain('.gitignore');
    expect(task).not.toContain('одной папке');
    expect(task).toContain('снимок рабочей копии задачи без git: коммиты её ветки qed/T-001');
    expect(fs.existsSync(path.join(snapshotDir(b.root, b.id), 'src', 'new.ts'))).toBe(true);
    expect({ task: gitView(b.task), main: gitView(b.root) }).toEqual(before);
  });

  it('a branch without its worktree: the tree of its last commit from the fork point', async () => {
    const b = bench();
    commit(b.task, 'task: the rest');
    gitOk(['worktree', 'remove', '--force', b.task], b.root);
    writeTask(b.root, { ...readTask(b.root, b.id), status: 'doing' });
    const run = await runReview(input(b, { root: b.root, helpers: ['codex'] }));
    expect(run.status).toBe('ok');
    expect(run.snapshot).toBe(gitOk(['rev-parse', `qed/${b.id}^{tree}`], b.root));
    const task = taskText(b);
    expect(task).toContain('снимок ветки задачи qed/T-001 без git');
    expect(task).toContain('+export const c = 4;');
  });

  it('nothing of the task to review: refused before any state — no models, the last review stays', async () => {
    const b = bench();
    gitOk(['reset', '-q', '--hard', 'main'], b.task);
    gitOk(['clean', '-q', '-fd', '-e', '.qed'], b.task);
    writeTask(b.task, { ...readTask(b.task, b.id), status: 'doing' });
    const last = writeReview(b.root, { task: b.id, status: 'ok', round: 1, kind: 'code', started: '2026-10-29T10:00:00+03:00', snapshot: 'a'.repeat(40), base: 'b'.repeat(40), helpers: [{ id: 'codex', status: 'ok', answer: 'T-001.r1.codex.md' }] });
    write(b.root, '.qed/review/T-001.r1.codex.md', 'старый ответ\n');
    const err = await runReview(input(b)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationFailure);
    const line = (err as ValidationFailure).lines[0];
    expect(line).toContain('второе мнение не запущено — в рабочей копии задачи нет правок от точки ответвления ветки qed/T-001');
    expect(claimsDone(line)).toBe(false);
    expect(readReview(b.root, b.id)).toEqual(last);
    expect(fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.codex.md'), 'utf8')).toBe('старый ответ\n');
    expect(fs.existsSync(path.join(b.dump, 'codex-stdin.md'))).toBe(false);
    expect(fs.existsSync(lockPath(b.root, b.id))).toBe(false);
    // its branch merged already: said so
    gitOk(['worktree', 'remove', '--force', b.task], b.root);
    writeTask(b.root, { ...readTask(b.root, b.id), status: 'doing' });
    const merged = await runReview(input(b, { root: b.root })).catch((e: unknown) => e);
    expect((merged as ValidationFailure).lines[0]).toContain('ветка qed/T-001 уже влита в main');
  });

  it('the task in the main checkout itself: from its files at the start — what lay there before it is not its diff', async () => {
    const b = bench({ worktree: false });
    // c = 4 and src/new.ts lie uncommitted before the task starts: somebody's work
    writeTaskStart(b.root, b.id, { tree: currentTree(b.root), head: gitOk(['rev-parse', 'HEAD'], b.root), at: 'x' });
    const none = await runReview(input(b)).catch((e: unknown) => e);
    expect((none as ValidationFailure).lines[0]).toContain('в основной папке с начала задачи ничего не менялось');
    write(b.root, 'src/task.ts', 'export const mine = 1;\n');
    const run = await runReview(input(b, { helpers: ['codex'] }));
    expect(run.status).toBe('ok');
    const task = taskText(b);
    expect(task).toContain('src/task.ts');
    expect(task).not.toContain('+export const c = 4;');
    expect(task).not.toContain('src/new.ts');
    expect(task).toContain('от файлов этой папки на старте задачи');
  });

  it('the task in the main checkout without a start record: from HEAD, and the models are told other work may be in', async () => {
    const b = bench({ worktree: false });
    await runReview(input(b, { helpers: ['codex'] }));
    const task = taskText(b);
    expect(task).toContain('+export const c = 4;');
    expect(task).toContain('какой она была на старте задачи, не записано');
  });
});

