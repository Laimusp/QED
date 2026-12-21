/**
 * The board's pass over the branches of the tasks in work (T-239, SPEC §«Параллельная работа» «Согласование сессий»): every
 * {@link OVERLAPS_EVERY_MS}, in every project the server knows that has a task in work, `qed overlaps --json` — a
 * subprocess (`Runner`), so the dozens of git calls never block the server's loop. The command itself writes what it
 * found to the main checkout's `.qed/sessions/coord/overlaps.json`; the sessions hear it from there (their hooks: the
 * start context, the user's prompt, the Stop). The server only tells the person, once per overlap — a toast «T-A и T-B
 * правят одно место в X» — and lets the boards of the open project show the plans and overlaps anew.
 */
import { shorten, taskRef } from '../shared/labels.js';
import { listFixMarks, listPlans, readOverlaps, toldTasks, type OverlapAlert } from '../shared/coord.js';
import type { Task } from '../shared/schema.js';
import { outputLines, parseJsonOut, type Runner } from './runner.js';
import { rootKey } from './state.js';

/** Leftover coord files in a project with no tasks in work (T-292): running `qed overlaps` once prunes them cleanly. */
function hasCoordLeftovers(root: string, tasks: readonly Task[], now = Date.now()): boolean {
  if (listPlans(root).length > 0 || toldTasks(root).length > 0) return true;
  if ((readOverlaps(root)?.tasks.length ?? 0) > 0) return true;
  return listFixMarks(root).some((m) => {
    if (!(Date.parse(m.until) > now)) return true;
    const t = tasks.find((c) => c.id === m.task);
    if (!t || t.status === 'dropped' || t.status === 'backlog') return true;
    return !m.fixed && t.merge !== 'failed';
  });
}

/** How often the branches are compared: a conflict is found while it is small, a pass takes seconds of git. */
export const OVERLAPS_EVERY_MS = 3 * 60_000;
/** The first pass after the server starts. */
export const OVERLAPS_FIRST_MS = 60_000;
/** One project's pass: a copy of the index and `git add -A` per worktree, `git merge-tree` per pair. */
export const OVERLAPS_TIMEOUT_MS = 180_000;

export interface OverlapsHost {
  runner: Runner;
  log(line: string): void;
  /** every project the server knows */
  projects(): string[];
  /** the project's cards as the board shows them (a worktree's copy over the main one) */
  tasks(root: string): Task[];
  toast(level: 'info' | 'warn' | 'error', message: string): void;
  /** «проект · T-004 «…»» for a project the board does not show; the open project's — as it is */
  projectRef(root: string, ref: string): string;
  /** the pass wrote new plans and overlaps of `root`: the boards' state changes */
  changed?(root: string): void;
}

interface Fresh {
  task?: unknown;
  alert?: Partial<OverlapAlert>;
}

export class OverlapWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private pass: Promise<void> | null = null;
  /** the overlaps the person was told of: «project|T-A|T-B|files» — once per server */
  private readonly told = new Set<string>();
  /** the last line of the journal by project: never the same each pass */
  private readonly logged = new Map<string, string>();

  constructor(
    private readonly host: OverlapsHost,
    private readonly everyMs = OVERLAPS_EVERY_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.everyMs);
    this.timer.unref?.();
    this.first = setTimeout(() => void this.tick(), Math.min(OVERLAPS_FIRST_MS, this.everyMs));
    this.first.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = null;
    this.first = null;
  }

  /** One pass over every project the server knows; a pass going — that one. */
  tick(): Promise<void> {
    this.pass ??= this.runPass()
      .catch((e) => this.host.log(`сверка веток: ${(e as Error).message}`))
      .finally(() => {
        this.pass = null;
      });
    return this.pass;
  }

  private logOnce(source: string, line: string): void {
    if (this.logged.get(source) === line) return;
    this.logged.set(source, line);
    this.host.log(line);
  }

  private async runPass(): Promise<void> {
    for (const root of this.host.projects()) {
      try {
        await this.passProject(root);
      } catch (e) {
        this.logOnce(rootKey(root), `сверка веток (${rootKey(root)}): ${(e as Error).message}`);
      }
    }
  }

  /** `qed overlaps --json` of a project with a task in work (or leftover coord files to prune); its new conflicts — a toast each. */
  async passProject(root: string): Promise<void> {
    const tasks = this.host.tasks(root);
    if (!tasks.some((t) => t.status === 'doing') && !hasCoordLeftovers(root, tasks)) return;
    const r = await this.host.runner.run(['overlaps', '--json', '--repo', root], { cwd: root, timeoutMs: OVERLAPS_TIMEOUT_MS });
    const out = parseJsonOut(r) as { ok?: unknown; fresh?: unknown; skipped?: unknown } | null;
    const key = rootKey(root);
    if (r.code !== 0 || !out || out.ok !== true) {
      this.logOnce(key, `сверка веток (${key}): ${shorten(outputLines(r)[0] ?? `код выхода ${r.code}`, 240)}`);
      return;
    }
    const skipped = Array.isArray(out.skipped) ? out.skipped.filter((s): s is string => typeof s === 'string') : [];
    if (skipped.length) this.logOnce(key, `сверка веток (${key}): не сверены — ${shorten(skipped.join('; '), 240)}`);
    else this.logged.delete(key);
    const titleOf = (id: string) => tasks.find((t) => t.id === id)?.title;
    for (const f of (Array.isArray(out.fresh) ? out.fresh : []) as Fresh[]) {
      const a = f.alert;
      if (typeof f.task !== 'string' || !a || a.kind !== 'conflict' || typeof a.with !== 'string' || !Array.isArray(a.files)) continue;
      const pair = [f.task, a.with].sort();
      const files = a.files.filter((x): x is string => typeof x === 'string');
      const told = `${key}|${pair.join('|')}|${files.join(',')}`;
      if (this.told.has(told)) continue;
      this.told.add(told);
      const refs = pair.map((id) => taskRef(id, titleOf(id)));
      const where = `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` и ещё ${files.length - 3}` : ''}`;
      this.host.toast('warn', `${this.host.projectRef(root, refs[0])} и ${refs[1]} правят одно место в ${where} — их сессиям сказано`);
    }
    this.host.changed?.(root);
  }
}
