/**
 * The update of QED on the board (T-184, ui/design/update.md): what the header shows — nothing, «Обновить до X» or the
 * update going — and what a board does once with an update's outcome: reloads (its interface is older than the server
 * it talks to) or tells it in a toast. Pure: the header and the tests call it.
 */
import { UPDATE_STEPS, type UpdateState } from '@shared/api';
import { UPDATE_STEP_LABEL } from '@shared/labels';

export type UpdateView =
  | { kind: 'none' }
  | {
      kind: 'offer';
      version: string;
      /** the running version */
      from: string;
      notes: string[];
      /** «4 ноября»; '' — not known */
      date: string;
      /** why it cannot go now — the hint says it, the click hears it from the server */
      blocked: string[];
      /** sessions of Claude the update closes; 0 — they go on */
      closes: number;
    }
  | {
      kind: 'going';
      step: number;
      /** «Собираю · 2 из 3» */
      label: string;
      /** how much of the button the fill covers, 0…1 */
      share: number;
    };

export function updateView(u: UpdateState | null, now = Date.now()): UpdateView {
  if (!u) return { kind: 'none' };
  if (u.run?.status === 'running') return going(u.run.step);
  const a = u.available;
  if (!a) return { kind: 'none' };
  return { kind: 'offer', version: a.version, from: u.version, notes: a.notes, date: releaseDate(a.published, now), blocked: u.blocked, closes: u.closes };
}

/** The update going at `step` (1…UPDATE_STEPS): the fill stands in the middle of the step. */
export function going(step: number): Extract<UpdateView, { kind: 'going' }> {
  const n = Math.min(Math.max(Math.round(step) || 1, 1), UPDATE_STEPS);
  return { kind: 'going', step: n, label: `${UPDATE_STEP_LABEL[n - 1]} · ${n} из ${UPDATE_STEPS}`, share: (n - 0.5) / UPDATE_STEPS };
}

/** «4 ноября» (another year — «4 ноября 2025»); '' — no date. */
export function releaseDate(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!iso || Number.isNaN(t)) return '';
  const d = new Date(t);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('ru-RU', sameYear ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' }).replace(/\s*г\.$/, '');
}

export type UpdateOutcome = { kind: 'reload'; id: string } | { kind: 'toast'; id: string; level: 'success' | 'error'; message: string } | null;

/**
 * What a board does with the last update: `built` — the version its interface is of (`__QED_VERSION__`), `seen` — the
 * update it told already (localStorage), `reloaded` — the update it reloaded for already in this tab (sessionStorage:
 * a build that keeps saying another version reloads once, never in a loop).
 */
export function updateOutcome(u: UpdateState | null, built: string, seen: string | null, reloaded: string | null): UpdateOutcome {
  const run = u?.run;
  if (!u || !run || run.status === 'running' || seen === run.id) return null;
  if (run.status === 'updated') {
    if (u.version === run.to && built !== run.to && reloaded !== run.id) return { kind: 'reload', id: run.id };
    const sessions = run.kept === false ? 'сессии закрылись при обновлении' : 'сессии работали без перерыва';
    return { kind: 'toast', id: run.id, level: 'success', message: `QED обновлён до ${run.to}: ${sessions}` };
  }
  return { kind: 'toast', id: run.id, level: 'error', message: `QED не обновился до ${run.to}: ${run.error ?? 'причина не записана'}` };
}
