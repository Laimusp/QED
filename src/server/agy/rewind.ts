/**
 * The rewind of a session on Antigravity (T-254, T-326): to before a message of the person — it and everything after it
 * go from agy's conversation, so the model sees them no more — or to any item of Antigravity's answer (text, Thinking,
 * tool call, subagent, question, plan), where that item stays and everything strictly after it goes. With `files`, what
 * agy's own file edits changed strictly after the kept point goes back too, as «Откатить и вернуть файлы» of Claude Code
 * and Codex (T-233).
 *
 * ACP has no rewind (agy 1.5–1.6), agy's language server has (ls.ts): `RevertToCascadeStep` with `conversationOnly` cuts
 * the conversation's steps (`0..keepLast` stay, `-1` — empty), leaving files untouched. Live on agy 1.5.14 and 1.6.0:
 * - only ACP must release the conversation around the cut. For a shared 1.6 server the same `reloadAround` messages
 *   suspend the journal projection and rebuild it afterwards. The daemon and terminal stay connected.
 * - cutting mid-turn to a `PLANNER_RESPONSE` (even one that declared `toolCalls`) or to an individual tool step inside a
 *   parallel batch is accepted cleanly by agy for both Gemini and Claude models (agy handles missing tool responses
 *   itself on the next turn and replays only the kept steps);
 * - cutting to any step before a `CORTEX_STEP_TYPE_CHECKPOINT` (`/compact` or auto-compaction) removes the checkpoint
 *   step and truncates `steps`, `gen_metadata`, and `executor_metadata` in `conversations/<id>.db`, so neither the
 *   live session nor a fresh `agy acp` process remembers the compaction summary or later turns.
 *
 * The files go back first, by the whole texts of agy's edits strictly after `keepLast` (undo.ts, agent/undo.ts); a file
 * changed since stays and a line of the chat names it — a line of the session's journal written with ack and anchored to
 * the rewound tail, so it appears immediately and stays over reloads and server restarts. If the conversation cut fails
 * or cannot be verified, the files go back as they were.
 *
 * Matching a `ChatItem` to its step in `GetCascadeTrajectory`:
 * - `user` (not queued): visible `CORTEX_STEP_TYPE_USER_INPUT` steps (skipping hidden `<qed-context>`-only prompts and
 *   answers absorbed into `CORTEX_STEP_TYPE_ASK_QUESTION`), matched by full normalized text (or genuine `clip()` head+tail)
 *   and occurrence index; `keepLast = at - 1`.
 * - `tool` (except `Thinking` and `plan:*`), `agent`, `question`: exact match by `metadata.toolCall.id` (stripping a
 *   multi-file `:<n>` suffix from `items.ts`), falling back to `plannerResponse.toolCalls[].id`; `keepLast = at`.
 * - `text`, `Thinking`, `plan` / `plan:*`: bounded to the exact step window `(lo, hi)` between the nearest anchored
 *   earlier/later `user` or `toolCallId` items (refusing unanchored turns), then matched against
 *   `CORTEX_STEP_TYPE_PLANNER_RESPONSE` (`modifiedResponse` / `response` / `thinking`, supporting genuine `clip()`
 *   head+tail and replay-merged consecutive planner texts) or plan steps; `keepLast = at`.
 */
import { CHAT_TEXT_MAX, type ChatItem, type ChatTextItem, type ChatToolItem } from '../../shared/api.js';
import { AGENT_LABEL } from '../../shared/labels.js';
import type { DrivenRewind } from '../agent/driver.js';
import { keptNote, planRestore, readFile, writeRestore, type Restored } from '../agent/undo.js';
import { ChatRefusal } from '../chat/asks.js';
import { CHAT_MESSAGE_MAX, clip, personText, relPath } from '../chat/parse.js';
import { THOUGHT_TOOL } from './chat.js';
import { stripQedContext } from './journal.js';
import { agyLs, isTrajectoryBusy, type AgyLs, type AgyStep } from './ls.js';
import { isDaemon } from './background.js';
import { isObj } from './items.js';
import { changesFrom, normPathKey } from './undo.js';

const WHO = AGENT_LABEL.antigravity;
const PLAN_TOOLS = new Set(['update_steps', 'exit_plan_mode', 'ExitPlanMode', 'write_plan', 'todo_write', 'TodoWrite']);

/** Resolved rewind point in agy's `steps[]`. */
export interface AgyCutTarget {
  /** Index of the matched item's own step in `steps[]`. */
  step: number;
  /** `stepIndex` passed to `RevertToCascadeStep`: steps `0..keepLast` stay (`-1` = empty conversation). */
  keepLast: number;
  /** First step index whose file edits are undone when `files` is true (`keepLast + 1`). */
  filesFrom: number;
}

/** What the rewind needs of a live session on Antigravity (`AgySession`, session.ts). */
export interface AgyRewindSession {
  /** the board's session: the token of its agy's language server is made of it (ls.ts `agyLsToken`) */
  readonly id: string;
  /** agy's conversation (the ACP `sessionId`); null — none yet */
  readonly conversation: string | null;
  readonly cwd: string;
  /** a turn runs or a message waits to go */
  busy(): boolean;
  /** true when an interactive question card is still waiting for the person's answer */
  hasOpenAsk?(): boolean;
  /** question text currently held by the session, if any */
  heldQuestion?(): string | null;
  /** true while the conversation is in the terminal or returning to chat */
  inTerminal?(): boolean;
  /** reclaim the conversation from the terminal, wait until chat mode is ready and refresh chat rows */
  ensureChat?(): Promise<void>;
  /** run `fn` exclusively as a rewind (refuses concurrent rewinds; holds off terminal auto-open and queues new sends after it) */
  runRewind?<T>(fn: () => Promise<T>): Promise<T>;
  /** the pid of `agy.exe acp`; null — not known */
  agyPid(): number | null;
  sharedServer?(): AgyLs | undefined;
  /** the chat's rows now */
  items(): readonly ChatItem[];
  /** `fn` while agy holds no conversation (`session/close` → fn → `session/load`); a failed `fn` — loaded all the same, thrown */
  reloadAround<T>(fn: () => Promise<T>): Promise<T>;
  /** a line of the chat that stays (written to journal with ack and read into chat before returning) */
  note(text: string): Promise<void> | void;
  /** clears stale pre-rewind rows when `session/load` fails after a confirmed cut */
  invalidateAfterRewind?(text: string): Promise<void> | void;
  log(line: string): void;
}

function normSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The words of a message as the chat and agy's step are compared by: whitespace collapsed to single spaces. */
export function sameWords(text: string): string {
  return normSpace(text);
}

function stepRawTexts(step: AgyStep): string[] {
  const items = Array.isArray(step.userInput?.items) ? step.userInput.items : [];
  const texts = items.map((i) => (typeof i?.text === 'string' ? i.text : '')).filter((t) => t);
  return texts.length ? texts : typeof step.userInput?.userResponse === 'string' && step.userInput.userResponse ? [step.userInput.userResponse] : [];
}

/** The text of a step of the person as the chat shows it (chat.ts `promptText`: QED's parts out). */
export function stepText(step: AgyStep): string {
  return personText(stepRawTexts(step).map((t) => stripQedContext(t)).filter((t) => t.trim()).join('\n'));
}

/** True for a QED-only prompt (`<qed-context>` without person's words or pictures): never shown as a chat row. */
function isHiddenQedStep(step: AgyStep): boolean {
  const raw = stepRawTexts(step);
  if (!raw.length) return false;
  const media = step.userInput?.media;
  if (Array.isArray(media) && media.length > 0) return false;
  return sameWords(stepText(step)) === '';
}

/** Distinct non-empty response texts of a `PLANNER_RESPONSE` step (`modifiedResponse` first, then `response`). */
function plannerTexts(step: AgyStep): string[] {
  if (step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') return [];
  const pr = step.plannerResponse;
  if (!pr || typeof pr !== 'object') return [];
  const out: string[] = [];
  for (const v of [pr.modifiedResponse, pr.response]) {
    if (typeof v === 'string' && v.trim() && !out.includes(v)) out.push(v);
  }
  return out;
}

/** Thinking text of a `PLANNER_RESPONSE` step, or `''` when absent. */
function plannerThinking(step: AgyStep): string {
  if (step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') return '';
  const t = step.plannerResponse?.thinking;
  return typeof t === 'string' && t.trim() ? t : '';
}

function isPlanStep(step: AgyStep): boolean {
  if (step.type === 'CORTEX_STEP_TYPE_PLAN') return true;
  const name = step.metadata?.toolCall?.name;
  return typeof name === 'string' && PLAN_TOOLS.has(name);
}

/** Formats `update_steps` / `TodoWrite` tool call arguments in the same `[x]/[ ]/[~]` shape as `chat.ts` `plan` rows. */
function planStepDetail(step: AgyStep): string | null {
  const raw = step.metadata?.toolCall?.argumentsJson;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const list = Array.isArray(parsed.steps) ? parsed.steps : Array.isArray(parsed.entries) ? parsed.entries : Array.isArray(parsed.todos) ? parsed.todos : null;
    if (!list) return null;
    const lines = list
      .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
      .map((x) => {
        const content = typeof x.title === 'string' ? x.title : typeof x.content === 'string' ? x.content : '';
        const status = typeof x.status === 'string' ? x.status : 'pending';
        const mark = status === 'completed' || status === 'done' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]';
        return content ? `${mark} ${content}` : '';
      })
      .filter(Boolean);
    return lines.length ? lines.join('\n') : null;
  } catch {
    return null;
  }
}

/** Detects text genuinely clipped by `clip(text, maxLen)` (`\n…\n` at the exact head/tail cut boundary). */
function isClippedAt(text: string, maxLen: number): { head: string; tail: string } | null {
  if (text.length < maxLen - 2 || text.length > maxLen) return null;
  const tailLen = Math.floor(maxLen / 4);
  const headLen = maxLen - tailLen - 3;
  const at = text.slice(headLen, headLen + 3) === '\n…\n' ? headLen : text.slice(headLen - 1, headLen + 2) === '\n…\n' ? headLen - 1 : -1;
  if (at < 0) return null;
  return { head: text.slice(0, at), tail: text.slice(at + 3) };
}

/**
 * Strictly matches full step text against a chat item's text: exact normalized equality (full length, start and end),
 * plus head+tail matching ONLY when the chat string was genuinely clipped by `clip(..., maxLen)`.
 */
function matchesText(candidateRaw: string, itemRaw: string, maxLen: number): boolean {
  const itemNorm = normSpace(itemRaw);
  const candNorm = normSpace(candidateRaw);
  if (!itemNorm || !candNorm) return false;
  if (candNorm === itemNorm) return true;
  const clipped = isClippedAt(itemRaw, maxLen);
  if (clipped && candidateRaw.length > maxLen - 64) {
    if (normSpace(clip(candidateRaw, maxLen)) === itemNorm) return true;
    const headNorm = normSpace(clipped.head);
    const tailNorm = normSpace(clipped.tail);
    if (headNorm && candNorm.startsWith(headNorm) && (!tailNorm || candNorm.endsWith(tailNorm)) && candNorm.length >= headNorm.length + tailNorm.length) {
      return true;
    }
  }
  return false;
}

/** Full-string equality ignoring whitespace (only for mid-word chunk split tolerance — never a prefix check). */
function sameNoSpace(a: string, b: string): boolean {
  const ca = a.replace(/\s+/g, '');
  const cb = b.replace(/\s+/g, '');
  return ca.length > 0 && ca === cb;
}

/** Matches a `Thinking` step against a chat `Thinking` row (`detail`, clipped `detail`, or `title` fallback). */
function matchesThoughtText(candidateRaw: string, detail: string | undefined, title: string): boolean {
  if (detail && detail.trim()) return matchesText(candidateRaw, detail, CHAT_TEXT_MAX);
  const firstLine = normSpace(candidateRaw.split('\n').find((l) => l.trim()) ?? '');
  if (!firstLine) return false;
  if (title.endsWith('…')) {
    const clean = normSpace(title.slice(0, -1));
    return clean.length > 0 && firstLine.startsWith(clean);
  }
  const clean = normSpace(title);
  return clean.length > 0 && firstLine === clean;
}

/**
 * Checks whether a span of consecutive planner steps (`span`) matches `targetText` when joined directly (`''`, as
 * `chat.ts` concatenates consecutive `agent_message_chunk`s) or with whitespace (`' '`), checking all
 * `modifiedResponse`/`response` variants with prefix pruning.
 */
function matchesMergedTexts(span: readonly { texts: string[] }[], targetText: string, maxLen: number): boolean {
  const clipped = isClippedAt(targetText, maxLen);
  const targetNorm = normSpace(targetText);
  const headNorm = clipped ? normSpace(clipped.head) : '';
  if (!targetNorm) return false;
  const fitsPrefix = (partial: string): boolean => {
    const pNorm = normSpace(partial);
    if (!pNorm) return true;
    if (!clipped) return targetNorm.startsWith(pNorm);
    return pNorm.length <= headNorm.length ? headNorm.startsWith(pNorm) : pNorm.startsWith(headNorm);
  };
  for (const sep of ['', ' '] as const) {
    let states: string[] = [''];
    for (let i = 0; i < span.length && states.length; i++) {
      const next: string[] = [];
      const seen = new Set<string>();
      for (const cur of states) {
        for (const variant of span[i].texts) {
          const combined = i === 0 ? variant : `${cur}${sep}${variant}`;
          if (i < span.length - 1 && !fitsPrefix(combined)) continue;
          const key = normSpace(combined);
          if (seen.has(key)) continue;
          seen.add(key);
          next.push(combined);
        }
      }
      states = next;
    }
    if (states.some((s) => matchesText(s, targetText, maxLen))) return true;
  }
  return false;
}

/**
 * Aligns visible window rows (`rowCount`) chronologically left-to-right against candidate `PLANNER_RESPONSE` steps
 * (`candCount`) as non-overlapping spans `[a..b]`, returning the end candidate index (`b`) assigned to each row, or
 * `null` if no valid ordered alignment exists. Prefers a contiguous full cover of `0..candCount-1`, then falls back
 * to an ordered subsequence (allowing skipped hidden planner steps such as suppressed ask text or trailing live rows).
 */
function alignSpans(rowCount: number, candCount: number, matches: (start: number, end: number, rowIdx: number) => boolean): number[] | null {
  if (rowCount === 0 || candCount < rowCount) return null;
  const matchMemo = new Map<string, boolean>();
  const ok = (s: number, e: number, r: number): boolean => {
    const k = `${s}:${e}:${r}`;
    const cached = matchMemo.get(k);
    if (cached !== undefined) return cached;
    const v = matches(s, e, r);
    matchMemo.set(k, v);
    return v;
  };

  const contigMemo = new Map<string, number[] | null>();
  const solveContig = (row: number, start: number): number[] | null => {
    if (row === rowCount) return start === candCount ? [] : null;
    const k = `${row}:${start}`;
    if (contigMemo.has(k)) return contigMemo.get(k)!;
    const remainingRows = rowCount - row - 1;
    const maxEnd = candCount - 1 - remainingRows;
    for (let end = start; end <= maxEnd; end++) {
      if (!ok(start, end, row)) continue;
      const tail = solveContig(row + 1, end + 1);
      if (tail) {
        const ans = [end, ...tail];
        contigMemo.set(k, ans);
        return ans;
      }
    }
    contigMemo.set(k, null);
    return null;
  };
  const contig = solveContig(0, 0);
  if (contig) return contig;

  const ordMemo = new Map<string, number[] | null>();
  const solveOrdered = (row: number, minStart: number): number[] | null => {
    if (row === rowCount) return [];
    const k = `${row}:${minStart}`;
    if (ordMemo.has(k)) return ordMemo.get(k)!;
    const remainingRows = rowCount - row - 1;
    const maxEnd = candCount - 1 - remainingRows;
    for (let start = minStart; start <= maxEnd; start++) {
      for (let end = start; end <= maxEnd; end++) {
        if (!ok(start, end, row)) continue;
        const tail = solveOrdered(row + 1, end + 1);
        if (tail) {
          const ans = [end, ...tail];
          ordMemo.set(k, ans);
          return ans;
        }
      }
    }
    ordMemo.set(k, null);
    return null;
  };
  return solveOrdered(0, 0);
}

/** Compares `left[0..count-1]` against `before[0..count-1]` on step type, toolCallId, text, thinking, and checkpoint fields (В9). */
function daemonCommand(step: AgyStep): boolean {
  if (step.runCommand && isDaemon(step.runCommand)) return true;
  const tool = step.metadata?.toolCall;
  if (tool?.name !== 'run_command' || !tool.argumentsJson) return false;
  try {
    const args = JSON.parse(tool.argumentsJson);
    return isObj(args) && isDaemon(args);
  } catch { return false; }
}

function matchesStepPrefix(before: readonly AgyStep[], left: readonly AgyStep[], count: number): boolean {
  if (left.length !== count || before.length < count) return false;
  for (let i = 0; i < count; i++) {
    const a = before[i];
    const b = left[i];
    if (a.type !== b.type) return false;
    if ((a.metadata?.toolCall?.id ?? '') !== (b.metadata?.toolCall?.id ?? '')) return false;
    if (a.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      if (a.userInput?.clientMessageId !== b.userInput?.clientMessageId) return false;
      if (sameWords(stepText(a)) !== sameWords(stepText(b))) return false;
      if ((a.userInput?.media?.length ?? 0) !== (b.userInput?.media?.length ?? 0)) return false;
    } else if (a.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
      const at = plannerTexts(a).map(sameWords);
      const bt = plannerTexts(b).map(sameWords);
      if (at.length !== bt.length || at.some((t, k) => t !== bt[k])) return false;
      if (sameWords(plannerThinking(a)) !== sameWords(plannerThinking(b))) return false;
      const ac = (a.plannerResponse?.toolCalls ?? []).map((t) => t?.id ?? '');
      const bc = (b.plannerResponse?.toolCalls ?? []).map((t) => t?.id ?? '');
      if (ac.length !== bc.length || ac.some((id, k) => id !== bc[k])) return false;
    } else if (a.type === 'CORTEX_STEP_TYPE_CHECKPOINT') {
      if (a.checkpoint?.includedStepIndexEnd !== b.checkpoint?.includedStepIndexEnd) return false;
      if (sameWords(a.checkpoint?.sessionSummary ?? '') !== sameWords(b.checkpoint?.sessionSummary ?? '')) return false;
    }
  }
  return true;
}

/** Items belonging to the current conversation: after the last «Новый разговор» (`note: 'clear'`). */
function currentConversationItems(items: readonly ChatItem[]): ChatItem[] {
  let from = 0;
  items.forEach((i, n) => {
    if (i.kind === 'note' && i.note === 'clear') from = n + 1;
  });
  return items.slice(from);
}

/** True when `item` has an ACP `toolCallId` that maps directly to `step.metadata.toolCall.id`. */
function isToolIdItem(item: ChatItem): boolean {
  if (item.kind === 'agent' || item.kind === 'question') return true;
  return item.kind === 'tool' && item.name !== THOUGHT_TOOL && !item.id.startsWith('plan:');
}

/** True when a user item immediately after an answered `ask_question` was absorbed into that step (no `USER_INPUT` step). */
function isAbsorbedAskAnswer(convItems: readonly ChatItem[], userIdx: number, anchorStep: ReadonlyMap<number, number>, steps: readonly AgyStep[]): boolean {
  const item = convItems[userIdx];
  if (item?.kind !== 'user') return false;
  const words = sameWords(item.text);
  if (!words) return false;
  // Only a user row immediately after the question card (ignoring notes) can be an absorbed answer;
  // any intervening assistant text/tool/agent/plan/user proves the conversation moved past that question.
  let qStepIdx: number | undefined;
  for (let i = userIdx - 1; i >= 0; i--) {
    const prev = convItems[i];
    if (prev.kind === 'note') continue;
    if (prev.kind === 'question') qStepIdx = anchorStep.get(i);
    break;
  }
  if (qStepIdx === undefined) return false;
  const qStep = steps[qStepIdx];
  const qs = qStep?.askQuestion?.questions;
  if (!Array.isArray(qs)) return false;
  const matched = qs.some((q) => typeof q?.writeInResponse === 'string' && matchesText(q.writeInResponse, item.text, CHAT_MESSAGE_MAX));
  if (!matched) return false;
  // If agy did NOT create a USER_INPUT with those words right after the ASK_QUESTION step, it absorbed the answer.
  for (let s = qStepIdx + 1; s < steps.length; s++) {
    const st = steps[s];
    if (st.type === 'CORTEX_STEP_TYPE_USER_INPUT' && !isHiddenQedStep(st)) {
      return !matchesText(stepText(st), item.text, CHAT_MESSAGE_MAX);
    }
    if (st.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') return true;
  }
  return true;
}

/**
 * Resolves the rewind point in agy's `steps[]` for any rewindable `ChatItem` (`user`, non-`live` `text`, `tool`
 * including `Thinking` and `TodoWrite`, `agent`, `question`, `plan`). Returns `null` when the item is not rewindable,
 * belongs to a conversation before `/new`, or is no longer present in `steps[]`.
 */
export function cutTarget(steps: readonly AgyStep[], items: readonly ChatItem[], itemId: string): AgyCutTarget | null {
  const convItems = currentConversationItems(items);
  const targetIdx = convItems.findIndex((i) => i.id === itemId);
  if (targetIdx < 0) return null;
  const target = convItems[targetIdx];
  if (target.kind === 'note') return null;
  if (target.kind === 'user' && target.queued) return null;
  if (target.kind === 'text' && target.live) return null;

  // Map tool execution steps (and fallback planner toolCalls) by toolCall.id.
  const stepByToolId = new Map<string, number>();
  const plannerByToolId = new Map<string, number>();
  for (let n = 0; n < steps.length; n++) {
    const s = steps[n];
    const tid = s.metadata?.toolCall?.id;
    if (typeof tid === 'string' && tid) stepByToolId.set(tid, n);
    if (s.type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && Array.isArray(s.plannerResponse?.toolCalls)) {
      for (const tc of s.plannerResponse.toolCalls) {
        if (typeof tc?.id === 'string' && tc.id && !plannerByToolId.has(tc.id)) plannerByToolId.set(tc.id, n);
      }
    }
  }
  const toolStepOf = (id: string): number | undefined => {
    const exact = stepByToolId.get(id);
    if (exact !== undefined) return exact;
    const multi = /^(.+):\d+$/.exec(id);
    if (multi) {
      const base = stepByToolId.get(multi[1]);
      if (base !== undefined) return base;
    }
    const pExact = plannerByToolId.get(id);
    if (pExact !== undefined) return pExact;
    if (multi) return plannerByToolId.get(multi[1]);
    return undefined;
  };

  // Anchor pass 1: tool-ID items (`tool`, `agent`, `question`).
  const anchorStep = new Map<number, number>();
  for (let i = 0; i < convItems.length; i++) {
    const it = convItems[i];
    if (!isToolIdItem(it)) continue;
    const st = toolStepOf(it.id);
    if (st !== undefined) anchorStep.set(i, st);
  }

  // Anchor pass 2: visible `user` items matched in order against visible `CORTEX_STEP_TYPE_USER_INPUT` steps.
  const userSteps: Array<{ idx: number; raw: string; norm: string }> = [];
  for (let n = 0; n < steps.length; n++) {
    const s = steps[n];
    if (s.type !== 'CORTEX_STEP_TYPE_USER_INPUT' || isHiddenQedStep(s)) continue;
    const raw = stepText(s);
    userSteps.push({ idx: n, raw, norm: sameWords(raw) });
  }
  const userMatches = (us: { raw: string; norm: string }, itemText: string): boolean => {
    const itemNorm = sameWords(itemText);
    if (!itemNorm) return us.norm === '';
    return matchesText(us.raw, itemText, CHAT_MESSAGE_MAX);
  };
  const seenWords = new Map<string, number>();
  const userAnchorStep = new Map<number, number>();
  const absorbedUserIdx = new Set<number>();
  for (let i = 0; i < convItems.length; i++) {
    const it = convItems[i];
    if (it.kind !== 'user' || it.queued) continue;
    if (isAbsorbedAskAnswer(convItems, i, anchorStep, steps)) {
      absorbedUserIdx.add(i);
      continue;
    }
    const words = sameWords(it.text);
    const nth = seenWords.get(words) ?? 0;
    seenWords.set(words, nth + 1);
    let seen = 0;
    for (const us of userSteps) {
      if (!userMatches(us, it.text)) continue;
      if (seen++ === nth) {
        anchorStep.set(i, us.idx);
        userAnchorStep.set(i, us.idx);
        break;
      }
    }
  }

  if (target.kind === 'user') {
    const at = anchorStep.get(targetIdx);
    if (at === undefined) return null;
    return { step: at, keepLast: at - 1, filesFrom: at };
  }

  if (isToolIdItem(target)) {
    const at = anchorStep.get(targetIdx);
    if (at === undefined) return null;
    return { step: at, keepLast: at, filesFrom: at + 1 };
  }

  // If the enclosing visible user turn itself is no longer in `steps[]`, synthetic rows from that turn cannot match.
  for (let i = targetIdx - 1; i >= 0; i--) {
    const prev = convItems[i];
    if (prev.kind === 'user' && !prev.queued && !absorbedUserIdx.has(i)) {
      if (!userAnchorStep.has(i)) return null;
      break;
    }
  }

  // Synthetic-ID items (`text`, `Thinking`, `plan`, `plan:*` TodoWrite): bound by nearest earlier/later anchors.
  const findBounds = (anchors: ReadonlyMap<number, number>) => {
    let loIdx = -1;
    let lo = -1;
    for (let i = targetIdx - 1; i >= 0; i--) {
      const s = anchors.get(i);
      if (s !== undefined) {
        loIdx = i;
        lo = s;
        break;
      }
    }
    let hiIdx = convItems.length;
    let hi = steps.length;
    for (let i = targetIdx + 1; i < convItems.length; i++) {
      const s = anchors.get(i);
      if (s !== undefined) {
        hiIdx = i;
        hi = s;
        break;
      }
    }
    return { loIdx, lo, hiIdx, hi };
  };

  let bounds = findBounds(anchorStep);
  if (bounds.lo >= bounds.hi) bounds = findBounds(userAnchorStep);
  const { loIdx, lo, hiIdx, hi } = bounds;
  if (lo >= hi) return null;

  if (target.kind === 'text') {
    const windowTexts = convItems.slice(loIdx + 1, hiIdx).filter((x): x is ChatTextItem => x.kind === 'text' && !x.live);
    const posInWindow = windowTexts.findIndex((x) => x.id === target.id);
    if (posInWindow < 0) return null;

    const candidates: Array<{ idx: number; texts: string[] }> = [];
    for (let n = lo + 1; n < hi; n++) {
      const texts = plannerTexts(steps[n]);
      if (texts.length) candidates.push({ idx: n, texts });
    }

    // Chronological ordered alignment of window text rows against planner steps (handles mixed merged + single rows, В3).
    const aligned = alignSpans(windowTexts.length, candidates.length, (start, end, rowIdx) => {
      const row = windowTexts[rowIdx];
      if (start === end) return candidates[start].texts.some((t) => matchesText(t, row.text, CHAT_MESSAGE_MAX));
      return matchesMergedTexts(candidates.slice(start, end + 1), row.text, CHAT_MESSAGE_MAX);
    });
    if (aligned) {
      const stepIdx = candidates[aligned[posInWindow]].idx;
      return { step: stepIdx, keepLast: stepIdx, filesFrom: stepIdx + 1 };
    }

    // Exact full-string equality ignoring whitespace (handles mid-word live chunk split, never a prefix match).
    if (windowTexts.length === candidates.length && posInWindow < candidates.length) {
      const c = candidates[posInWindow];
      if (c.texts.some((t) => sameNoSpace(t, target.text))) {
        return { step: c.idx, keepLast: c.idx, filesFrom: c.idx + 1 };
      }
    }
    return null;
  }

  if (target.kind === 'tool' && target.name === THOUGHT_TOOL) {
    const windowThoughts = convItems.slice(loIdx + 1, hiIdx).filter((x): x is ChatToolItem => x.kind === 'tool' && x.name === THOUGHT_TOOL);
    const posInWindow = windowThoughts.findIndex((x) => x.id === target.id);
    if (posInWindow < 0) return null;
    const targetRaw = target.detail || target.title;

    const candidates: Array<{ idx: number; thinking: string }> = [];
    for (let n = lo + 1; n < hi; n++) {
      const thinking = plannerThinking(steps[n]);
      if (thinking) candidates.push({ idx: n, thinking });
    }

    // Chronological ordered alignment of window Thinking rows against planner thinking steps (В3).
    const aligned = alignSpans(windowThoughts.length, candidates.length, (start, end, rowIdx) => {
      const row = windowThoughts[rowIdx];
      if (start === end) return matchesThoughtText(candidates[start].thinking, row.detail, row.title);
      const span = candidates.slice(start, end + 1);
      return row.detail?.trim()
        ? matchesMergedTexts(
            span.map((c) => ({ texts: [c.thinking] })),
            row.detail,
            CHAT_TEXT_MAX,
          )
        : matchesThoughtText(span.map((c) => c.thinking).join('\n\n'), row.detail, row.title);
    });
    if (aligned) {
      const stepIdx = candidates[aligned[posInWindow]].idx;
      return { step: stepIdx, keepLast: stepIdx, filesFrom: stepIdx + 1 };
    }

    // Exact full-string equality ignoring whitespace (never a prefix match).
    if (windowThoughts.length === candidates.length && posInWindow < candidates.length) {
      const c = candidates[posInWindow];
      if (sameNoSpace(c.thinking, targetRaw)) {
        return { step: c.idx, keepLast: c.idx, filesFrom: c.idx + 1 };
      }
    }
    return null;
  }

  if (target.kind === 'plan') {
    const byId = toolStepOf(target.id);
    if (byId !== undefined) return { step: byId, keepLast: byId, filesFrom: byId + 1 };
    for (let n = lo + 1; n < hi; n++) {
      if (isPlanStep(steps[n])) return { step: n, keepLast: n, filesFrom: n + 1 };
      if (plannerTexts(steps[n]).some((t) => matchesText(t, target.plan, CHAT_MESSAGE_MAX))) {
        return { step: n, keepLast: n, filesFrom: n + 1 };
      }
    }
    return null;
  }

  if (target.kind === 'tool' && target.id.startsWith('plan:')) {
    const windowPlans = convItems.slice(loIdx + 1, hiIdx).filter((x): x is ChatToolItem => x.kind === 'tool' && x.id.startsWith('plan:'));
    const posInWindow = windowPlans.findIndex((x) => x.id === target.id);
    const allPlans = convItems.filter((x) => x.kind === 'tool' && x.id.startsWith('plan:'));
    const legacySingleSlot = allPlans.length === 1 && !/^plan:\d+$/.test(target.id);

    // 1. Legacy single-slot `plan:<sessionId>` overwritten in place before later tools/edits: check FIRST (even when
    //    plan content repeats across `plan A -> Edit -> plan A`, М3) so intermediate edits are never reverted.
    if (legacySingleSlot) {
      const allPlanSteps: number[] = [];
      for (let n = lo + 1; n < steps.length; n++) {
        if (isPlanStep(steps[n])) allPlanSteps.push(n);
      }
      if (target.detail?.trim()) {
        for (let i = allPlanSteps.length - 1; i >= 0; i--) {
          const n = allPlanSteps[i];
          const d = planStepDetail(steps[n]);
          if (d && matchesText(d, target.detail, CHAT_TEXT_MAX)) return { step: n, keepLast: n, filesFrom: n + 1 };
        }
      }
      if (allPlanSteps.length) {
        const last = allPlanSteps[allPlanSteps.length - 1];
        return { step: last, keepLast: last, filesFrom: last + 1 };
      }
      for (let n = steps.length - 1; n >= 0; n--) {
        if (isPlanStep(steps[n])) return { step: n, keepLast: n, filesFrom: n + 1 };
      }
      return null;
    }

    const windowPlanSteps: number[] = [];
    for (let n = lo + 1; n < hi; n++) {
      if (isPlanStep(steps[n])) windowPlanSteps.push(n);
    }

    // 2. Exact content match against plan step arguments inside `(lo, hi)` for chronological `plan:<seq>` rows.
    if (target.detail?.trim()) {
      const targetNorm = sameWords(target.detail);
      const nth = posInWindow >= 0 ? windowPlans.slice(0, posInWindow).filter((x) => sameWords(x.detail ?? '') === targetNorm).length : 0;
      let seen = 0;
      for (const n of windowPlanSteps) {
        const d = planStepDetail(steps[n]);
        if (d && matchesText(d, target.detail, CHAT_TEXT_MAX)) {
          if (seen++ === nth) return { step: n, keepLast: n, filesFrom: n + 1 };
        }
      }
    }

    // 3. Positional fallback strictly within `(lo, hi)` for chronological `plan:<seq>` rows without step args.
    if (posInWindow >= 0 && posInWindow < windowPlanSteps.length) {
      const n = windowPlanSteps[posInWindow];
      return { step: n, keepLast: n, filesFrom: n + 1 };
    }
    if (windowPlanSteps.length === 1) {
      const n = windowPlanSteps[0];
      return { step: n, keepLast: n, filesFrom: n + 1 };
    }
    return null;
  }

  return null;
}

/**
 * The step of agy's conversation that chat item `itemId` maps to (its index in `steps`); null — the chat has no such
 * rewindable item, or the conversation has no matching step (e.g. cut elsewhere in agy's terminal).
 */
export function cutStep(steps: readonly AgyStep[], items: readonly ChatItem[], itemId: string): number | null {
  return cutTarget(steps, items, itemId)?.step ?? null;
}

/** The turn of a row for the rewind (`AgentDriver.turnOf`): a user message is its own turn; agent items return null so the composer stays empty. */
export function agyTurnOf(items: readonly ChatItem[], itemId: string): string | null {
  return items.some((i) => i.id === itemId && i.kind === 'user' && !i.queued) ? itemId : null;
}

function itemsSameKindAndContent(a: ChatItem, b: ChatItem): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'user' && b.kind === 'user') {
    if (!sameWords(a.text) && !sameWords(b.text)) return (a.images ?? 0) === (b.images ?? 0);
    return matchesText(b.text, a.text, CHAT_MESSAGE_MAX);
  }
  if (a.kind === 'text' && b.kind === 'text') return matchesText(b.text, a.text, CHAT_MESSAGE_MAX);
  if (a.kind === 'tool' && b.kind === 'tool') {
    if (a.name !== b.name) return false;
    if (a.name === THOUGHT_TOOL) return matchesThoughtText(b.detail || b.title, a.detail, a.title);
    if (a.id.startsWith('plan:') && b.id.startsWith('plan:')) {
      return a.detail && b.detail ? matchesText(b.detail, a.detail, CHAT_TEXT_MAX) : a.title === b.title;
    }
    return a.id === b.id;
  }
  if (a.kind === 'plan' && b.kind === 'plan') return matchesText(b.plan, a.plan, CHAT_MESSAGE_MAX);
  return a.id === b.id;
}

/**
 * Checks whether the visible conversation prefix strictly before `idx` matches between `beforeConv` and `curConv`:
 * exact sequence of user messages and stable toolCallId items (`tool`/`agent`/`question`), plus matching normalized
 * `text`, `Thinking`, and `plan` segments between every pair of anchors (prevents rewinding a replaced branch whose
 * user prompts match while assistant replies or tool calls diverged, К1).
 */
function samePrefixBefore(beforeConv: readonly ChatItem[], beforeIdx: number, curConv: readonly ChatItem[], curIdx: number): boolean {
  const isAbsorbed = (conv: readonly ChatItem[], i: number): boolean => {
    const it = conv[i];
    if (it.kind !== 'user') return false;
    for (let j = i - 1; j >= 0; j--) {
      const p = conv[j];
      if (p.kind === 'note') continue;
      if (p.kind === 'question' && p.answers && Object.values(p.answers).some((a) => matchesText(a, it.text, CHAT_MESSAGE_MAX))) return true;
      break;
    }
    return false;
  };
  const extract = (conv: readonly ChatItem[], end: number) => {
    const anchors: ChatItem[] = [];
    const textSegs: string[] = [];
    const thoughtSegs: string[] = [];
    const planSegs: string[] = [];
    let texts: string[] = [];
    let thoughts: string[] = [];
    let plans: string[] = [];
    const flush = () => {
      textSegs.push(normSpace(texts.join(' ')));
      thoughtSegs.push(normSpace(thoughts.join(' ')));
      planSegs.push(normSpace(plans.join(' ')));
      texts = [];
      thoughts = [];
      plans = [];
    };
    for (let i = 0; i < end; i++) {
      const it = conv[i];
      if (it.kind === 'note') continue;
      if (it.kind === 'user') {
        if (it.queued || isAbsorbed(conv, i)) continue;
        flush();
        anchors.push(it);
      } else if (isToolIdItem(it)) {
        flush();
        anchors.push(it);
      } else if (it.kind === 'text') {
        if (!it.live && it.text.trim()) texts.push(it.text);
      } else if (it.kind === 'tool' && it.name === THOUGHT_TOOL) {
        const t = (it.detail || it.title).trim();
        if (t) thoughts.push(t);
      } else if (it.kind === 'plan') {
        if (it.plan.trim()) plans.push(it.plan);
      } else if (it.kind === 'tool' && it.id.startsWith('plan:')) {
        const p = (it.detail || it.title).trim();
        if (p) plans.push(p);
      }
    }
    flush();
    return { anchors, textSegs, thoughtSegs, planSegs };
  };
  const a = extract(beforeConv, beforeIdx);
  const b = extract(curConv, curIdx);
  if (a.anchors.length !== b.anchors.length) return false;
  if (!a.anchors.every((x, k) => itemsSameKindAndContent(x, b.anchors[k]))) return false;
  const segEq = (s1: string, s2: string, maxLen: number) => (!s1 && !s2) || (!!s1 && !!s2 && matchesText(s2, s1, maxLen));
  if (a.textSegs.some((s, k) => !segEq(s, b.textSegs[k], CHAT_MESSAGE_MAX))) return false;
  if (a.thoughtSegs.some((s, k) => !segEq(s, b.thoughtSegs[k], CHAT_TEXT_MAX))) return false;
  if (a.planSegs.some((s, k) => !segEq(s, b.planSegs[k], CHAT_TEXT_MAX))) return false;
  return true;
}

/**
 * Resolves `itemId` after `ensureChat()` terminal return. Even when `itemId` is still present in `currentItems`,
 * verifies that the entire visible prefix (user messages, assistant replies, and tool calls) up to it has not diverged
 * from `beforeItems` (prevents rewinding a replaced terminal branch, К1). If a synthetic id was re-keyed by
 * `session/load`, only accepts the pre-handoff snapshot when `currentItems` contains a unique, content-identical item
 * at the exact same trajectory step with the exact same preceding visible history.
 */
function resolveTarget(steps: readonly AgyStep[], beforeItems: readonly ChatItem[], currentItems: readonly ChatItem[], itemId: string): AgyCutTarget | null {
  const beforeConv = currentConversationItems(beforeItems);
  const curConv = currentConversationItems(currentItems);
  const beforeIdx = beforeConv.findIndex((i) => i.id === itemId);
  const curIdx = curConv.findIndex((i) => i.id === itemId);
  if (curIdx >= 0) {
    if (beforeIdx >= 0) {
      if (!itemsSameKindAndContent(beforeConv[beforeIdx], curConv[curIdx])) return null;
      if (!samePrefixBefore(beforeConv, beforeIdx, curConv, curIdx)) return null;
    }
    return cutTarget(steps, currentItems, itemId);
  }
  if (beforeIdx < 0) return null;
  const beforeTarget = beforeConv[beforeIdx];
  // Stable ACP toolCallId items (`tool`, `agent`, `question`) keep their ids across reload: if absent, they disappeared.
  if (isToolIdItem(beforeTarget)) return null;
  const beforeCut = cutTarget(steps, beforeItems, itemId);
  if (!beforeCut) return null;
  const matched: AgyCutTarget[] = [];
  for (let i = 0; i < curConv.length; i++) {
    const cur = curConv[i];
    if (!itemsSameKindAndContent(beforeTarget, cur)) continue;
    const curCut = cutTarget(steps, currentItems, cur.id);
    if (!curCut || curCut.step !== beforeCut.step) continue;
    if (!samePrefixBefore(beforeConv, beforeIdx, curConv, i)) continue;
    matched.push(curCut);
  }
  return matched.length === 1 ? matched[0] : null;
}

const BUSY = `${WHO} работает → останови его или дождись конца, потом откатывай`;
const OPEN_ASK = `${WHO} ждёт ответ на вопрос → ответь на вопрос или останови ход, потом откатывай`;

function hasOpenAsk(s: AgyRewindSession): boolean {
  if (s.hasOpenAsk?.() || s.heldQuestion?.()) return true;
  return currentConversationItems(s.items()).some((i) => (i.kind === 'question' || i.kind === 'plan') && !!i.ask);
}

/** The rewind (`AgentDriver.rewind`): see the top of the file. `find` — how the language server is found (tests). */
export async function rewindAgy(
  s: AgyRewindSession,
  itemId: string,
  files: boolean,
  find: (pid: number, conversation: string) => Promise<AgyLs> = async (pid, conversation) => s.sharedServer?.() ?? agyLs(pid, s.id, conversation),
): Promise<DrivenRewind> {
  const run = async (): Promise<DrivenRewind> => {
    if (s.busy()) throw new ChatRefusal(409, BUSY);
    if (hasOpenAsk(s)) throw new ChatRefusal(409, OPEN_ASK);
    // Snapshot items before terminal handoff (`ensureChat` replays history via `session/load`, which can re-key synthetic `t:`/`th:`/`terminal:` ids).
    const beforeItems = [...s.items()];
    if (s.ensureChat) await s.ensureChat();
    if (s.busy()) throw new ChatRefusal(409, BUSY);
    if (hasOpenAsk(s)) throw new ChatRefusal(409, OPEN_ASK);

    const readSteps = async (): Promise<{ conversation: string; ls: AgyLs; steps: AgyStep[] }> => {
      const conversation = s.conversation;
      const pid = s.agyPid();
      if (!conversation || pid === null) throw new ChatRefusal(409, `${WHO} ещё не готов`);
      try {
        const ls = await find(pid, conversation);
        const steps = await ls.steps(conversation);
        return { conversation, ls, steps };
      } catch (e) {
        throw new ChatRefusal(409, `откат не прошёл: ${(e as Error).message}; разговор не тронут`);
      }
    };

    let loaded: { conversation: string; ls: AgyLs; steps: AgyStep[] };
    try {
      loaded = await readSteps();
      // A terminal-open event that crossed on the wire before `ensureChat` started: finish returning to chat and re-read on the new agy pid.
      if (s.inTerminal?.() && s.ensureChat) {
        await s.ensureChat();
        if (s.busy()) throw new ChatRefusal(409, BUSY);
        if (hasOpenAsk(s)) throw new ChatRefusal(409, OPEN_ASK);
        loaded = await readSteps();
      }
    } catch (e) {
      if (s.inTerminal?.() && s.ensureChat) {
        await s.ensureChat();
        if (s.busy()) throw new ChatRefusal(409, BUSY);
        if (hasOpenAsk(s)) throw new ChatRefusal(409, OPEN_ASK);
        loaded = await readSteps();
      } else throw e;
    }
    const { conversation, ls, steps } = loaded;
    const assertUnchanged = async () => {
      if (!s.sharedServer?.()) return;
      const now = await ls.snapshot(conversation);
      const current = now.trajectory.steps ?? [];
      const foreground = current.filter(step => !daemonCommand(step));
      if (isTrajectoryBusy({ ...now, trajectory: { ...now.trajectory, steps: foreground } }) !== false ||
          !matchesStepPrefix(steps, current, steps.length))
        throw new ChatRefusal(409, 'разговор изменился в терминале → проверь последнее сообщение и повтори откат');
    };
    const currentItems = s.items();
    const target = resolveTarget(steps, beforeItems, currentItems, itemId);
    if (!target) throw new ChatRefusal(409, `это сообщение не нашлось в разговоре ${WHO} → обнови чат и выбери его снова`);

    let restored: Restored | null = null;
    let back = false;
    let kept: string[] = [];
    if (files) {
      const { changes, unread } = changesFrom(steps, target.filesFrom);
      let plan: Awaited<ReturnType<typeof planRestore>>;
      try {
        plan = await planRestore(changes, readFile);
      } catch (e) {
        throw new ChatRefusal(409, `файлы не вернулись: правки ${WHO} не прочитаны (${(e as Error).message}) → откати без файлов; разговор не тронут`);
      }
      // Invariant (К5): never write or delete any file that had an unreadable edit in the dropped range.
      if (unread.length) {
        const unreadKeys = new Set(unread.map(normPathKey));
        for (const file of [...plan.writes.keys()]) {
          if (unreadKeys.has(normPathKey(file))) plan.writes.delete(file);
        }
      }
      // a turn began or a question opened meanwhile: nothing is touched
      if (s.busy()) throw new ChatRefusal(409, BUSY);
      if (hasOpenAsk(s)) throw new ChatRefusal(409, OPEN_ASK);
      try {
        await assertUnchanged();
        restored = await writeRestore(plan.writes, plan.expected);
      } catch (e) {
        throw new ChatRefusal(409, `файлы не вернулись: ${(e as Error).message} → откати без файлов; разговор не тронут`);
      }
      back = plan.writes.size > restored.skipped.length;
      const all = [...new Set([...plan.kept, ...restored.skipped, ...unread])];
      kept = all.map((f) => relPath(f, s.cwd));
    }

    const expected = target.keepLast + 1;
    const keptCheckpoints = steps.slice(0, expected).filter((st) => st.type === 'CORTEX_STEP_TYPE_CHECKPOINT').length;
    const crossedCompact = steps.slice(expected).some((st) => st.type === 'CORTEX_STEP_TYPE_CHECKPOINT');
    const cut: { state: 'not_cut' | 'confirmed' | 'unverified' } = { state: 'not_cut' };
    try {
      await s.reloadAround(async () => {
        await assertUnchanged();
        let revertErr: unknown = null;
        try {
          await ls.revert(conversation, target.keepLast);
        } catch (err) {
          revertErr = err;
        }
        // Always verify the actual trajectory with retries — even when `ls.revert` threw (lost response after cut, К4).
        let left: AgyStep[] | null = null;
        let verifyErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            left = await ls.steps(conversation);
            verifyErr = null;
            break;
          } catch (err) {
            verifyErr = err;
            if (attempt < 2) await new Promise((r) => setTimeout(r, 150));
          }
        }
        if (!left) {
          cut.state = 'unverified';
          const why = verifyErr ? (verifyErr as Error).message : 'ошибка связи';
          const rev = revertErr ? `${(revertErr as Error).message}; ` : '';
          throw new Error(`${rev}не удалось проверить срез разговора: ${why}`);
        }
        // Confirm exact length AND step-by-step identity of the kept prefix (В9).
        if (matchesStepPrefix(steps, left, expected) && (!revertErr || expected < steps.length)) {
          cut.state = 'confirmed';
          if (revertErr) s.log(`откат: ответ RevertToCascadeStep потерялся (${(revertErr as Error).message}), но срез подтверждён по траектории`);
          if (crossedCompact) s.log('откат: убран рубеж сжатия после точки отката');
          return;
        }
        if (matchesStepPrefix(steps, left, steps.length)) {
          cut.state = 'not_cut';
          if (revertErr) throw revertErr;
          throw new Error(`${WHO} не урезал разговор`);
        }
        // Trajectory differs from both original and expected cut: never claim «разговор не тронут» (В9/К4).
        cut.state = 'unverified';
        const leftCheckpoints = left.filter((st) => st.type === 'CORTEX_STEP_TYPE_CHECKPOINT').length;
        if (crossedCompact && leftCheckpoints > keptCheckpoints) {
          throw new Error(`${WHO} не убрал рубеж сжатия при откате`);
        }
        if (left.length !== expected) {
          throw new Error(`после отката у ${WHO} ${left.length} шагов вместо ${expected}`);
        }
        throw new Error(`сохранённая часть разговора ${WHO} не совпала с ожидаемой`);
      });
    } catch (e) {
      if (cut.state !== 'confirmed') {
        let conflicts: string[] = [];
        let undoErrs: Array<{ file: string; error: string }> = [];
        if (restored) {
          try {
            const notRestored = await restored.undo();
            const rawErrs = restored.undoErrors ?? [];
            const errSet = new Set(rawErrs.map((er) => er.file));
            conflicts = notRestored.filter((f) => !errSet.has(f)).map((f) => relPath(f, s.cwd));
            undoErrs = rawErrs.map((er) => ({ file: relPath(er.file, s.cwd), error: er.error }));
            if (conflicts.length) s.log(`откат: при отмене отката не перезаписаны изменённые файлы: ${conflicts.join(', ')}`);
            if (undoErrs.length) {
              s.log(`откат: при отмене отката не удалось вернуть файлы: ${undoErrs.map((er) => `${er.file} (${er.error})`).join(', ')}`);
            }
          } catch (u) {
            undoErrs = [{ file: '', error: (u as Error).message }];
            s.log(`файлы после неудачного отката не возвращены как были: ${(u as Error).message}`);
          }
        }
        const parts: string[] = [];
        if (conflicts.length) {
          parts.push(
            conflicts.length === 1
              ? `файл ${conflicts[0]} изменили вручную — оставлен как есть`
              : `файлы ${conflicts.join(', ')} изменили вручную — оставлены как есть`,
          );
        }
        if (undoErrs.length) {
          const named = undoErrs.filter((er) => er.file);
          if (named.length) {
            parts.push(
              named.length === 1
                ? `файл ${named[0].file} не удалось вернуть обратно (${named[0].error})`
                : `часть файлов не удалось вернуть обратно: ${named.map((er) => `${er.file} (${er.error})`).join(', ')}`,
            );
          } else {
            parts.push(`часть файлов не удалось вернуть обратно (${undoErrs[0].error})`);
          }
        }
        const filesNote = !files
          ? ''
          : parts.length
            ? `; ${parts.join('; ')}`
            : cut.state === 'unverified'
              ? '; файлы возвращены как были'
              : ', файлы как были';
        if (cut.state === 'unverified') {
          throw new ChatRefusal(409, `откат не подтверждён: ${(e as Error).message}${filesNote} → обнови чат и проверь разговор`);
        }
        if (e instanceof ChatRefusal) {
          throw parts.length ? new ChatRefusal(e.status, `${e.message}${filesNote}`) : e;
        }
        throw new ChatRefusal(409, `откат не прошёл: ${(e as Error).message}; разговор не тронут${filesNote}`);
      }
      // The conversation is confirmed cut (files stay reverted with it), but `session/load` failed: drop stale rows and refuse honestly.
      const reloadMsg = `разговор урезан${back ? ' и файлы возвращены' : ''}, но ${WHO} не загрузил его снова: ${(e as Error).message} → перезапусти сессию`;
      s.log(`откат: ${reloadMsg}`);
      await s.invalidateAfterRewind?.(reloadMsg);
      if (kept.length) await s.note(keptNote(kept, WHO));
      throw new ChatRefusal(409, reloadMsg);
    }
    if (kept.length) await s.note(keptNote(kept, WHO));
    return { files: back, kept };
  };
  return s.runRewind ? s.runRewind(run) : run();
}
