/**
 * The bodies of closed cards (T-227): the full state sends a closed card whose links are in its fields without its body
 * (`Task.body_cut`) — the bodies were ~90% of a project's state, and a phone took it after every switch and reconnect.
 * The board reads a body only in the panel of the card: it loads it then (`GET /api/tasks/:id`), once per version.
 */
import type { Task } from '@shared/api';

/** Full fields restored when `GET /api/tasks/:id` loads a closed card that `?slim=1` WS state sent trimmed (T-227, T-282). */
export interface LoadedTaskFields {
  body: string;
  files?: string[];
  link_reasons?: Record<string, string>;
  builds_on?: Task['builds_on'];
}

/** The card with its body (and any slimmed closed-card fields): `body_cut` gone. */
export function withBody(task: Task, full: string | LoadedTaskFields): Task {
  const { body_cut: _cut, ...rest } = task;
  if (typeof full === 'string') return { ...rest, body: full };
  return {
    ...rest,
    body: full.body,
    ...(full.files !== undefined ? { files: full.files } : {}),
    ...(full.link_reasons !== undefined ? { link_reasons: full.link_reasons } : {}),
    ...(full.builds_on !== undefined ? { builds_on: full.builds_on } : {}),
  };
}

/**
 * The cards of a new state with the bodies (and full closed-card fields) the board has of the same version (`updated`):
 * a card that came whole (a `task` message, an opened panel) stays whole and equal — the state that cut its body redraws nothing.
 */
export function keepBodies(had: readonly Task[], next: Task[]): Task[] {
  if (!next.some((t) => t.body_cut)) return next;
  const old = new Map(had.map((t) => [t.id, t]));
  return next.map((t) => {
    if (!t.body_cut) return t;
    const o = old.get(t.id);
    return o && !o.body_cut && o.updated === t.updated && o.path === t.path
      ? withBody(t, { body: o.body, files: o.files, link_reasons: o.link_reasons, builds_on: o.builds_on })
      : t;
  });
}

/** A loaded body (plus any trimmed closed-card fields): of the card as it was then (`updated`), of one project (`root`). */
export interface LoadedBody extends LoadedTaskFields {
  root: string;
  updated: string;
}

/** `a` is the time `b` or later (ISO 8601 with any offset); a time that does not read counts only when it is the same text. */
function notOlder(a: string, b: string): boolean {
  const x = Date.parse(a);
  const y = Date.parse(b);
  return Number.isNaN(x) || Number.isNaN(y) ? a === b : x >= y;
}

/** How many loaded bodies the board keeps: the cards a person opens in a sitting. */
export const LOADED_BODIES_MAX = 100;

/**
 * The bodies loaded so far, by card number: a card opened again shows at once. The oldest go past `max`; a body of
 * another project or an older version does not count (`take` / `takeFull`).
 */
export class BodyCache {
  private readonly items = new Map<string, LoadedBody>();
  constructor(private readonly max = LOADED_BODIES_MAX) {}

  /** Full loaded fields for `task` in `root`: of its version or a later one; undefined — load it. */
  takeFull(root: string, task: Pick<Task, 'id' | 'updated'>): LoadedBody | undefined {
    const b = this.items.get(task.id);
    return b && b.root === root && notOlder(b.updated, task.updated) ? b : undefined;
  }

  /** The body for `task` as the board shows it in `root`: of its version or a later one; undefined — load it. */
  take(root: string, task: Pick<Task, 'id' | 'updated'>): string | undefined {
    return this.takeFull(root, task)?.body;
  }

  put(id: string, b: LoadedBody): void {
    this.items.delete(id);
    this.items.set(id, b);
    while (this.items.size > this.max) this.items.delete(this.items.keys().next().value!);
  }
}
