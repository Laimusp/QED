import type { AgentKind, TaskStatus } from '@shared/api';

/**
 * The menu of the right mouse button on a card (T-110, CardActions.tsx, ui/design/card-menu.md): the same actions as the panel of
 * the task — its row and ⋮ (Panel.tsx) — and the card's «…» (Card.tsx), under the same conditions. An action added there
 * goes here too. On a phone «…» of the card opens this menu (T-121).
 */
export type CardAction = 'open' | 'start' | 'review' | 'stop-review' | 'done' | 'pause' | 'link' | 'merge' | 'edit' | 'kind' | 'undefer' | 'close' | 'drop' | 'delete';

/** «Удалить задачу» (T-111): the item of the card's menu and of ⋮ of the panel. */
export const DELETE_LABEL = 'Удалить задачу';
/** What a deletion takes with it — the row of the panel that asks to confirm says it before the button. */
export const DELETE_WHAT = 'Насовсем: карточка, рабочая копия с правками, ветка и разговоры по задаче';

export interface CardActionState {
  status: TaskStatus;
  /** the link search has run for it (`task.linked`) */
  linked: boolean;
  /** its links are being searched now */
  linking: boolean;
  /** «Влить ветку»: its branch did not merge and nobody merges it by itself (`canMergeAgain`, lib/release.ts) */
  mergePending: boolean;
  /** another model is connected and logged in: «Второе мнение» can start */
  helpers: boolean;
  /** the models look at the task now, or it is ordered for after the work (T-203: «Отменить» then) */
  reviewGoing: boolean;
  /** a deferred task that waits for its time (T-202, `laterAt`): «Не запускать по времени» */
  deferred?: boolean;
  /** Installed session agents. An active conversation keeps the usual «Показать сессию» action. */
  launchAgents?: readonly AgentKind[];
  defaultAgent?: AgentKind;
  /** Also offer to continue the card's conversation on its own agent, as before. */
  history?: boolean;
}

/**
 * The items in order, `'sep'` between the groups: the panel's row first (the session; in work «Второе мнение» — or
 * «Остановить» while the models look — and «Готово»), then the rare actions of ⋮ and «…» in the panel's order,
 * «Отменить задачу» and «Удалить задачу» last and apart. Only a task in the queue or in work has the menu: a closed one has
 * nothing to do.
 */
export function cardActions(s: CardActionState): (CardAction | AgentKind | 'sep')[] {
  if (s.status !== 'backlog' && s.status !== 'doing') return [];
  const doing = s.status === 'doing';
  // in the queue «В работу» stands under the session (T-213): the task goes into work, no session opens
  const main: (CardAction | AgentKind)[] = [];
  if (doing || !s.launchAgents?.length || s.history) main.push('open');
  if (!doing) {
    const agents = s.launchAgents ?? [];
    if (s.defaultAgent && agents.includes(s.defaultAgent)) main.push(s.defaultAgent);
    main.push(...agents.filter((agent) => agent !== s.defaultAgent), 'start');
  }
  // a task paused while the models look keeps «Остановить», as the line of the review in its panel does
  if (s.reviewGoing) main.push('stop-review');
  else if (doing && s.helpers) main.push('review');
  if (doing) main.push('done');
  const rare: CardAction[] = [];
  if (doing) rare.push('pause');
  if (!s.linked && !s.linking) rare.push('link');
  if (s.mergePending) rare.push('merge');
  if (!doing) rare.push('edit');
  rare.push('kind');
  if (!doing && s.deferred) rare.push('undefer');
  if (doing) rare.push('close');
  return [...main, 'sep', ...rare, 'sep', 'drop', 'delete'];
}
