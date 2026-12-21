/**
 * The files of a rewind of a session on Codex (T-233): what Codex's own edits (`fileChange` items) changed in the turns
 * the rewind drops goes back, as «Restore code» of Claude Code brings back the files of its own edits. Codex's
 * `thread/revert` cuts the conversation only («It does not revert local file changes», codex-cli 0.170 v2
 * ThreadRevertParams) and keeps no snapshots, so the way back is its edits themselves, read from the thread's history:
 * each one undone in reverse order — an update by its unified diff applied backwards, an added file removed, a deleted
 * one written again with its content, a move moved back.
 *
 * The way back is the common one of the driven agents (agent/undo.ts, T-254: Antigravity's too); here — which edits a
 * turn of Codex made. Nothing of anyone else's is overwritten: a file goes back only when it is what Codex left — every
 * hunk of its diff where the diff puts it, and, when the server saw the edit happen, the whole file as it was right after it
 * (`seen`, a hash). A file changed since (by the person, by a command, by a subagent) stays as it is and is named in
 * `kept`; so do files the edits of which do not read as such (another encoding than UTF-8, a diff cut short).
 * Files changed by commands are no edits: they cannot be told back from a diff — they stay, as with Claude Code.
 */
import path from 'node:path';
import type { FileChange } from '../agent/undo.js';
import type { CodexHistory } from './chat.js';
import { isObj, str } from './items.js';

export { fileHash, parseHunks, planRestore, readFile, reverseDiff, writeRestore } from '../agent/undo.js';
export type { FileChange, FileState, ReadFile, RestorePlan, Restored, SeenFile } from '../agent/undo.js';

/** The changes a `fileChange` item made, in its order; nothing unless it was applied (`completed`). */
export function itemChanges(item: unknown, cwd: string): FileChange[] {
  if (!isObj(item) || item.type !== 'fileChange' || item.status !== 'completed') return [];
  const id = str(item.id);
  const out: FileChange[] = [];
  for (const c of Array.isArray(item.changes) ? item.changes : []) {
    if (!isObj(c) || !str(c.path)) continue;
    const kind = isObj(c.kind) ? str(c.kind.type) : str(c.kind);
    if (kind !== 'add' && kind !== 'delete' && kind !== 'update') continue;
    const move = kind === 'update' && isObj(c.kind) && str(c.kind.move_path) ? path.resolve(cwd, str(c.kind.move_path)) : null;
    out.push({ item: id, path: path.resolve(cwd, str(c.path)), kind, diff: str(c.diff), move });
  }
  return out;
}

/**
 * The edits of Codex in turn `turnId` and every turn after it (what `thread/revert {beforeTurnId}` drops), oldest first.
 * Codex's subagents edit in threads of their own: those are not here.
 */
export function changesFrom(history: CodexHistory, turnId: string, cwd: string): FileChange[] {
  const at = history.turns.findIndex((t) => t.id === turnId);
  if (at < 0) return [];
  const order = new Map(history.turns.slice(at).map((t, n) => [t.id, n]));
  const rows: Array<{ turn: number; start: number; n: number; changes: FileChange[] }> = [];
  history.items.forEach((e, n) => {
    const turn = order.get(e.turnId);
    if (turn === undefined) return;
    const changes = itemChanges(e.item, cwd);
    if (!changes.length) return;
    const start = isObj(e.item) && typeof e.item.startedAtMs === 'number' ? e.item.startedAtMs : 0;
    rows.push({ turn, start, n, changes });
  });
  rows.sort((a, b) => a.turn - b.turn || a.start - b.start || a.n - b.n);
  return rows.flatMap((r) => r.changes);
}

/**
 * The edits of Codex strictly after a mid-turn cut point (T-326): inside `turnId`, every completed `fileChange` whose
 * id is NOT in `keptItemIds`, plus every completed `fileChange` in turns after `turnId`, oldest first.
 * When `turnId` is null (cut to empty conversation), returns all completed `fileChange` edits in `history`.
 */
export function changesAfterCut(history: CodexHistory, turnId: string | null, keptItemIds: ReadonlySet<string>, cwd: string): FileChange[] {
  if (turnId === null) {
    const first = history.turns[0]?.id;
    return first ? changesFrom(history, first, cwd) : [];
  }
  const at = history.turns.findIndex((t) => t.id === turnId);
  if (at < 0) return [];
  const order = new Map(history.turns.slice(at).map((t, n) => [t.id, n]));
  const rows: Array<{ turn: number; start: number; n: number; changes: FileChange[] }> = [];
  history.items.forEach((e, n) => {
    const turn = order.get(e.turnId);
    if (turn === undefined) return;
    const id = isObj(e.item) ? str(e.item.id) : '';
    if (turn === 0 && id && keptItemIds.has(id)) return;
    const changes = itemChanges(e.item, cwd);
    if (!changes.length) return;
    const start = isObj(e.item) && typeof e.item.startedAtMs === 'number' ? e.item.startedAtMs : 0;
    rows.push({ turn, start, n, changes });
  });
  rows.sort((a, b) => a.turn - b.turn || a.start - b.start || a.n - b.n);
  return rows.flatMap((r) => r.changes);
}

/**
 * The edits of Codex dropped when rewinding to `itemId` inside `turnId`:
 * - `includeItem: false` (agent item, including `fileChange` or multi-file `<id>:<n>`): keeps `rawId` itself and every
 *   edit before it in `turnId`, returns edits strictly after `rawId` in `turnId` plus all later turns;
 * - `includeItem: true` (steer `userMessage`): returns edits after `rawId` in `turnId` plus all later turns.
 */
export function changesAfterItem(history: CodexHistory, turnId: string, itemId: string, includeItem: boolean, cwd: string): FileChange[] {
  const at = history.turns.findIndex((t) => t.id === turnId);
  if (at < 0) return [];
  const rawIds = new Set(history.items.filter((e) => e.turnId === turnId && isObj(e.item)).map((e) => str((e.item as Record<string, unknown>).id)));
  const stripped = /^(.+):(?:\d+|text)$/.exec(itemId)?.[1];
  const rawId = rawIds.has(itemId) ? itemId : stripped && rawIds.has(stripped) ? stripped : itemId;

  const kept = new Set<string>();
  const turnItems = history.items
    .map((e, n) => ({ e, n }))
    .filter(({ e }) => e.turnId === turnId)
    .sort((a, b) => {
      const sa = isObj(a.e.item) && typeof a.e.item.startedAtMs === 'number' ? a.e.item.startedAtMs : 0;
      const sb = isObj(b.e.item) && typeof b.e.item.startedAtMs === 'number' ? b.e.item.startedAtMs : 0;
      return sa - sb || a.n - b.n;
    });
  for (const { e } of turnItems) {
    const id = isObj(e.item) ? str(e.item.id) : '';
    if (!id) continue;
    if (id === rawId) {
      if (!includeItem) kept.add(id);
      break;
    }
    kept.add(id);
  }
  return changesAfterCut(history, turnId, kept, cwd);
}
