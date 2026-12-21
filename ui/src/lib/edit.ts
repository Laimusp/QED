/**
 * The edit window of a task in the queue (ui/design/task-edit.md): the text it opens with, why «Сохранить» is unavailable, the
 * lines of a refused save. Pure — the window (components/EditTask.tsx), the «…» menus and the showcase draw from it.
 */
import { TASK_TEXT_MAX, type Task, type TaskStatus } from '@shared/api';

/**
 * The item of the «…» menus (card and panel): what it does — named after the agent that names tasks and finds their links
 * (`linkAgentOf`, T-243: «Codex заново даст название…») — and why it waits while the links are being searched.
 */
export const EDIT_LABEL = 'Редактировать';
export function editSub(who: string): string {
  return `${who} заново даст название и найдёт связи`;
}
export const EDIT_SUB_LINKING = 'можно после поиска связей';

/** The hint under the text of the edit window: the same, as a sentence. */
export function editHint(who: string): string {
  return `После сохранения ${who} заново даст задаче название и найдёт её связи.`;
}

/**
 * Where the text `qed edit` replaces lies in a body — by the rules of the CLI, not of the board's markdown (they differ
 * at the edges: a ```` ~~~ ```` block, a `## Задача ##` header), or the window would show one text and the save replace
 * another, and `base` would not match what the server hashes. Step for step as the CLI reads it:
 * - `sectionSpan` / `sectionText` of src/context/common.ts: lines split by CR?LF, code blocks only by ```` ``` ````, a
 *   header — `^##\s+(.+?)\s*$` outside them, its title trimmed and compared without case, the section up to the next one;
 * - no «Задача» — `taskTextOf` of src/context/edit.ts: line ends made LF first, the text before the first `^##\s` line
 *   outside code blocks.
 */
function taskLines(body: string): string[] {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    const h2 = /^##\s+(.+?)\s*$/.exec(lines[i]);
    if (!h2) continue;
    if (start >= 0) return lines.slice(start + 1, i);
    if (h2[1].trim().toLowerCase() === 'задача') start = i;
  }
  if (start >= 0) return lines.slice(start + 1);
  const all = body.replace(/\r\n?/g, '\n').split('\n');
  let fence = false;
  for (let i = 0; i < all.length; i++) {
    if (/^\s*```/.test(all[i])) fence = !fence;
    if (!fence && /^##\s/.test(all[i])) return all.slice(0, i);
  }
  return all;
}

/**
 * The text the window opens with — what `qed edit` replaces: the «Задача» section as the card holds it (paragraphs,
 * ### headers, lists, code, HTML comments too — the save replaces the whole text, so nothing in it may be hidden and
 * vanish), a card without the section — the text before its first `## `; nothing there — the title.
 */
export function editText(task: Pick<Task, 'body' | 'title'>): string {
  return taskLines(task.body).join('\n').trim() || task.title;
}

/**
 * What the window started from as the server sees it — `base` of `PATCH {action: 'edit'}`: the text `qed edit` reads
 * (`taskTextOf`), comments and all, '' when the card has none. The task's text is another one by the time of the save
 * (another board or Claude rewrote it) → the server refuses (409) instead of wiping that out.
 */
export function editBase(task: Pick<Task, 'body'>): string {
  return taskLines(task.body).join('\n').trim();
}

/** What is sent, stored and compared: line ends LF, outer whitespace off (the server does the same). */
export function normalizeEdit(s: string): string {
  return s.replace(/\r\n?/g, '\n').trim();
}

/** The same text, line ends and outer whitespace aside. */
export function sameText(a: string, b: string): boolean {
  return normalizeEdit(a) === normalizeEdit(b);
}

/**
 * Why «Сохранить» is unavailable, the weightiest first: the task left the queue (`gone`); its text was rewritten elsewhere
 * while the window holds a draft over the old one (`changed` — the server would refuse it: `base`); its links are being
 * searched (`linking`); the text is over TASK_TEXT_MAX (`long`), empty (`empty`) or the card's own (`same`).
 * `initial` — the text the window started from, `stored` — the card's text now (both as `editText` shows them).
 */
export type EditBlock = 'gone' | 'changed' | 'linking' | 'long' | 'empty' | 'same';

export function editBlock(p: { status: TaskStatus; linking: boolean; text: string; initial: string; stored: string }): EditBlock | null {
  if (p.status !== 'backlog') return 'gone';
  if (!sameText(p.stored, p.initial)) return 'changed';
  if (p.linking) return 'linking';
  const text = normalizeEdit(p.text);
  if (text.length > TASK_TEXT_MAX) return 'long';
  if (!text) return 'empty';
  if (text === normalizeEdit(p.stored)) return 'same';
  return null;
}

/** A no-break space: the line never breaks inside «10 000». */
export const NBSP = String.fromCharCode(0xa0);

/** 10000 → «10 000», the groups of digits joined by NBSP. */
export function groupDigits(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
}

/** The line in the window for a block that needs words; an empty or unchanged text speaks for itself — null. */
export function editBlockLine(b: EditBlock | null): string | null {
  switch (b) {
    case 'gone':
      return 'Задача уже не в очереди — сохранить нельзя.';
    case 'changed':
      return EDITED_ELSEWHERE;
    case 'linking':
      return 'Ищу связи — сохранить можно, когда поиск закончится.';
    case 'long':
      return `Текст длиннее ${groupDigits(TASK_TEXT_MAX)} символов — сократи его.`;
    default:
      return null;
  }
}

/**
 * The text of the task was rewritten elsewhere (another board, a session) while the window held a draft over the old
 * one: saving would wipe that out, so the server refuses it — the draft is to be carried over by hand (an untouched
 * window simply takes the new text).
 */
export const EDITED_ELSEWHERE = 'Текст задачи изменили в другом месте → скопируй свою правку, закрой окно и открой его заново.';

/** A board newer than its server (only the board was updated): the server does not know the action yet. */
export const EDIT_OLD_SERVER = 'Сервер старой версии не умеет править задачи → перезапусти QED.';

/**
 * A refused save as lines for the window, the server's own words as they are: a 409 brings its lines (`messages`),
 * other refusals their `details`, else the one error line. An unknown action (400 from a server older than the
 * board) gets a line on what to do after it.
 */
export function refusedLines(status: number, message: string, lines: readonly string[]): string[] {
  const out = lines.length ? [...lines] : [message];
  if (status === 400 && /неизвестное действие/i.test(message)) out.push(EDIT_OLD_SERVER);
  return out;
}
