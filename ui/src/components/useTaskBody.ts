import { useEffect, useMemo, useState } from 'react';
import type { Task } from '@shared/api';
import { rest } from '../api';
import { BodyCache, withBody } from '../lib/taskbody';
import { useStore } from '../store';

const loaded = new BodyCache();

/** How the body of a card in the panel is: here, on its way, or not loaded (why). */
export type BodyState = { task: Task; loading: boolean; error: string | null };

/**
 * The card of the panel with its body (T-227): a closed card the state sent without it (`body_cut`) is loaded once per
 * version (`GET /api/tasks/:id`) and kept for the next opening; any other card is as the store has it.
 */
export function useTaskBody(task: Task): BodyState {
  const root = useStore((s) => s.repo?.root ?? '');
  const cut = !!task.body_cut && !!root;
  const [, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const full = cut ? loaded.takeFull(root, task) : undefined;
  useEffect(() => {
    if (!cut || full !== undefined) return;
    let alive = true;
    setError(null);
    rest.task(task.id, root).then(
      (r) => {
        loaded.put(task.id, {
          root,
          updated: r.task.updated,
          body: r.task.body,
          files: r.task.files,
          link_reasons: r.task.link_reasons,
          builds_on: r.task.builds_on,
        });
        if (alive) setTick((n) => n + 1);
      },
      (e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [cut, full, task.id, task.updated, root]);
  const whole = useMemo(() => (cut && full !== undefined ? withBody(task, full) : task), [cut, full, task]);
  return { task: whole, loading: cut && full === undefined && !error, error: cut && full === undefined ? error : null };
}
