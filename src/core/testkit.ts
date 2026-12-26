/**
 * core: helpers for *.test.ts (temporary repos, record texts, in-process CLI).
 * Not imported by runtime code.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildProgram } from '../cli.js';
import { commit, initTestRepo } from '../shared/git.js';
import { ensureGitignore, ensureLayout, newTask, recordPath, writeFileAtomic } from '../shared/store.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { makeTempDir, trackTemp } from '../../test/helpers/temp.js';
import { mergeCheckDir } from './mergecheck.js';

export function tmpDir(prefix = 'qed-core-'): string {
  return makeTempDir(prefix);
}

export interface RepoOptions {
  /** git init (default true) */
  git?: boolean;
  /** make an initial commit after init (default true when git) */
  commit?: boolean;
}

/** Temp repo with `.qed/` layout; optional git + initial commit of the layout. */
export function makeRepo(o: RepoOptions = {}): string {
  const useGit = o.git !== false;
  const useCommit = useGit && o.commit !== false;
  const key = `core-repo:${useGit ? 'g' : 'n'}:${useCommit ? 'c' : 'u'}`;
  const dir = copyCachedRepo(
    key,
    (d) => {
      if (useGit) initTestRepo(d);
      ensureLayout(d);
      ensureGitignore(d);
      fs.writeFileSync(path.join(d, '.qed', 'INDEX.md'), '# QED — записи решений\n', 'utf8');
      if (useCommit) commit(d, 'init qed');
    },
    tmpDir(),
  );
  trackTemp(mergeCheckDir(dir));
  return dir;
}

export function addTask(root: string, title: string, extra: { depends_on?: string[]; tags?: string[]; parent?: string | null } = {}) {
  return newTask(root, { title, text: title, ...extra });
}

export function writeFile(root: string, rel: string, content: string): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

export interface RecordTextOptions {
  id: string;
  task: string;
  date?: string;
  title?: string;
  cls?: 0 | 1 | 2;
  status?: string;
  supersedes?: string[];
  files?: string[];
  tags?: string[];
  /** default: three words, so the record passes `recordWarnings` */
  keywords?: string[];
  revisit?: string;
  reusable?: boolean;
  /** full body override */
  body?: string;
  /** evidence lines override */
  evidence?: string[];
}

export const EVIDENCE_TEST_OK = 'test: node -e "process.exit(0)" → exit 0 · ok';
/** Fast in-process verified evidence (checked by `validate --run` without spawning `cmd.exe + node.exe`). */
export const EVIDENCE_DOC_OK = 'doc: .qed/INDEX.md — QED';

export function bodyFor(cls: 0 | 1 | 2, evidence?: string[]): string {
  const ev = (evidence ?? (cls === 0 ? [EVIDENCE_DOC_OK] : [EVIDENCE_DOC_OK, 'code: src/a.ts:1@HEAD'])).join('\n');
  if (cls === 0) return `## Решение\nMap с TTL 60 с внутри процесса.\n\n## На чём стоит\n- факт: один процесс приложения (код)\n\n## Доказательства\n${ev}\n\n## Опирался на\nнет\n`;
  const spike = cls === 2 ? '## Эксперимент\nПрогнали 1000 запросов, бюджет 30 минут: очередь не растёт.\n\n' : '';
  return [
    '## Проблема\nВнешний API режет после 100 запросов в минуту.\n',
    '## Альтернативы\n### Redis\nотвергнута: второй процесс ради одного клиента.\nопровергло бы: второй воркер.\n\n### Без кэша\nотвергнута: лимит выбирается за 40 с.\nопровергло бы: лимит выше 1000 в минуту.\n',
    '## Решение\nMap с TTL 60 с.\n',
    '## На чём стоит\n- факт: API режет после 100 запросов в минуту (документация API)\n- допущение: второй процесс не появится\n',
    '## Что опровергнет решение\nДва процесса приложения.\n',
    spike + `## Доказательства\n${ev}\n`,
    '## Не проверено\nОтветы больше 1 МБ.\n',
    '## Опирался на\nнет\n',
  ].join('\n');
}

export function recordText(o: RecordTextOptions): string {
  const cls = o.cls ?? 0;
  const fm = [
    '---',
    `id: ${o.id}`,
    `task: ${o.task}`,
    `date: ${o.date ?? o.id.slice(2, 12)}`,
    `title: ${JSON.stringify(o.title ?? 'Map с TTL внутри процесса вместо Redis')}`,
    `class: ${cls}`,
    `status: ${o.status ?? 'accepted'}`,
    `supersedes: [${(o.supersedes ?? []).join(', ')}]`,
    `files: [${(o.files ?? []).join(', ')}]`,
    `tags: [${(o.tags ?? []).join(', ')}]`,
    `keywords: [${(o.keywords ?? ['кэш', 'ttl', 'ответы api']).join(', ')}]`,
    `reusable: ${o.reusable ?? false}`,
    `revisit_when: "${o.revisit ?? (cls >= 1 ? 'появится второй процесс' : '')}"`,
    'model: test',
    'confidence: medium',
    'human_reviewed: false',
    '---',
  ].join('\n');
  return `${fm}\n${o.body ?? bodyFor(cls, o.evidence)}`;
}

export function putRecord(root: string, o: RecordTextOptions): string {
  const p = recordPath(root, o.id);
  writeFileAtomic(p, recordText(o));
  return p;
}

export interface CliRun {
  stdout: string;
  stderr: string;
  error: unknown;
}

/** Runs the CLI in-process (buildProgram), capturing stdout/stderr; never exits. */
export async function runCli(args: string[]): Promise<CliRun> {
  const program = buildProgram();
  const out: string[] = [];
  const err: string[] = [];
  const ow = process.stdout.write.bind(process.stdout);
  const ew = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (chunk: unknown) => {
    out.push(String(chunk));
    return true;
  };
  (process.stderr as any).write = (chunk: unknown) => {
    err.push(String(chunk));
    return true;
  };
  let error: unknown = null;
  try {
    await program.parseAsync(['node', 'qed', ...args]);
  } catch (e) {
    error = e;
  } finally {
    (process.stdout as any).write = ow;
    (process.stderr as any).write = ew;
  }
  return { stdout: out.join(''), stderr: err.join(''), error };
}

/** Points HOME/USERPROFILE/QED_CLAUDE_HOME at a temp dir so subprocesses (promote/link) never touch the real home. */
export function isolateHome(): () => void {
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    QED_CLAUDE_HOME: process.env.QED_CLAUDE_HOME,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    QED_PORT: process.env.QED_PORT,
  };
  const home = tmpDir('qed-home-');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.QED_CLAUDE_HOME = path.join(home, '.claude');
  delete process.env.CLAUDE_CODE_SESSION_ID;
  // tests run inside a board session too: `qed new` must not hand its link search to the live board
  delete process.env.QED_PORT;
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

export function read(p: string): string {
  return fs.readFileSync(p, 'utf8');
}
