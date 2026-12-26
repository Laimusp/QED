/**
 * e2e: full task cycle through the CLI in-process (`buildProgram()`), on a temporary git repo.
 * Needs core + context modules merged. Run:  QED_E2E=1 npx vitest run test/e2e
 * Without QED_E2E the suite is skipped so `npx vitest run` stays green while commands are stubs.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommanderError } from 'commander';
import { buildProgram, ValidationFailure } from '../../src/cli.js';
import { commit, findCommitByMessage } from '../../src/shared/git.js';
import { initCachedTestRepo } from '../helpers/repo.js';
import { parseFrontmatter, serializeFrontmatter } from '../../src/shared/schema.js';
import { GITIGNORE_LINES, configPath, indexPath, listRecordsForTask, listTasks, readRecord, readTask } from '../../src/shared/store.js';

const E2E = !!process.env.QED_E2E;

interface Run {
  code: 0 | 1 | 2;
  stdout: string;
  stderr: string;
  /** ValidationFailure lines (exit 1) */
  lines: string[];
  /** text to search for ids/messages */
  all: string;
}

/** Runs `qed <args> --repo <root>` in-process, capturing stdout/stderr/console. */
async function qed(root: string, ...args: string[]): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const o = { sw: process.stdout.write, ew: process.stderr.write, log: console.log, info: console.info, error: console.error, warn: console.warn };
  process.stdout.write = ((chunk: unknown) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  console.log = console.info = (...a: unknown[]) => void out.push(`${a.map(String).join(' ')}\n`);
  console.error = console.warn = (...a: unknown[]) => void err.push(`${a.map(String).join(' ')}\n`);
  const program = buildProgram();
  program.exitOverride();
  for (const c of program.commands) c.exitOverride();
  const fin = (code: 0 | 1 | 2, lines: string[] = []): Run => {
    const stdout = out.join('');
    const stderr = err.join('') + (lines.length ? `${lines.join('\n')}\n` : '');
    return { code, stdout, stderr, lines, all: `${stdout}\n${stderr}` };
  };
  try {
    await program.parseAsync(['node', 'qed', ...args, '--repo', root]);
    return fin(0);
  } catch (e) {
    if (e instanceof ValidationFailure) return fin(1, e.lines);
    if (e instanceof CommanderError) return fin(2, [`commander: ${e.message}`]);
    return fin(2, [(e as Error).stack ?? String(e)]);
  } finally {
    process.stdout.write = o.sw;
    process.stderr.write = o.ew;
    console.log = o.log;
    console.info = o.info;
    console.error = o.error;
    console.warn = o.warn;
  }
}

const expectOk = (r: Run, what: string) => {
  if (r.code !== 0) throw new Error(`${what}: exit ${r.code}\n${r.all}`);
};

function pickClass(r: Run): number | null {
  try {
    const j = JSON.parse(r.stdout.trim());
    if (typeof j?.class === 'number') return j.class;
    if (typeof j?.detected === 'number') return j.detected;
  } catch {
    /* text */
  }
  const m = /(?:класс|class)\D{0,12}([012])\b/iu.exec(r.all) ?? /\b([012])\b/.exec(r.all);
  return m ? Number(m[1]) : null;
}

/** Rewrites the record file: frontmatter patch + full body. */
function writeRecord(file: string, patch: Record<string, unknown>, body: string): void {
  const { data } = parseFrontmatter(fs.readFileSync(file, 'utf8'), file);
  fs.writeFileSync(file, serializeFrontmatter({ ...data, ...patch }, body), 'utf8');
}

const ALT_REDIS = `### Redis
отвергнута: второй процесс ради одного клиента; деплой усложняется.
опровергло бы: появление второго воркера, которому нужен тот же кэш.`;
const ALT_NOCACHE = `### Без кэша, только backoff
отвергнута: лимит всё равно выбирается за 40 с при типичной нагрузке.
опровергло бы: лимит API выше 1000 запросов в минуту.`;

const bodyClass1 = (alternatives: string[], evidence: string[], falsifier = 'Два процесса приложения или замер, где промахи кэша выше 80 %.') => `## Проблема
Внешний API режет после 100 запросов в минуту; одинаковые запросы идут подряд.

## Альтернативы
${alternatives.join('\n\n')}

## Решение
Map с TTL 60 с внутри процесса, ключ = метод + URL; зависимость в package.json помечена для e2e.

## Что опровергнет решение
${falsifier}

## Доказательства
${evidence.join('\n')}

## Не проверено
Поведение при ответах больше 1 МБ.
`;

let root = '';
let home = '';
let claudeHome = '';
const savedEnv: Record<string, string | undefined> = {};

describe.skipIf(!E2E)('e2e: task cycle init → new → start → draft → validate → done → related → promote', () => {
  let recordId = '';
  let recordFile = '';

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-e2e-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-e2e-home-'));
    claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-e2e-claude-'));
    for (const k of ['QED_HOME', 'QED_CLAUDE_HOME', 'QED_TASK', 'QED_PORT', 'QED_SESSION', 'CLAUDE_CODE_SESSION_ID']) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.QED_HOME = home;
    process.env.QED_CLAUDE_HOME = claudeHome;
    initCachedTestRepo(root);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{\n  "name": "e2e-app",\n  "version": "1.0.0",\n  "private": true\n}\n');
    fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const app = true;\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# e2e\n');
    commit(root, 'init');
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const d of [root, home, claudeHome]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* windows file locks */
      }
    }
  });

  it('init creates .qed/config.yaml and .gitignore lines (idempotent)', async () => {
    expectOk(await qed(root, 'init'), 'init');
    expect(fs.existsSync(configPath(root))).toBe(true);
    const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/);
    for (const l of GITIGNORE_LINES) expect(gi).toContain(l);
    expectOk(await qed(root, 'init'), 'init (second run)');
    expect(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(GITIGNORE_LINES[0]).length).toBe(2);
  });

  it('new --no-ai creates T-001 in backlog and prints the id', async () => {
    const r = await qed(root, 'new', 'Кэш ответов API', '--no-ai', '--tags', 'cache');
    expectOk(r, 'new');
    expect(r.all).toMatch(/T-001/);
    const t = readTask(root, 'T-001');
    expect(t.status).toBe('backlog');
    expect(t.title).toBe('Кэш ответов API');
    expect(t.body).toContain('Кэш ответов API');
  });

  it('start moves T-001 to doing', async () => {
    expectOk(await qed(root, 'start', 'T-001'), 'start');
    expect(readTask(root, 'T-001').status).toBe('doing');
  });

  it('class detects 1 after touching package.json and a new src file', async () => {
    fs.writeFileSync(path.join(root, 'src', 'cache.ts'), 'export const cache = new Map<string, { value: unknown; until: number }>();\n');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    pkg.dependencies = { 'lru-cache': '^11.0.0' };
    fs.writeFileSync(path.join(root, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
    const r = await qed(root, 'class', 'T-001', '--json');
    expectOk(r, 'class');
    expect(pickClass(r)).toBe(1);
    expect(r.all).toContain('package.json');
  });

  it('draft creates a draft record of class 1', async () => {
    const r = await qed(root, 'draft', 'T-001');
    expectOk(r, 'draft');
    const recs = listRecordsForTask(root, 'T-001');
    expect(recs).toHaveLength(1);
    recordId = recs[0].id;
    recordFile = recs[0].path;
    expect(recordId).toMatch(/^D-\d{4}-\d{2}-\d{2}-T001$/);
    expect(recs[0].status).toBe('draft');
    expect(recs[0].class).toBe(1);
    expect(r.all).toContain(path.basename(recordFile));
  });

  it('validate rejects a class-1 record with a single alternative, mentioning alternatives', async () => {
    writeRecord(
      recordFile,
      { title: 'Map с TTL 60 с внутри процесса вместо Redis', status: 'accepted', class: 1, files: ['src/cache.ts', 'package.json'], tags: ['cache'], revisit_when: 'появится второй процесс' },
      bodyClass1([ALT_REDIS], ['test: node -e "process.exit(0)" → exit 0', 'code: src/cache.ts:1@HEAD']),
    );
    const r = await qed(root, 'validate', recordId);
    expect(r.code, r.all).toBe(1);
    expect(r.lines.join('\n')).toMatch(/альтернатив/iu);
    expect(readTask(root, 'T-001').status).toBe('doing');
  });

  it('validate --run accepts the record with two alternatives, a falsifier and two evidence sources', async () => {
    writeRecord(
      recordFile,
      { title: 'Map с TTL 60 с внутри процесса вместо Redis', status: 'accepted', class: 1, files: ['src/cache.ts', 'package.json'], tags: ['cache'], revisit_when: 'появится второй процесс' },
      bodyClass1([ALT_REDIS, ALT_NOCACHE], ['test: node -e "process.exit(0)" → exit 0', 'code: src/cache.ts:1@HEAD']),
    );
    const r = await qed(root, 'validate', recordId, '--run');
    expectOk(r, 'validate --run');
    expect(r.all).toMatch(/нарушений нет/u);
  });

  it('validate --run fails when the test command exits non-zero', async () => {
    const good = fs.readFileSync(recordFile, 'utf8');
    fs.writeFileSync(recordFile, good.replace('test: node -e "process.exit(0)" → exit 0', 'test: node -e "process.exit(3)" → exit 0'), 'utf8');
    const r = await qed(root, 'validate', recordId, '--run');
    expect(r.code, r.all).toBe(1);
    fs.writeFileSync(recordFile, good, 'utf8');
  });

  it('done closes T-001 with one commit [D-…], fills the card and INDEX.md', async () => {
    const r = await qed(root, 'done', 'T-001');
    expectOk(r, 'done');
    const t = readTask(root, 'T-001');
    expect(t.status).toBe('done');
    expect(t.decisions).toContain(recordId);
    expect(t.files).toEqual(expect.arrayContaining(['src/cache.ts', 'package.json']));
    expect(t.merge).toBe('none');
    const hash = findCommitByMessage(root, recordId);
    expect(hash, 'commit with record id in message').toMatch(/^[0-9a-f]{40}$/);
    const subject = findCommitByMessage(root, `[${recordId}]`);
    expect(subject).toBe(hash);
    expect(findCommitByMessage(root, 'T-001: Кэш ответов API')).toBe(hash);
    expect(fs.existsSync(indexPath(root))).toBe(true);
    expect(fs.readFileSync(indexPath(root), 'utf8')).toContain(recordId);
    const rec = readRecord(root, recordId);
    expect(rec.status).toBe('accepted');
  });

  it('done refuses a task without a non-draft record', async () => {
    expectOk(await qed(root, 'new', 'Пустая задача', '--no-ai'), 'new (empty)');
    const id = listTasks(root).at(-1)!.id;
    expectOk(await qed(root, 'start', id), 'start (empty)');
    const r = await qed(root, 'done', id);
    expect(r.code, r.all).toBe(1);
    expect(readTask(root, id).status).toBe('doing');
    expectOk(await qed(root, 'pause', id), 'pause (empty)');
    expect(readTask(root, id).status).toBe('backlog');
  });

  it('related for a new linked task lists the record of T-001', async () => {
    const r0 = await qed(root, 'new', 'Инвалидация кэша', '--no-ai', '--tags', 'cache', '--parent', 'T-001');
    expectOk(r0, 'new T-00x');
    const id = listTasks(root).at(-1)!.id;
    expect(readTask(root, id).parent).toBe('T-001');
    const r = await qed(root, 'related', id);
    expectOk(r, 'related');
    const text = r.all.includes(recordId) ? r.all : (await qed(root, 'related', '--text', 'инвалидация кэша внутри процесса')).all;
    expect(text).toContain(recordId);
    const j = await qed(root, 'related', id, '--json');
    expectOk(j, 'related --json');
    expect(() => JSON.parse(j.stdout.trim())).not.toThrow();
    expect(j.stdout).toContain(recordId);
  });

  it('promote: a reusable decision is indexed in the project and appears once in the shared journal', async () => {
    expectOk(await qed(root, 'promote', 'T-001'), 'promote (not reusable)');
    const log = path.join(home, 'log.md');
    if (fs.existsSync(log)) expect(fs.readFileSync(log, 'utf8')).not.toContain(recordId);
    expect(fs.readdirSync(claudeHome)).toEqual([]);

    writeRecord(recordFile, { reusable: true }, parseFrontmatter(fs.readFileSync(recordFile, 'utf8')).body);
    expectOk(await qed(root, 'promote', 'T-001'), 'promote (reusable)');
    expect(fs.existsSync(log)).toBe(true);
    const logText = fs.readFileSync(log, 'utf8');
    expect(logText).toContain(recordId);
    expect(logText).toContain('T-001');
    expect(logText).toContain(path.basename(root));
    expect(fs.readFileSync(indexPath(root), 'utf8')).toContain(recordId);
    expectOk(await qed(root, 'promote', 'T-001'), 'promote (again)');
    expect(fs.readFileSync(log, 'utf8')).toBe(logText);
    expect(fs.readdirSync(claudeHome)).toEqual([]);
  });
});
