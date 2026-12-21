/**
 * The kind of a task on the board (ui/design/task-kind.md): an analysis carries the word «анализ» in a frame — on the card right
 * after its number, in the panel header after the status; an implementation carries nothing. No store and no actions
 * here: the showcase draws the same mark and the same menu words.
 */
import type { Task, TaskKind } from '@shared/api';
import { TASK_KIND_LABEL } from '@shared/labels';

/** What the mark means — its tooltip. */
export const ANALYSIS_HINT = 'Анализ: агент выясняет и сравнивает варианты; итог — разбор и запись решения, код не меняет';

/** `kind` of a card: only `analysis` is written, no field = an implementation (`taskKind` of schema.ts, which the UI cannot import by value). */
export const kindOf = (t: Pick<Task, 'kind'>): TaskKind => (t.kind === 'analysis' ? 'analysis' : 'task');

/** The mark of an analysis: a 24 px chip on the card, a 28 px pill in the panel header (`lg`); nothing for an implementation. */
export function KindChip({ kind, lg = false }: { kind?: TaskKind; lg?: boolean }) {
  if (kind !== 'analysis') return null;
  return (
    <span className={`chip kind${lg ? ' lg pill' : ''}`} title={ANALYSIS_HINT}>
      {TASK_KIND_LABEL.analysis}
    </span>
  );
}

/** The «…» menu item that turns the task into the other kind: where it goes and what it says. */
export function kindSwitch(kind: TaskKind): { to: TaskKind; label: string; sub: string } {
  return kind === 'analysis'
    ? { to: 'task', label: 'Сделать реализацией', sub: 'агент будет менять код' }
    : { to: 'analysis', label: 'Сделать анализом', sub: 'агент выяснит и сравнит варианты, код не тронет' };
}
