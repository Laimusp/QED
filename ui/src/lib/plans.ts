/**
 * The lines of a card in «В работе» about the work beside it (T-239, `ui/design/plans.md`): what its session plans
 * (`AppState.plans`), where it and another task in work change one place (`AppState.overlaps`), what it fixes for all
 * (`AppState.fixing`). Pure: the card gets strings, its memo stays cheap.
 */
import type { FixMark, OverlapAlert, OverlapsState, TaskPlan } from '@shared/api';
import { taskRef } from '@shared/labels';

/** «a, b, c и ещё 2». */
function filesWords(files: readonly string[], max = 3): string {
  return `${files.slice(0, max).join(', ')}${files.length > max ? ` и ещё ${files.length - max}` : ''}`;
}

/** «План: …» — the session's own words. */
export function planLine(p: TaskPlan): string {
  return `План: ${p.text}`;
}

/** The tooltip of the plan: the words and its files, a line each. */
export function planTitle(p: TaskPlan): string {
  return [p.text, ...(p.files.length ? [`Файлы: ${p.files.join(', ')}`] : [])].join('\n');
}

/** The conflicts of a task with other tasks in work, by task id (only tasks the last pass saw). */
export function crossingsOf(o: OverlapsState | null | undefined): Map<string, OverlapAlert[]> {
  const out = new Map<string, OverlapAlert[]>();
  for (const t of o?.tasks ?? []) {
    const c = (t.alerts ?? []).filter((a) => a.kind === 'conflict' && typeof a.with === 'string');
    if (c.length) out.set(t.task, c);
  }
  return out;
}

/** «Одно место с T-003 «…»: src/app.ts» — the first conflict, «и ещё N» more tasks. */
export function crossingLine(alerts: readonly OverlapAlert[], titleOf: (id: string) => string | undefined): string {
  const [a, ...rest] = alerts;
  return `Одно место с ${taskRef(a.with!, titleOf(a.with!))}: ${filesWords(a.files)}${rest.length ? `; и ещё с ${rest.length}` : ''}`;
}

/** The tooltip: every conflict on its own line. */
export function crossingTitle(alerts: readonly OverlapAlert[], titleOf: (id: string) => string | undefined): string {
  return alerts.map((a) => `${taskRef(a.with!, titleOf(a.with!))}: ${a.files.join(', ')} — ветки столкнутся при слиянии`).join('\n');
}

/** «Чинит для всех: src/a.test.ts» — the marks a task holds, by task id. */
export function fixingOf(marks: readonly FixMark[] | null | undefined): Map<string, string> {
  const out = new Map<string, string[]>();
  for (const m of marks ?? []) out.set(m.task, [...(out.get(m.task) ?? []), m.what]);
  return new Map([...out].map(([task, what]) => [task, `Чинит для всех: ${filesWords(what, 2)}`]));
}

/** The card's props of the work beside it (T-239): only a task in work has them. */
export function workBeside(
  t: { status: string },
  plan: TaskPlan | undefined,
  crossing: readonly OverlapAlert[] | undefined,
  fixing: string | undefined,
  titleOf: (id: string) => string | undefined,
): { plan?: string; planTitle?: string; crossing?: string; crossingTitle?: string; fixingLine?: string } {
  if (t.status !== 'doing') return {};
  return {
    ...(plan ? { plan: planLine(plan), planTitle: planTitle(plan) } : {}),
    ...(crossing?.length ? { crossing: crossingLine(crossing, titleOf), crossingTitle: crossingTitle(crossing, titleOf) } : {}),
    ...(fixing ? { fixingLine: fixing } : {}),
  };
}
