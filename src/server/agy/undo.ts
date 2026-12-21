/**
 * The edits of Antigravity a rewind undoes (T-254): its file edits in the steps the rewind drops, read from the steps of
 * its conversation (`GetCascadeTrajectory` of its language server, ls.ts) — the same after a restart of the server or of
 * agy, nothing kept in memory. The way back is the common one (agent/undo.ts): newest first, a file goes back only when
 * it is what agy left.
 *
 * A file edit is a step `CORTEX_STEP_TYPE_CODE_ACTION` done: `codeAction.actionResult.edit` — the file (`absoluteUri`)
 * and the diff of the whole file, line by line (`diff.unifiedDiff.lines`: `UNIFIED_DIFF_LINE_TYPE_UNCHANGED | INSERT |
 * DELETE`, a line's `text` without its `\n`, a CRLF file's `\r` kept, no `text` — an empty line; the last empty
 * UNCHANGED line — the end of line after the last one); `diff.endLine` — the longer side's count of lines. So the texts
 * before and after are the lines joined by `\n`, byte for byte (live 22.11, agy 1.5.14: CRLF, a file with no line end
 * at its end, 3000 lines, a new file; ACP's `oldText` / `newText` of the same edit the same). A new file —
 * `actionResult.edit.createFile` / `actionSpec.createFile` without `overwrite`; one written over (`write_file` with
 * `Overwrite`) — its diff says one line end more at the end than the file got (`looseEnd`).
 *
 * What does not read as such — a diff of a part of the file (`endLine` not the longer side, a `startLine`), another kind
 * of edit (a delete, a move: agy 1.5.14 does those by commands) — is no change: its file is named among the kept ones.
 * Edits of commands and of subagents (their own conversations) are not here, as with Codex.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileChange } from '../agent/undo.js';
import type { AgyStep } from './ls.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const INSERT = 'UNIFIED_DIFF_LINE_TYPE_INSERT';
const DELETE = 'UNIFIED_DIFF_LINE_TYPE_DELETE';
const UNCHANGED = 'UNIFIED_DIFF_LINE_TYPE_UNCHANGED';

/** The edits of steps `from`… (oldest first) and the files of edits that do not read (by their paths). */
export interface AgyChanges {
  changes: FileChange[];
  unread: string[];
}

/** `file:///C:/…` → `C:\…`; null — not a file's URI. */
function filePath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

/** Parsed whole-file diff: before/after texts plus whether any pre-existing (`DELETE` / `UNCHANGED`) lines were present. */
function parseDiff(diff: unknown): { before: string; after: string; hasOldLines: boolean } | null {
  if (!isObj(diff)) return null;
  const u = isObj(diff.unifiedDiff) ? diff.unifiedDiff : null;
  const lines = Array.isArray(u?.lines) ? u.lines.filter(isObj) : null;
  if (!lines) return null;
  const old: string[] = [];
  const now: string[] = [];
  for (const l of lines) {
    const text = typeof l.text === 'string' ? l.text : '';
    if (l.type === UNCHANGED) {
      old.push(text);
      now.push(text);
    } else if (l.type === DELETE) old.push(text);
    else if (l.type === INSERT) now.push(text);
    else return null;
  }
  // a part of the file: it starts further on, or the longer side is not all of it
  if (typeof diff.startLine === 'number' && diff.startLine > 1) return null;
  if (typeof diff.endLine === 'number' && diff.endLine !== Math.max(old.length, now.length)) return null;
  return { before: old.join('\n'), after: now.join('\n'), hasOldLines: old.length > 0 };
}

/** The texts of a whole-file diff: before (null — the lines tell none) and after; null — not a whole-file diff. */
export function diffTexts(diff: unknown): { before: string; after: string } | null {
  const r = parseDiff(diff);
  return r ? { before: r.before, after: r.after } : null;
}

/** One step's edit; `unread` — its file, when it is an edit that does not read; null — not an edit (or not done). */
export function stepChange(step: AgyStep, at: number): { change: FileChange } | { unread: string } | null {
  if (step.type !== 'CORTEX_STEP_TYPE_CODE_ACTION' || step.status !== 'CORTEX_STEP_STATUS_DONE') return null;
  const ca = isObj(step.codeAction) ? step.codeAction : {};
  const result = isObj(ca.actionResult) ? ca.actionResult : {};
  const edit = isObj(result.edit) ? result.edit : null;
  const spec = isObj(ca.actionSpec) ? ca.actionSpec : {};
  const file = filePath(edit?.absoluteUri) ?? filePath(isObj(spec.command) && isObj(spec.command.file) ? spec.command.file.absoluteUri : undefined);
  if (!edit || !file) return null;
  const create = isObj(spec.createFile) ? spec.createFile : null;
  const known = isObj(spec.command) || !!create;
  const parsed = known ? parseDiff(edit.diff) : null;
  if (!parsed) return { unread: file };
  const item = step.metadata?.toolCall?.id || `step:${at}`;
  const claimedNew = edit.createFile === true || (!!create && create.overwrite !== true);
  // Contradiction: step claims it created a brand-new file yet the diff has pre-existing lines — never risk deleting it.
  if (claimedNew && parsed.hasOldLines) return { unread: file };
  const isNew = claimedNew && !parsed.hasOldLines;
  return {
    change: {
      item,
      path: file,
      kind: isNew ? 'add' : 'update',
      diff: '',
      move: null,
      whole: { before: isNew ? null : parsed.before, after: parsed.after, ...(!isNew && create?.overwrite === true ? { looseEnd: true } : {}) },
    },
  };
}

/** Canonical comparison key for file paths (case-insensitive on Windows). */
export function normPathKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * The edits of agy in steps `from` and after (what a rewind to before step `from` drops), oldest first.
 * Any file with at least one unreadable edit in the dropped range is excluded from `changes` altogether so an earlier
 * readable step on the same path can never delete or overwrite it (К5).
 */
export function changesFrom(steps: readonly AgyStep[], from: number): AgyChanges {
  const rawChanges: FileChange[] = [];
  const unread: string[] = [];
  const unreadKeys = new Set<string>();
  for (let n = Math.max(0, from); n < steps.length; n++) {
    const r = stepChange(steps[n], n);
    if (!r) continue;
    if ('change' in r) rawChanges.push(r.change);
    else {
      const key = normPathKey(r.unread);
      if (!unreadKeys.has(key)) {
        unreadKeys.add(key);
        unread.push(r.unread);
      }
    }
  }
  const changes = unreadKeys.size
    ? rawChanges.filter((c) => !unreadKeys.has(normPathKey(c.path)) && (!c.move || !unreadKeys.has(normPathKey(c.move))))
    : rawChanges;
  return { changes, unread };
}
