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


describe('qed review --run', { timeout: 90_000 }, () => {
  it('both models answer: the counts, the answers, the task file; the project stays as it was', async () => {
    const b = bench();
    const before = { task: gitView(b.task), main: gitView(b.root) };
    const run = await runReview(input(b));
    expect(run.status).toBe('ok');
    expect(run.round).toBe(1);
    expect(run.kind).toBe('code');
    expect(run.snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(run.pid).toBeUndefined();
    const codex = run.helpers.find((h) => h.id === 'codex')!;
    const agy = run.helpers.find((h) => h.id === 'antigravity')!;
    expect(codex).toMatchObject({ status: 'ok', answer: 'T-001.r1.codex.md', counts: { blocker: 1, major: 1, minor: 1, nit: 0 }, version: '9.9.9' });
    expect(agy).toMatchObject({ status: 'ok', answer: 'T-001.r1.antigravity.md', counts: { blocker: 0, major: 0, minor: 1, nit: 1 }, model: 'gemini-test-high', version: '1.4.7' });
    expect(codex.touched).toBeUndefined();
    expect(readReview(b.root, b.id)).toEqual(run);
    expect(fs.existsSync(lockPath(b.root, b.id))).toBe(false);
    // the task the models read: the card, the diff, the format, the prohibitions — and nothing of Claude's
    const task = fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.task.md'), 'utf8');
    expect(task).toContain('Функция b должна вычитать.');
    expect(task).toContain('b = a - 1');
    expect(task).toContain('+export const b = a - 1;');
    expect(task).toContain('НИ В КОЕМ СЛУЧАЕ НЕ МЕНЯЙ КОД И ФАЙЛЫ');
    expect(task).toContain('ВЕРДИКТ: N findings');
    expect(task).not.toContain('package-lock.json');
    expect(fs.readFileSync(path.join(snapshotDir(b.root, b.id), '.qed-review.md'), 'utf8')).toBe(task);
    // Codex: the task through stdin, in the snapshot, the MCP servers off (bare names only), no QED_* in its env
    expect(dumped(b, 'codex-stdin.md')).toBe(task);
    expect(path.resolve(dumped(b, 'codex-cwd.txt')).toLowerCase()).toBe(path.resolve(snapshotDir(b.root, b.id)).toLowerCase());
    const cargs = JSON.parse(dumped(b, 'codex-args.json')) as string[];
    expect(cargs).toContain('mcp_servers.antigravity.enabled=false');
    expect(cargs).toContain('mcp_servers.opencode.enabled=false');
    expect(cargs.join(' ')).not.toContain('bad name');
    expect(cargs[cargs.length - 1]).toBe('-');
    const cenv = JSON.parse(dumped(b, 'codex-env.json')) as Record<string, string>;
    expect(Object.keys(cenv).filter((k) => /^QED_/i.test(k))).toEqual([]);
    // Antigravity: plan mode, its own profile folder, the model given
    const aargs = JSON.parse(dumped(b, 'agy-args-1.json')) as string[];
    expect(aargs.slice(2, 6)).toEqual(['--mode', 'plan', '--model', 'gemini-test-high']);
    // agy's own log next to the snapshot, by a relative path (the shell's command line takes short ASCII only)
    const agyLog = aargs[aargs.indexOf('--log-file') + 1];
    expect(agyLog).toMatch(/^\.\.\/T-001\.out\/agy\.r1\.1\.log$/);
    const aenv = JSON.parse(dumped(b, 'agy-env.json')) as Record<string, string>;
    expect(aenv.USERPROFILE).toBe(path.join(b.home, 'agy-profile'));
    expect(fs.existsSync(path.join(b.home, 'agy-profile'))).toBe(true);
    // the logs of both runs are next to the answers
    expect(fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.codex.log'), 'utf8')).toContain('"type":"turn.completed"');
    expect({ task: gitView(b.task), main: gitView(b.root) }).toEqual(before);
    // the lines a person reads (and Claude retells)
    expect(b.lines.some((l) => l.startsWith('второе мнение T-001 «Сделать сложение»: круг 1, смотрят Codex, Antigravity'))).toBe(true);
    expect(b.lines).toContain('второе мнение: ответили — 1 блокирующее, 1 серьёзное, 2 мелких, 1 придирка');
    for (const l of b.lines) expect(claimsDone(l), l).toBe(false);
  });

  it('an answer without its ВЕРДИКТ has no counts; agy answering with a plan is asked once more', async () => {
    const b = bench({ worktree: true }, { codex: 'noverdict', agy: 'plan-then-answer' });
    const run = await runReview(input(b));
    expect(run.status).toBe('ok');
    const codex = run.helpers.find((h) => h.id === 'codex')!;
    expect(codex.status).toBe('ok');
    expect(codex.counts).toBeUndefined();
    expect(dumped(b, 'agy-calls')).toBe('2');
    expect(JSON.parse(dumped(b, 'agy-args-2.json'))[1]).toContain('A plan is not an answer');
    expect(run.helpers.find((h) => h.id === 'antigravity')).toMatchObject({ status: 'ok', counts: { minor: 1, nit: 1 } });
    expect(b.lines.some((l) => /^Codex: ответил за \d+ с — ответ без итога$/.test(l))).toBe(true);
  });

  it('agy keeps answering with a plan, Codex falls with no network: both fail — the review has no answer, each says why', async () => {
    const b = bench({ worktree: true }, { codex: 'crash', agy: 'plan' });
    const run = await runReview(input(b));
    expect(run.status).toBe('failed');
    expect(run.reason).toBe('ни одна модель не ответила');
    const codex = run.helpers.find((h) => h.id === 'codex')!;
    expect(codex.status).toBe('failed');
    expect(codex.reason).toMatch(/^Codex: нет связи с OpenAI/);
    const agy = run.helpers.find((h) => h.id === 'antigravity')!;
    expect(agy.status).toBe('failed');
    expect(agy.reason).toBe('Antigravity: ответа нет — вернул план вместо замечаний');
    expect(agy.answer).toBe('T-001.r1.antigravity.md'); // what it said, for Claude to see
    expect(dumped(b, 'agy-calls')).toBe('2');
  });

  it('agy that reaches for a terminal command gets nothing in plan mode: asked once more, then that is the reason', async () => {
    const b = bench({ worktree: true }, { agy: 'denied' });
    const run = await runReview(input(b, { helpers: ['antigravity'] }));
    expect(run.status).toBe('failed');
    expect(dumped(b, 'agy-calls')).toBe('2');
    expect(JSON.parse(dumped(b, 'agy-args-1.json'))[1]).toContain('Use only your file tools');
    expect(run.helpers[0]).toMatchObject({ status: 'failed', reason: 'Antigravity: ответа нет — взялся за команду терминала, а в режиме плана она запрещена' });
    expect(run.helpers[0].answer).toBeUndefined();
  });

  it('Google has no capacity for the model (503): the fallback model answers — not the same one with plainer words', async () => {
    const b = bench({ worktree: false }, { agy: 'busy' });
    b.env.FAKE_AGY_BUSY = 'gemini-test-high';
    const run = await runReview(input(b, { helpers: ['antigravity'], agyFallback: 'gemini-other-high' }));
    expect(run.status).toBe('ok');
    expect(dumped(b, 'agy-calls')).toBe('2');
    const a1 = JSON.parse(dumped(b, 'agy-args-1.json')) as string[];
    const a2 = JSON.parse(dumped(b, 'agy-args-2.json')) as string[];
    expect(a1[a1.indexOf('--model') + 1]).toBe('gemini-test-high');
    expect(a2[a2.indexOf('--model') + 1]).toBe('gemini-other-high');
    expect(a2[1]).toBe(AGY_PROMPT);
    expect(run.helpers[0]).toMatchObject({ status: 'ok', model: 'gemini-other-high', counts: { minor: 1, nit: 1 } });
    expect(b.lines.find((l) => l.startsWith('Antigravity:'))).toMatch(/^Antigravity: ответил за \d+ с — 1 мелкое, 1 придирка \(gemini-test-high перегружена у Google — ответила gemini-other-high\)$/);
    // agy's tries are kept next to its output: what went wrong is in the file a person opens
    const log = fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.antigravity.log'), 'utf8');
    expect(log).toContain('--- журнал agy ---');
    expect(log).toContain('Run: attempt 9 failed (UNAVAILABLE (code 503): No capacity available for model gemini-test-high');
    expect(log).toContain('--- запуск · gemini-other-high · код 0');
  });

  it('no capacity and no fallback: one run, and the reason names the model — not «пустой ответ»', async () => {
    const b = bench({ worktree: false }, { agy: 'busy' });
    const run = await runReview(input(b, { helpers: ['antigravity'] }));
    expect(run.status).toBe('failed');
    expect(dumped(b, 'agy-calls')).toBe('1');
    const reason = 'Antigravity: у Google нет мощностей для gemini-test-high (ответ 503) → повтори позже или выбери другую модель в настройках («Второе мнение»)';
    expect(run.helpers[0]).toMatchObject({ status: 'failed', reason });
    expect(run.helpers[0].answer).toBeUndefined();
    expect(b.lines).toContain(`Antigravity: не ответил — у Google нет мощностей для gemini-test-high (ответ 503) → повтори позже или выбери другую модель в настройках («Второе мнение»)`);
  });

  it('no capacity for the fallback either: both models are named', async () => {
    const b = bench({ worktree: false }, { agy: 'busy' });
    const run = await runReview(input(b, { helpers: ['antigravity'], agyFallback: 'gemini-other-high' }));
    expect(dumped(b, 'agy-calls')).toBe('2');
    expect(run.helpers[0]).toMatchObject({
      status: 'failed',
      model: 'gemini-other-high',
      reason: 'Antigravity: у Google нет мощностей ни для gemini-test-high, ни для запасной gemini-other-high (ответ 503) → повтори позже',
    });
  });

  it('agy retrying a 503 on and on is cut from its log at the 6th try; the fallback answers at once', async () => {
    const b = bench({ worktree: false }, { agy: 'busy-hang' });
    b.env.FAKE_AGY_BUSY = 'gemini-test-high';
    const t0 = Date.now();
    const run = await runReview(input(b, { helpers: ['antigravity'], agyFallback: 'gemini-other-high' }));
    expect(Date.now() - t0).toBeLessThan(45_000);
    expect(run.helpers[0]).toMatchObject({ status: 'ok', model: 'gemini-other-high' });
    const first = Number(dumped(b, 'agy-1.pid'));
    await expect.poll(() => pidGone(first), { timeout: 20_000 }).toBe(true);
    const log = fs.readFileSync(reviewFilePath(b.root, 'T-001.r1.antigravity.log'), 'utf8');
    expect(log).toContain('остановлен: у Google нет мощностей');
    expect(log).toContain('Run: attempt 6 failed');
  });

  it("agy's print limit with no answer: the reason is the time, the 503s on the way and what to do", async () => {
    const b = bench({ worktree: false }, { agy: 'print-timeout' });
    const run = await runReview(input(b, { helpers: ['antigravity'], agyFallback: 'gemini-other-high' }));
    expect(dumped(b, 'agy-calls')).toBe('1');
    expect(run.helpers[0].reason).toMatch(
      /^Antigravity: не ответил за \d+ с — модель не успела закончить; Google 2 раза отвечал «нет мощностей» \(503\) → выбери другую модель в настройках \(«Второе мнение»\) или повтори позже$/,
    );
  });

  it("agy's own error (exit 0, status ERROR): that error is the reason, no second run", async () => {
    const b = bench({ worktree: false }, { agy: 'agy-error' });
    const run = await runReview(input(b, { helpers: ['antigravity'] }));
    expect(dumped(b, 'agy-calls')).toBe('1');
    expect(run.helpers[0]).toMatchObject({ status: 'failed', reason: 'Antigravity: упал — project default-cli-project not found' });
  });

  it('an agy that knows no --log-file: the same run without it', async () => {
    const b = bench({ worktree: false }, { agy: 'no-log-flag' });
    const run = await runReview(input(b, { helpers: ['antigravity'] }));
    expect(run.helpers[0]).toMatchObject({ status: 'ok', counts: { minor: 1, nit: 1 } });
    expect(dumped(b, 'agy-calls')).toBe('2');
    expect(JSON.parse(dumped(b, 'agy-args-2.json'))).not.toContain('--log-file');
  });

  it('a model past its time is killed with its whole tree; the other answers', async () => {
    const b = bench({ worktree: true }, { codex: 'hang' });
    const run = await runReview(input(b, { timeoutMs: { codex: 3_000 } }));
    expect(run.status).toBe('ok');
    const codex = run.helpers.find((h) => h.id === 'codex')!;
    expect(codex).toMatchObject({ status: 'failed', reason: 'Codex: не ответил за 3 с — остановлен' });
    const pid = Number(dumped(b, 'codex.pid'));
    const child = Number(dumped(b, 'codex-child.pid'));
    await expect.poll(() => pidGone(pid) && pidGone(child), { timeout: 10_000 }).toBe(true);
  });
});
