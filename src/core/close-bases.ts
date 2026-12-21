/** Provenance of code taken from another task. Task relationships alone do not order merges. */
import { git, gitOk, isAncestor, isRepo } from '../shared/git.js';
import { taskRef } from '../shared/labels.js';
import { sectionSpan, startBases, type Task } from '../shared/schema.js';
import { mainCheckoutOf, readTask, taskExists, taskRootFor } from '../shared/store.js';

const branchRef = (id: string) => `refs/heads/qed/${id}`;
const PIN = /\[git (T-\d{3,}) ([0-9a-f]{40,64}(?: [0-9a-f]{40,64})*)\]/g;

function common(root: string, a: string, b: string): string[] {
  const r = git(['merge-base', '--all', a, b], root);
  if (r.code === 1) return [];
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'git не определил общие коммиты');
  return r.stdout.trim().split(/\s+/).filter(Boolean);
}

function resolve(root: string, rev: string): string {
  const r = git(['rev-parse', '-q', '--verify', `${rev}^{commit}`], root);
  if (r.code !== 0 && r.code !== 1) throw new Error(r.stderr.trim() || 'git не прочитал коммит');
  return r.stdout.trim();
}

/** Freeze the actual common commits, even if the source branch moves or is deleted later. */
export function baseStamp(root: string, task: string, base: string): string {
  const main = mainCheckoutOf(root);
  if (!isRepo(main)) return '';
  const tip = resolve(main, branchRef(task));
  const source = resolve(main, branchRef(base));
  const pins = tip && source ? common(main, tip, source) : [];
  return pins.length ? ` [git ${base} ${pins.join(' ')}]` : '';
}

export interface BaseWait {
  task: string;
  commits: string[];
  reason: string;
  /** No ordinary merge can resolve this; the author must investigate. */
  problem?: true;
}

function stamps(task: Task): Map<string, string[]> {
  const pins = new Map<string, string[]>();
  const lines = task.body.split(/\r?\n/);
  const span = sectionSpan(lines, 'Заметки');
  const notes = span ? lines.slice(span.start + 1, span.end).join('\n') : '';
  for (const [, id, hashes] of notes.matchAll(PIN)) pins.set(id, [...(pins.get(id) ?? []), ...hashes.split(' ')]);
  return pins;
}

export function baseWaits(main: string, task: Task, tip: string, head: string): BaseWait[] {
  const explicit = startBases(task);
  const pins = stamps(task);
  const waits: BaseWait[] = [];
  for (const id of new Set([...explicit, ...pins.keys(), ...task.depends_on])) {
    if (id === task.id) continue;
    const at = taskRootFor(main, id);
    const other = taskExists(at, id) ? readTask(at, id) : null;
    if (other?.kind === 'analysis') continue;
    const reverse = other && startBases(other).includes(task.id);
    if (reverse && !explicit.includes(id)) continue; // this task supplied the common work
    const known = pins.get(id) ?? [];
    let source = resolve(main, branchRef(id));
    // Old cards did not pin the fork. Recover the source from its closing commit in main's history.
    if (!source && !known.length && other?.decisions[0]) {
      source = gitOk(['log', '-1', '--format=%H', '--fixed-strings', `--grep=[${other.decisions[0]}]`, head], main);
    }
    const ref = taskRef(id, other?.title);
    if (!source && !known.length) {
      if (explicit.includes(id)) waits.push({ task: id, commits: [], problem: true, reason: `исчезла ветка ${ref}, взятый коммит неизвестен` });
      continue;
    }
    if (!tip && explicit.includes(id) && !known.length && source && !isAncestor(main, source, head)) {
      waits.push({ task: id, commits: [], problem: true, reason: `нет ветки задачи, происхождение правок ${ref} нужно проверить` });
      continue;
    }
    let shared = source && tip ? common(main, tip, source) : [];
    // Two children of the same source share its work. A relationship between the children alone
    // does not mean one borrowed that work from the other.
    if (source && other && !explicit.includes(id) && !known.length && shared.length) {
      const origins = stamps(other);
      const inherited = startBases(other).flatMap((parent) => {
        if (origins.has(parent)) return origins.get(parent)!;
        const ref = resolve(main, branchRef(parent));
        return ref ? common(main, source, ref) : [];
      });
      shared = shared.filter((c) => !inherited.some((p) => isAncestor(main, c, p)));
    }
    const commits = [...new Set([...known, ...shared])].filter((c) => !isAncestor(main, c, head) && (!tip || !resolve(main, c) || isAncestor(main, c, tip)));
    if (!commits.length) continue;
    const problem = !tip ? 'нет ветки задачи — проверь взятые коммиты в рабочей копии'
      : other?.status === 'dropped' ? `основа ${ref} отменена`
      : !source ? `ветка ${ref} удалена до слияния`
      : commits.some((c) => !isAncestor(main, c, source)) ? `в ветке ${ref} больше нет взятого коммита` : '';
    waits.push({ task: id, commits, reason: problem || `жду правки ${ref} в основной ветке`, ...(problem ? { problem: true } : {}) });
  }
  return waits;
}
