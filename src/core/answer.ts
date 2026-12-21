/**
 * core: `qed answer T-042 --stdin | --text "…"` — «## Ответ Claude» of a card (T-066, SPEC §«Карточка задачи»): what Claude last said
 * to the person. `qed done` writes it by itself from the hook's files (`src/shared/answer.ts`); this command sets it by
 * hand — a card closed before QED kept answers (taken from the session's journal), or the picked answer was not the
 * one. Any status. A closed card is written in the checkout the command runs in (it has no worktree; the change goes
 * with that checkout's commit) and keeps its `updated` (the board orders closed cards by it).
 */
import { answerForCard, withAnswerSection } from '../shared/answer.js';
import { taskRef } from '../shared/labels.js';
import type { Task } from '../shared/schema.js';
import { readTask, writeTask } from '../shared/store.js';
import { refuse, rootForTask } from './common.js';

export interface AnswerResult {
  task: Task;
  /** non-empty lines of the answer as the card keeps it */
  lines: number;
}

const isClosed = (t: Task) => t.status === 'done' || t.status === 'dropped';

/** The checkout whose card the command writes: a closed task — `root` itself, an open one — its worktree when it has one. */
export function answerRoot(root: string, id: string): string {
  return isClosed(readTask(root, id)) ? root : rootForTask(root, id);
}

export function setAnswer(root: string, id: string, text: string, o: { json?: boolean } = {}): AnswerResult {
  const task = readTask(root, id);
  const answer = answerForCard(text);
  if (!answer) refuse(!!o.json, [`${taskRef(id, task.title)}: ответ пустой — записывать нечего`]);
  const saved = writeTask(root, { ...task, body: withAnswerSection(task.body, answer) }, { touch: !isClosed(task) });
  return { task: saved, lines: answer.split('\n').filter((l) => l.trim()).length };
}
