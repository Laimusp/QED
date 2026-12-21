/**
 * The mark of a deferred task (T-202, ui/design/task-later.md): a clock and the start time, Moscow's — on the card right
 * after the number and the kind, in the panel header after the status. No store and no actions here: the showcase
 * draws the same mark. What it says — lib/later.ts.
 */
import type { Task } from '@shared/api';
import { IcClock } from '../icons2';
import { laterAt, laterHint, laterText } from '../lib/later';

/** A 24 px chip on the card, a 28 px pill in the panel header (`lg`); accent once its time has come; nothing for an ordinary task. */
export function LaterChip({ task, now, lg = false }: { task: Pick<Task, 'status' | 'start_at'>; now: number; lg?: boolean }) {
  const at = laterAt(task);
  if (at === null) return null;
  return (
    <span className={`chip later${at <= now ? ' accent' : ''}${lg ? ' lg pill' : ''}`} title={laterHint(at)}>
      <IcClock size={16} /> {laterText(at, now)}
    </span>
  );
}
