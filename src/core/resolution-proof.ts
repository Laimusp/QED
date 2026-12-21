/** Receipts belong to one project, task and immutable pair of sides at one location. The batch and the
 * synchronous path consult the same receipts. A behavioral proof pairs a passing check on the candidate
 * with the same check failing for its stated reason after removing behavior at that location. */
import fs from 'node:fs';
import path from 'node:path';
import { git, gitOk } from '../shared/git.js';
import { oneLine } from '../shared/labels.js';
import { TASK_ID_RE, nowIso } from '../shared/schema.js';
import { withMergeLock } from '../shared/mainlock.js';
import { QED_DIR, RECORDS_DIR, listRecordsForTask, loadConfig, readTask, sessionsDir, taskExists, writeFileAtomic } from '../shared/store.js';
import { untrustedCommands } from '../shared/trust.js';
import { assertTaskId, refuse } from './common.js';
import { runMergeChecks } from './mergecheck.js';
import { blobLines, resolutionCases, type ResolutionCase } from './resolution.js';

/** Section QED writes into the task's decision record when session receipts are used on merge. */
export const RESOLVED_SECTION = 'Сведённые участки';

interface Finding { at: string; tip?: string; blobs?: Record<string, string>; cases: ResolutionCase[] }
interface Proof { kind: 'behavior'; check: string; failure: string; control: string[]; verified: string }
export interface SessionReceipt {
  kind: 'session';
  key: string;
  by: string;
  reason: string;
  at: string;
  file?: string;
  line?: number;
}
type Receipt = Proof | { kind: 'owner'; key: string } | SessionReceipt;

export interface ResolvedSite {
  kind: 'session' | 'owner' | 'behavior';
  key: string;
  file: string;
  line: number;
  parents: string[];
  reason?: string;
  by?: string;
}

export interface ResolutionCheck {
  left: ResolutionCase[];
  resolved: ResolvedSite[];
}

const dir = (main: string, task: string) => path.join(sessionsDir(main), 'resolutions', assertTaskId(task));

function load<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function receiptFile(main: string, id: string, key: string): string {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('неверный ключ спорной замены');
  return path.join(dir(main, id), `${key}.json`);
}

const findings = (main: string, id: string) => path.join(dir(main, id), 'shown.json');

export function acceptLoss(main: string, id: string, keys?: string[], json = false): void {
  const last = load<Finding>(findings(main, id));
  if (!last?.cases.length) refuse(json, ['нет показанных замен для подтверждения — сначала повтори слияние без флага']);
  const shown = last.cases.map((c) => c.key);
  if (!keys && shown.length > 1) refuse(json, ['показано несколько замен — укажи выбранную (--accept-loss <ключ>)']);
  for (const key of keys ?? shown) {
    if (!shown.includes(key)) refuse(json, ['замена изменилась — сверь текущий результат слияния']);
    writeFileAtomic(receiptFile(main, id, key), JSON.stringify({ kind: 'owner', key }));
  }
}

export interface AcceptSessionOptions {
  keys?: string[];
  by?: string;
  /** Checkout where the command runs (to reject uncommitted edits to shown files before writing receipts). */
  root?: string;
  json?: boolean;
}

function fileEntryAt(cwd: string, rev: string, file: string): string {
  const r = git(['ls-tree', '-z', rev, '--', `:(literal)${file}`], cwd);
  return r.code === 0 ? r.stdout.split('\t', 1)[0] : '';
}

/** Signs all shown conflict resolutions (or explicit keys from them) as verified by the task's session. */
export function acceptSession(main: string, id: string, reason: string, o: AcceptSessionOptions = {}): SessionReceipt[] {
  const json = !!o.json;
  const why = oneLine(reason);
  if (!why) refuse(json, ['укажи короткую причину, почему обе стороны сохранены (--resolved "<причина>")']);
  const last = load<Finding>(findings(main, id));
  if (!last?.cases.length) refuse(json, ['нет показанных замен для подтверждения — сначала повтори слияние без флага']);
  const byKey = new Map(last.cases.map((c) => [c.key, c]));
  const targets = o.keys ?? last.cases.map((c) => c.key);
  if (!targets.length) refuse(json, ['нет показанных замен для подтверждения — сначала повтори слияние без флага']);
  for (const key of targets) {
    if (!byKey.has(key)) refuse(json, ['замена изменилась — сверь текущий результат слияния']);
  }
  const branchRef = git(['rev-parse', '-q', '--verify', `refs/heads/qed/${id}`], main).stdout.trim();
  if (branchRef && last.blobs) {
    const top = git(['rev-parse', '--show-toplevel'], main).stdout.trim() || main;
    for (const key of targets) {
      const file = byKey.get(key)!.file;
      if (Object.hasOwn(last.blobs, file) && fileEntryAt(top, branchRef, file) !== last.blobs[file]) {
        refuse(json, ['замена изменилась — сверь текущий результат слияния']);
      }
    }
  }
  if (o.root) {
    const top = git(['rev-parse', '--show-toplevel'], o.root).stdout.trim() || o.root;
    const files = [...new Set(targets.map((key) => byKey.get(key)!.file))];
    const dirty = git(['--no-optional-locks', 'status', '--porcelain', '--', ...files], top);
    if (dirty.code === 0 && dirty.stdout.trim()) {
      refuse(json, ['замена изменилась — сверь текущий результат слияния']);
    }
  }
  const who = (o.by ?? process.env.QED_SESSION ?? process.env.CLAUDE_CODE_SESSION_ID ?? process.env.QED_MODEL ?? '').trim() || 'session';
  const at = nowIso();
  const written: SessionReceipt[] = [];
  for (const key of targets) {
    const c = byKey.get(key)!;
    const receipt: SessionReceipt = { kind: 'session', key, by: who, reason: why, at, file: c.file, line: c.start + 1 };
    writeFileAtomic(receiptFile(main, id, key), JSON.stringify(receipt));
    written.push(receipt);
  }
  return written;
}

export function shownResolution(main: string, id: string, key: string, json = false) {
  const last = load<Finding>(findings(main, id));
  const result = last?.cases.find((entry) => entry.key === key);
  if (!last || !result) refuse(json, ['замена не найдена среди показанных — сверь её ключ']);
  return { at: last.at, ...result };
}

function checkedCommand(main: string, cmd: string) {
  const cfg = loadConfig(main).merge;
  if (!cfg.checks.includes(cmd) || untrustedCommands(main, [{ kind: 'merge', command: cmd }]).length) {
    refuse(false, ['для проверки нужна разрешённая на этом компьютере команда из merge.checks']);
  }
  return { ...cfg, checks: [cmd] };
}

/** Require the assertion's complete diagnostic, not a substring of a source excerpt or a stack trace. */
function diagnostic(log: string, expected: string): boolean {
  return fs.readFileSync(log, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).some((line) => {
    const clean = line.trim().replace(/^(?:AssertionError(?: \[ERR_ASSERTION\])?|Error):\s*/, '');
    return clean === expected.trim();
  });
}

function runProof(main: string, id: string, at: string, c: ResolutionCase, p: Proof): void {
  const cfg = checkedCommand(main, p.check);
  const tag = `${id}-${c.key.slice(0, 12)}`;
  const good = runMergeChecks(main, at, cfg, `${tag}-result`);
  if (!good.ok) refuse(false, [`проверка на результате слияния не прошла: ${good.reason} — ${good.log}`]);
  if (diagnostic(good.log, p.failure)) refuse(false, ['признак потери уже есть в выводе успешной проверки']);
  const bad = runMergeChecks(main, at, cfg, `${tag}-control`, process.env, (checkout) => {
    const file = path.join(checkout, ...c.file.split('/'));
    const real = fs.realpathSync(file);
    const relative = path.relative(fs.realpathSync(checkout), real);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || fs.lstatSync(file).isSymbolicLink()) throw new Error('участок проверки должен быть обычным файлом рабочей копии');
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.replace(/\r\n/g, '\n').match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const normalize = (rows: string[]) => rows.join('').replace(/\r\n/g, '\n');
    if (normalize(lines.slice(c.start, c.start + c.result.length)) !== normalize(c.result)) throw new Error('участок контрольной замены изменился');
    lines.splice(c.start, c.result.length, normalize(p.control));
    const body = lines.join('');
    fs.writeFileSync(file, raw.includes('\r\n') ? body.replace(/\n/g, '\r\n') : body, 'utf8');
  });
  if (bad.ok || bad.exitCode !== 1 || !diagnostic(bad.log, p.failure)) {
    refuse(false, [`контрольное удаление не вызвало указанного сбоя проверки: ${bad.log}`]);
  }
}

export interface ProofOptions { control: string; check: string; failure: string }

export function proveResolution(main: string, id: string, key: string, o: ProofOptions): void {
  const result = withMergeLock(main, 2000, () => {
    const c = shownResolution(main, id, key);
    if (c.structural) refuse(false, ['изменился объект git или права файла — сверь содержимое и выбери нужный вариант']);
    if (!/^[a-f0-9]{7,64}$/.test(o.control) || !o.failure.trim()) refuse(false, ['нужны коммит контрольного удаления и строка упавшей проверки']);
    const at = gitOk(['rev-parse', '--verify', `${o.control}^{commit}`], main);
    const top = gitOk(['rev-parse', '--show-toplevel'], main);
    const original = blobLines(top, c.at, c.file);
    const mutant = blobLines(top, at, c.file);
    const end = c.start + c.result.length;
    const suffix = original.length - end;
    const cut = mutant.length - suffix;
    if (cut < c.start || original.slice(0, c.start).join('') !== mutant.slice(0, c.start).join('') || original.slice(end).join('') !== mutant.slice(cut).join('')) {
      refuse(false, ['контроль должен менять только показанный участок файла']);
    }
    const control = mutant.slice(c.start, cut);
    // Removing existing tokens can disable the behavior; adding code to manufacture the expected failure cannot.
    const tokens = (rows: string[]): string[] => rows.join('').match(/[\p{L}\p{N}_$]+|[^\s]/gu) ?? [];
    const old = tokens(c.result), next = tokens(control);
    let pos = 0;
    for (const token of next) {
      pos = old.indexOf(token, pos) + 1;
      if (!pos) break;
    }
    if (next.length >= old.length || (next.length && !pos)) refuse(false, ['контрольная замена должна удалять проверяемое поведение']);
    const proof: Proof = { kind: 'behavior', check: o.check, failure: o.failure, control, verified: c.at };
    runProof(main, id, c.at, c, proof);
    writeFileAtomic(receiptFile(main, id, key), JSON.stringify(proof));
    return true;
  }, { waitHolds: false });
  if (!result) refuse(false, ['сейчас идёт слияние — повтори проверку после него']);
}

export function checkResolutions(main: string, top: string, id: string, from: string, tip: string, at: string, skip: (f: string) => boolean): ResolutionCheck {
  const cases = resolutionCases(top, from, tip, at, skip);
  if (!TASK_ID_RE.test(id)) return { left: cases, resolved: [] };
  const left: ResolutionCase[] = [];
  const resolved: ResolvedSite[] = [];
  for (const c of cases) {
    const file = receiptFile(main, id, c.key);
    const proof = load<Receipt>(file);
    if (proof?.kind === 'owner' && proof.key === c.key) {
      resolved.push({ kind: 'owner', key: c.key, file: c.file, line: c.start + 1, parents: c.parents });
      continue;
    }
    if (proof?.kind === 'session' && proof.key === c.key) {
      resolved.push({ kind: 'session', key: c.key, file: c.file, line: c.start + 1, parents: c.parents, reason: proof.reason, by: proof.by });
      continue;
    }
    if (proof?.kind === 'behavior') {
      try {
        checkedCommand(main, proof.check);
        // Also recheck changes in .qed/: the configured command may use a script or data stored there.
        if (git(['diff', '--quiet', proof.verified, at], top).code !== 0) {
          runProof(main, id, at, c, proof);
          writeFileAtomic(file, JSON.stringify({ ...proof, verified: at }));
        }
        resolved.push({ kind: 'behavior', key: c.key, file: c.file, line: c.start + 1, parents: c.parents });
        continue;
      } catch (e) {
        c.lines.push((e as Error).message);
      }
    }
    left.push(c);
  }
  if (left.length) {
    const blobs: Record<string, string> = {};
    for (const file of new Set(left.map((c) => c.file))) blobs[file] = fileEntryAt(top, tip, file);
    writeFileAtomic(findings(main, id), JSON.stringify({ at, tip, blobs, cases: left } satisfies Finding));
  } else fs.rmSync(findings(main, id), { force: true });
  return { left, resolved };
}

export function unresolved(main: string, top: string, id: string, from: string, tip: string, at: string, skip: (f: string) => boolean): ResolutionCase[] {
  return checkResolutions(main, top, id, from, tip, at, skip).left;
}

/** Other tasks on the merged-in side of the conflict commits whose edits collided with `sites`. */
export function resolvedTasks(top: string, id: string, sites: readonly Pick<ResolvedSite, 'file' | 'parents'>[], mainRoot?: string): string[] {
  const byPair = new Map<string, { p1: string; p2: string; files: Set<string> }>();
  for (const s of sites) {
    if (s.parents.length < 2) continue;
    const [p1, p2] = s.parents;
    const pair = `${p1}..${p2}`;
    let entry = byPair.get(pair);
    if (!entry) {
      entry = { p1, p2, files: new Set() };
      byPair.set(pair, entry);
    }
    entry.files.add(s.file);
  }
  const found: string[] = [];
  const seen = new Set<string>([id]);
  const collect = (stdout: string): string[] => {
    const ids: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      for (const m of line.matchAll(/\b(T-\d{3,})\b/g)) {
        if (!seen.has(m[1]) && !ids.includes(m[1])) ids.push(m[1]);
      }
    }
    return ids;
  };
  for (const { p1, p2, files } of byPair.values()) {
    const fileList = [...files];
    // `--first-parent -m` catches both single-commit ff tasks (`T-014: ...`) and `--no-ff` merges (`Слияние ветки qed/T-014: ...`).
    const direct = git(['log', '--first-parent', '-m', '--format=%s', `${p1}..${p2}`, '--', ...fileList], top);
    const hit = direct.code === 0 ? collect(direct.stdout) : [];
    if (hit.length) {
      for (const tid of hit) {
        seen.add(tid);
        found.push(tid);
      }
      continue;
    }
    // Fallback for multi-commit ff tasks where the closing `T-NNN: ...` commit only touched `.qed/`.
    const all = git(['log', '-n', '30', '--format=%s', `${p1}..${p2}`], top);
    if (all.code !== 0) continue;
    const candidates = collect(all.stdout);
    const matching = mainRoot
      ? candidates.filter((tid) => {
          try {
            return taskExists(mainRoot, tid) && readTask(mainRoot, tid).files.some((f) => files.has(f));
          } catch {
            return false;
          }
        })
      : [];
    const pick = matching.length ? matching : candidates.length === 1 ? candidates : [];
    for (const tid of pick) {
      seen.add(tid);
      found.push(tid);
    }
  }
  return found;
}

const FM_SPLIT_RE = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/;
const RESOLVED_HEAD = `## ${RESOLVED_SECTION}`;

/** Concise bullet lines for `## Сведённые участки`, grouped by reason and file. */
export function formatResolvedLines(sites: readonly Pick<ResolvedSite, 'file' | 'line' | 'reason'>[]): string[] {
  const byReason = new Map<string, Map<string, Set<number>>>();
  for (const s of sites) {
    const reason = oneLine(s.reason ?? '');
    if (!reason) continue;
    let files = byReason.get(reason);
    if (!files) {
      files = new Map();
      byReason.set(reason, files);
    }
    let nums = files.get(s.file);
    if (!nums) {
      nums = new Set();
      files.set(s.file, nums);
    }
    nums.add(s.line);
  }
  const out: string[] = [];
  for (const [reason, files] of byReason) {
    const places = [...files.entries()].map(([file, nums]) => `${file}:${[...nums].sort((a, b) => a - b).join(', ')}`);
    out.push(`- ${places.join('; ')} — ${reason}`);
  }
  return out;
}

/** Appends or merges `newLines` into `## Сведённые участки` without duplicating existing entries. */
export function withResolvedSection(body: string, newLines: string[]): string {
  const rows = body.split(/\r?\n/);
  let inFence = false;
  let start = -1;
  let end = rows.length;
  for (let i = 0; i < rows.length; i++) {
    if (/^\s*```/.test(rows[i])) inFence = !inFence;
    if (inFence || !/^##\s+/.test(rows[i])) continue;
    if (start >= 0) {
      end = i;
      break;
    }
    if (rows[i].trim().toLowerCase() === RESOLVED_HEAD.toLowerCase()) start = i;
  }
  const existing = start >= 0 ? rows.slice(start + 1, end).map((l) => l.trim()).filter(Boolean) : [];
  const merged = [...existing];
  for (const line of newLines) if (!merged.includes(line)) merged.push(line);
  const block = [RESOLVED_HEAD, ...merged];
  if (start < 0) return `${body.replace(/\s+$/, '')}\n\n${block.join('\n')}\n`;
  const after = rows.slice(end);
  return [...rows.slice(0, start), ...block, ...(after.length ? ['', ...after] : [])].join('\n').replace(/\s+$/, '') + '\n';
}

/** Writes session-signed sites and reasons into the task's active decision record; returns changed repo-relative paths. */
export function recordSessionResolutions(mainRoot: string, id: string, sites: readonly ResolvedSite[]): string[] {
  if (!TASK_ID_RE.test(id)) return [];
  const lines = formatResolvedLines(sites.filter((s) => s.kind === 'session' && s.reason));
  if (!lines.length) return [];
  const active = listRecordsForTask(mainRoot, id)
    .filter((r) => (r.status === 'accepted' || r.status === 'provisional') && !!r.path)
    .sort((a, b) => a.id.localeCompare(b.id));
  const rec = active.at(-1);
  if (!rec) return [];
  const raw = fs.readFileSync(rec.path, 'utf8');
  const m = FM_SPLIT_RE.exec(raw);
  if (!m) return [];
  const next = m[1] + withResolvedSection(m[2], lines).replace(/^\s+/, '');
  if (next === raw) return [];
  writeFileAtomic(rec.path, next);
  return [`${QED_DIR}/${RECORDS_DIR}/${path.basename(rec.path)}`];
}
