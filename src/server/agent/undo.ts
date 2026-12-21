/**
 * The files of a rewind of a driven agent's session (T-233 Codex, T-254 Antigravity): what the agent's own edits changed
 * in the turns the rewind drops goes back, as «Restore code» of Claude Code brings back the files of its own edits.
 * Neither agent's rewind of the conversation touches files (Codex's `thread/revert`: «It does not revert local file
 * changes»; agy's `RevertToCascadeStep` with `conversationOnly`), so the way back is the edits themselves, read from the
 * conversation's history: each one undone in reverse order — an update by its unified diff applied backwards (Codex) or
 * its whole text before (agy), an added file removed, a deleted one written again with its content, a move moved back.
 * Which edits a turn made is the agent's own (codex/undo.ts, agy/undo.ts); this is what both share.
 *
 * Nothing of anyone else's is overwritten: a file goes back only when it is what the agent left — every hunk of its
 * diff where the diff puts it, and, when the server saw the edit happen, the whole file as it was right after it
 * (`seen`, a hash); an edit that tells the whole file it left (`whole`, agy) — the whole file that. A file changed since
 * (by the person, by a command, by a subagent) stays as it is and is named in `kept`; so do files the edits of which do
 * not read as such (another encoding than UTF-8, a diff cut short). Files changed by commands are no edits: they cannot
 * be told back from a diff — they stay, as with Claude Code.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** One file of an edit of the agent, its paths absolute. */
export interface FileChange {
  /** the edit (Codex: its `fileChange` item; agy: its tool call) */
  item: string;
  path: string;
  kind: 'add' | 'delete' | 'update';
  /**
   * add / delete: the file's content; update: a unified diff without file headers, 3 lines of context, a CRLF file's
   * lines with their `\r` (live 18.11, codex-cli 0.170: `fresh\n`, `to delete\n`, `@@ -1,3 +1,3 @@\n one\r\n-two\r\n…`);
   * '' when `whole` tells the texts
   */
  diff: string;
  /** update: the file's new place, the move of `apply_patch` */
  move: string | null;
  /**
   * The whole file before and right after the edit (agy, T-254: its diffs carry both texts, byte for byte); null — no
   * file. When set, the edit goes back only if the file is `after` exactly, and becomes `before`; `diff` is not read.
   */
  whole?: {
    before: string | null;
    after: string | null;
    /**
     * `after` may end with one line end more than the file (agy's `write_file` over an existing file: its diff says
     * `brand new\n`, the file is `brand new`, live 22.11, agy 1.5.14): the file without it is still what the edit left
     */
    looseEnd?: boolean;
  };
}

/** A file's state: its text, or null — no such file. */
export type FileState = string | null;

/** The hash of a file's bytes as `seen` keeps it: what the agent left right after its edit; null — no file. */
export function fileHash(bytes: Buffer | null): string | null {
  return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
}

// ---------- a unified diff applied backwards -----------------------------------------------------------------------

interface DiffLine {
  op: ' ' | '-' | '+';
  /** without its end of line; a `\r` of a CRLF file the diff kept stays */
  text: string;
  /** false — the file's last line, no end of line after it (`\ No newline at end of file`) */
  eol: boolean;
}

interface Hunk {
  newStart: number;
  newCount: number;
  oldCount: number;
  lines: DiffLine[];
}

/** The hunks of a unified diff (headers `diff --git`, `---`, `+++` before them are skipped); null — not one. */
export function parseHunks(diff: string): Hunk[] | null {
  const hunks: Hunk[] = [];
  const rows = diff.split('\n');
  if (rows.at(-1) === '') rows.pop();
  let h: Hunk | null = null;
  for (const row of rows) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (head) {
      h = { oldCount: head[2] === undefined ? 1 : Number(head[2]), newStart: Number(head[3]), newCount: head[4] === undefined ? 1 : Number(head[4]), lines: [] };
      hunks.push(h);
      continue;
    }
    if (!h) {
      if (/^(?:diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |similarity |rename )/.test(row)) continue;
      return null;
    }
    if (row.startsWith('\\')) {
      const last = h.lines.at(-1);
      if (!last) return null;
      last.eol = false;
      continue;
    }
    const op = row[0];
    if (op === '-' || op === '+' || op === ' ') h.lines.push({ op, text: row.slice(1), eol: true });
    // an empty line both keep, its space lost
    else if (row === '') h.lines.push({ op: ' ', text: '', eol: true });
    else return null;
  }
  for (const x of hunks) {
    if (x.lines.filter((l) => l.op !== '+').length !== x.oldCount) return null;
    if (x.lines.filter((l) => l.op !== '-').length !== x.newCount) return null;
  }
  return hunks;
}

/** A text as its lines, each with its end of line (`a\r\n`, `b\n`, the last one maybe with none). */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** A line of the file is the diff's line: the same words and the same end (a CRLF file's `\r` the diff may drop). */
function sameLine(fileLine: string, d: DiffLine): boolean {
  const eol = fileLine.endsWith('\n');
  if (eol !== d.eol) return false;
  const body = eol ? fileLine.slice(0, -1) : fileLine;
  return body === d.text || (eol && body === `${d.text}\r`);
}

/**
 * `after` — the file as the agent's edit left it — with the edit's diff applied backwards: the file before the edit;
 * null — the file is not what the edit left (a hunk is not where the diff puts it, or not the same) or the diff does not
 * read. Lines of a CRLF file come back with CRLF when the diff dropped the `\r`.
 */
export function reverseDiff(after: string, diff: string): string | null {
  const hunks = parseHunks(diff);
  if (!hunks) return null;
  const cur = splitLines(after);
  // the file's ends of lines: its first one tells
  const nl = after.indexOf('\n');
  const crlf = nl > 0 && after[nl - 1] === '\r';
  const out: string[] = [];
  let pos = 0;
  for (const h of hunks) {
    const theirs = h.lines.filter((l) => l.op !== '-');
    // the new side starts at line newStart (1-based); an empty new side — after line newStart
    const at = h.newCount === 0 ? h.newStart : h.newStart - 1;
    if (at < pos || at + theirs.length > cur.length) return null;
    for (let k = 0; k < theirs.length; k++) if (!sameLine(cur[at + k], theirs[k])) return null;
    out.push(...cur.slice(pos, at));
    let k = at;
    for (const l of h.lines) {
      // a line both sides keep — the file's own bytes; an added one goes; a removed one comes back
      if (l.op === ' ') out.push(cur[k++]);
      else if (l.op === '+') k++;
      else if (!l.eol) out.push(l.text);
      else out.push(l.text.endsWith('\r') || !crlf ? `${l.text}\n` : `${l.text}\r\n`);
    }
    pos = at + theirs.length;
  }
  out.push(...cur.slice(pos));
  return out.join('');
}

/** The content an added or deleted file's change carries: its text, or the side of a diff if the agent gave one. */
function contentOf(c: FileChange): string | null {
  if (!/^(?:@@ |--- |diff --git )/m.test(c.diff)) return c.diff;
  const hunks = parseHunks(c.diff);
  if (!hunks) return null;
  const side = c.kind === 'add' ? '-' : '+';
  return hunks
    .flatMap((h) => h.lines)
    .filter((l) => l.op !== side)
    .map((l) => (l.eol ? `${l.text}\n` : l.text))
    .join('');
}

/** The same text, CRLF or LF. */
function sameText(a: string, b: string): boolean {
  return a === b || a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');
}

/** The file is what a `whole` edit left: `after` exactly, or — `looseEnd` — `after` with one line end less. */
function isAfter(now: FileState, w: NonNullable<FileChange['whole']>): boolean {
  if (now === w.after) return true;
  if (!w.looseEnd || now === null || w.after === null) return false;
  return w.after === `${now}\n` || w.after === `${now}\r\n`;
}

// ---------- the plan of a rewind -----------------------------------------------------------------------------------

/** What the files on disk are now (null — no file; `undefined` — not a UTF-8 text: never touched). */
export type ReadFile = (file: string) => Promise<{ text: string; hash: string } | null | undefined>;

/** The hash `seen` kept of a file right after edit `item` (null — no file then); undefined — the server did not see it. */
export type SeenFile = (item: string, file: string) => string | null | undefined;

export interface RestorePlan {
  /** the files to write (null — to remove), by their paths */
  writes: Map<string, FileState>;
  /** the files left as they are: changed since the agent's edit, or the edit does not read */
  kept: string[];
  /** SHA-256 hash (or null if absent) of each planned target file when `planRestore` read it (T-326). */
  expected: Map<string, string | null>;
}

/** Expected pre-write hashes keyed by the `writes` map returned from `planRestore` (so callers passing only `plan.writes` get race protection too). */
const PLAN_EXPECTED = new WeakMap<ReadonlyMap<string, FileState>, ReadonlyMap<string, string | null>>();
/** Move-linked file groups for a `writes` map: if any file in a group changed concurrently, the whole group is skipped. */
const PLAN_FAMILIES = new WeakMap<ReadonlyMap<string, FileState>, readonly (readonly string[])[]>();

const fileKey = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

/** The paths an edit leaves something at (its file, or its new place) and the paths it takes something from. */
function results(c: FileChange): Array<[string, boolean]> {
  if (c.kind === 'delete') return [[c.path, false]];
  if (c.move) return [[c.path, false], [c.move, true]];
  return [[c.path, true]];
}

/**
 * What a rewind does to the files: `changes` (oldest first) undone newest first, on what the files are now. The files
 * one move joins go together: one of them not what the agent left — all of them stay.
 */
export async function planRestore(changes: readonly FileChange[], read: ReadFile, seen: SeenFile = () => undefined): Promise<RestorePlan> {
  // the files of one family: joined by moves
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(k, r);
    return r;
  };
  const join = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const c of changes) {
    find(fileKey(c.path));
    if (c.move) join(fileKey(c.path), fileKey(c.move));
  }
  const families = new Map<string, FileChange[]>();
  for (const c of changes) {
    const root = find(fileKey(c.path));
    families.set(root, [...(families.get(root) ?? []), c]);
  }

  const writes = new Map<string, FileState>();
  const expected = new Map<string, string | null>();
  const familyGroups: string[][] = [];
  const kept: string[] = [];
  for (const family of families.values()) {
    const names = new Map<string, string>();
    for (const c of family) for (const [p] of results(c)) names.set(fileKey(p), names.get(fileKey(p)) ?? p);
    const disk = new Map<string, FileState>();
    const diskHash = new Map<string, string | null>();
    let ok = true;
    for (const [k, p] of names) {
      const now = await read(p);
      if (now === undefined) {
        ok = false;
        break;
      }
      disk.set(k, now ? now.text : null);
      diskHash.set(k, now ? now.hash : null);
      // the newest edit that left something at this path: the server saw the file right after it
      const last = [...family].reverse().find((c) => results(c).some(([r]) => fileKey(r) === k));
      const was = last ? seen(last.item, p) : undefined;
      if (was !== undefined && was !== (now ? now.hash : null)) {
        ok = false;
        break;
      }
    }
    const vfs = new Map(disk);
    for (let n = family.length - 1; ok && n >= 0; n--) ok = undo(family[n], vfs);
    if (!ok) {
      kept.push(...names.values());
      continue;
    }
    const group: string[] = [];
    for (const [k, p] of names) {
      if (vfs.get(k) !== disk.get(k)) {
        writes.set(p, vfs.get(k) ?? null);
        expected.set(p, diskHash.get(k) ?? null);
        group.push(p);
      }
    }
    if (group.length) familyGroups.push(group);
  }
  PLAN_EXPECTED.set(writes, expected);
  PLAN_FAMILIES.set(writes, familyGroups);
  return { writes, kept, expected };
}

/** One edit undone on the files `vfs` (by their keys); false — they are not what it left. */
function undo(c: FileChange, vfs: Map<string, FileState>): boolean {
  const k = fileKey(c.path);
  const now = vfs.get(k) ?? null;
  if (c.whole) {
    // the whole file it left, and the whole file before it: no move among such edits (agy moves by commands)
    if (!isAfter(now, c.whole)) return false;
    vfs.set(k, c.whole.before);
    return true;
  }
  if (c.kind === 'add') {
    const content = contentOf(c);
    if (now === null || content === null || !sameText(now, content)) return false;
    vfs.set(k, null);
    return true;
  }
  if (c.kind === 'delete') {
    const content = contentOf(c);
    if (now !== null || content === null) return false;
    vfs.set(k, content);
    return true;
  }
  if (c.move && fileKey(c.move) !== k) {
    const m = fileKey(c.move);
    const moved = vfs.get(m) ?? null;
    if (moved === null || now !== null) return false;
    const before = reverseDiff(moved, c.diff);
    if (before === null) return false;
    vfs.set(k, before);
    vfs.set(m, null);
    return true;
  }
  if (now === null) return false;
  const before = reverseDiff(now, c.diff);
  if (before === null) return false;
  vfs.set(k, before);
  return true;
}

// ---------- the files written --------------------------------------------------------------------------------------

/** A file on disk as `planRestore` reads it: a UTF-8 text (its bytes the same back), no file, or something else. */
export const readFile: ReadFile = async (file) => {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return undefined;
  }
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return undefined;
  return { text, hash: fileHash(bytes)! };
};

export interface RestoredEntry {
  file: string;
  was: Buffer | null;
  wroteHash: string | null;
}

/**
 * The files of a plan written: `undo` puts them back as they were (the rewind of the conversation failed after it),
 * skipping any file the person modified on disk after `writeRestore` ran and isolating per-file I/O errors so other
 * files still restore and failed entries remain retryable (T-326 KR5/KR6).
 */
export interface Restored {
  /** Files whose planned write was skipped because disk bytes changed between `planRestore` and `writeRestore`. */
  skipped: string[];
  /** Snapshot of written entries (for durable crash recovery journals, KR3). */
  entries?: readonly RestoredEntry[];
  /** Per-file I/O errors encountered during the last `undo()` call (empty when clean). */
  undoErrors?: Array<{ file: string; error: string }>;
  undo(): Promise<string[]>;
}

/** Optional low-level I/O seam for deterministic fault/race injection in unit tests (KR5/KR6). */
export interface WriteRestoreOps {
  readBytes?: (file: string) => Promise<Buffer | null>;
  writeTemp?: (tmp: string, bytes: Buffer) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  rm?: (file: string) => Promise<void>;
  beforeFile?: (file: string, step: 'write' | 'delete') => Promise<void> | void;
}

const RENAME_TRIES = 10;
const RENAME_PAUSE_MS = 30;

async function readBytesOrNull(file: string): Promise<Buffer | null> {
  return fs.readFile(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
}

async function ensureNotDirectory(file: string): Promise<void> {
  const st = await fs.stat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (st?.isDirectory()) {
    const err = new Error(`EISDIR: illegal operation on a directory, open '${file}'`) as NodeJS.ErrnoException;
    err.code = 'EISDIR';
    throw err;
  }
}

class ConcurrentEditError extends Error {
  constructor() {
    super('concurrent edit');
  }
}

async function renameWithRetry(
  from: string,
  to: string,
  renameFn: (a: string, b: string) => Promise<void>,
  checkBeforeAttempt?: () => Promise<boolean>,
): Promise<void> {
  for (let i = 0; ; i++) {
    if (checkBeforeAttempt && !(await checkBeforeAttempt())) {
      throw new ConcurrentEditError();
    }
    try {
      await renameFn(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i + 1 >= RENAME_TRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
      await new Promise((r) => setTimeout(r, RENAME_PAUSE_MS));
    }
  }
}

/**
 * Writes the plan's files atomically via sibling temp files (never truncating a target on ENOSPC, KR6) and atomic
 * rename-then-verify deletes (closing the race window inside move-linked groups, KR5).
 * Re-checks each file's current hash against `expected` (from argument or attached to `writes` by `planRestore`) right
 * before committing so concurrent user edits are never overwritten; skipped files are reported in `Restored.skipped`.
 * One that fails — those written before it go back and the error tells which file and why.
 */
export async function writeRestore(
  writes: ReadonlyMap<string, FileState>,
  expected?: ReadonlyMap<string, string | null>,
  ops?: WriteRestoreOps,
): Promise<Restored> {
  const readB = ops?.readBytes ?? readBytesOrNull;
  const writeT = ops?.writeTemp ?? ((tmp: string, bytes: Buffer) => fs.writeFile(tmp, bytes));
  const renameF = ops?.rename ?? ((a: string, b: string) => fs.rename(a, b));
  const rmF = ops?.rm ?? ((f: string) => fs.rm(f, { force: true }));

  const exp = expected ?? PLAN_EXPECTED.get(writes);
  const families = PLAN_FAMILIES.get(writes);
  const committed: RestoredEntry[] = [];
  const pendingUndo: RestoredEntry[] = [];
  const skipped: string[] = [];
  const undoErrors: Array<{ file: string; error: string }> = [];

  const writeAtomic = async (file: string, bytes: Buffer, checkBeforeReplace?: () => Promise<boolean>): Promise<void> => {
    await ensureNotDirectory(file);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.qed-undo-${randomUUID().slice(0, 8)}`;
    try {
      await writeT(tmp, bytes);
      await renameWithRetry(tmp, file, renameF, checkBeforeReplace);
    } catch (e) {
      await rmF(tmp).catch(() => undefined);
      throw e;
    }
  };

  const targetAbsent = (file: string) => async (): Promise<boolean> => (await readB(file)) === null;

  const undoList = async (list: RestoredEntry[]): Promise<string[]> => {
    undoErrors.length = 0;
    const unrestored: string[] = [];
    for (let i = list.length - 1; i >= 0; i--) {
      const d = list[i];
      try {
        const cur = await readB(d.file);
        // Do not overwrite user edits made while the conversation rewind was in flight (T-326 K4, КР5/К3).
        if (fileHash(cur) !== d.wroteHash) {
          list.splice(i, 1);
          unrestored.push(d.file);
          continue;
        }
        const stillMatches = async () => fileHash(await readB(d.file)) === d.wroteHash;
        if (d.was !== null) {
          await writeAtomic(d.file, d.was, stillMatches);
        } else {
          // Atomic rename-to-trash + verify hash so concurrent edits right before removal are never lost.
          const trash = `${d.file}.qed-rm-${randomUUID().slice(0, 8)}`;
          try {
            await renameWithRetry(d.file, trash, renameF, stillMatches);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
              list.splice(i, 1);
              continue;
            }
            throw e;
          }
          let trashedBytes: Buffer | null;
          try {
            trashedBytes = await readB(trash);
          } catch (e) {
            try {
              await renameWithRetry(trash, d.file, renameF, targetAbsent(d.file));
            } catch (rbErr) {
              if (rbErr instanceof ConcurrentEditError) {
                // User created a new file at `d.file` before/during rollback retry: keep BOTH `d.file` and `trash`!
                list.splice(i, 1);
                unrestored.push(d.file);
                continue;
              }
            }
            throw e;
          }
          if (fileHash(trashedBytes) !== d.wroteHash) {
            try {
              await renameWithRetry(trash, d.file, renameF, targetAbsent(d.file));
            } catch (rbErr) {
              if (!(rbErr instanceof ConcurrentEditError)) throw rbErr;
              // Target `d.file` was recreated concurrently: keep BOTH `d.file` and `trash` intact!
            }
            list.splice(i, 1);
            unrestored.push(d.file);
            continue;
          }
          await rmF(trash).catch(() => undefined);
        }
        list.splice(i, 1);
      } catch (e) {
        if (e instanceof ConcurrentEditError) {
          list.splice(i, 1);
          unrestored.push(d.file);
          continue;
        }
        // KR6: isolate per-file I/O error — keep `d` in `list` so retry can finish it, and still restore all other files!
        undoErrors.push({ file: d.file, error: (e as Error).message });
        unrestored.push(d.file);
      }
    }
    return unrestored;
  };

  const back = (): Promise<string[]> => undoList(pendingUndo);

  // Partition `writes` into move-linked groups (or singletons) preserving map order.
  const groups: string[][] = [];
  const assigned = new Set<string>();
  if (families) {
    for (const g of families) {
      const active = g.filter((p) => writes.has(p) && !assigned.has(p));
      if (!active.length) continue;
      for (const p of active) assigned.add(p);
      groups.push(active);
    }
  }
  for (const file of writes.keys()) {
    if (!assigned.has(file)) groups.push([file]);
  }

  for (const group of groups) {
    let curFile = group[0];
    const stagedTemps = new Map<string, { tmp: string; bytes: Buffer }>();
    const groupDone: RestoredEntry[] = [];
    const trashed: Array<{ file: string; trash: string; was?: Buffer | null }> = [];
    const cleanupTemps = async () => {
      for (const { tmp } of stagedTemps.values()) await rmF(tmp).catch(() => undefined);
      stagedTemps.clear();
    };
    const rollbackGroup = async (): Promise<string[]> => {
      const conflicts: string[] = [];
      for (const t of [...trashed].reverse()) {
        try {
          // Never overwrite a file the user created at `t.file` before/during retry — preserve both `t.file` and `t.trash`!
          await renameWithRetry(t.trash, t.file, renameF, targetAbsent(t.file));
        } catch (rbErr) {
          if (rbErr instanceof ConcurrentEditError) conflicts.push(t.file);
        }
      }
      trashed.length = 0;
      await undoList(groupDone);
      await cleanupTemps();
      return conflicts;
    };

    try {
      // Phase 1: check initial hashes and pre-stage every write in the group to a sibling temp file (never truncating target on ENOSPC).
      let preChanged = false;
      for (const file of group) {
        curFile = file;
        const was = await readB(file);
        if (exp && exp.has(file) && fileHash(was) !== exp.get(file)) {
          preChanged = true;
          break;
        }
      }
      if (preChanged) {
        skipped.push(...group);
        continue;
      }
      for (const file of group) {
        curFile = file;
        const content = writes.get(file) ?? null;
        if (content !== null) {
          await ensureNotDirectory(file);
          await fs.mkdir(path.dirname(file), { recursive: true });
          const bytes = Buffer.from(content, 'utf8');
          const tmp = `${file}.qed-undo-${randomUUID().slice(0, 8)}`;
          stagedTemps.set(file, { tmp, bytes });
          await writeT(tmp, bytes);
        }
      }

      // Phase 2: commit each file with immediate pre-commit hash re-verification (KR5).
      let raced = false;
      for (const file of group) {
        curFile = file;
        const content = writes.get(file) ?? null;
        await ops?.beforeFile?.(file, content === null ? 'delete' : 'write');
        if (content === null) {
          // Atomic rename-to-trash then verify hash so concurrent edits right before deletion are never lost!
          const curBefore = await readB(file);
          if (curBefore === null) {
            if (exp && exp.has(file) && exp.get(file) !== null) {
              raced = true;
              break;
            }
            continue;
          }
          if (exp && exp.has(file) && fileHash(curBefore) !== exp.get(file)) {
            raced = true;
            break;
          }
          const trash = `${file}.qed-rm-${randomUUID().slice(0, 8)}`;
          try {
            await renameWithRetry(file, trash, renameF, async () => {
              const cur = await readB(file);
              if (cur === null) return !(exp && exp.has(file) && exp.get(file) !== null);
              return !(exp && exp.has(file) && fileHash(cur) !== exp.get(file));
            });
          } catch (e) {
            if (e instanceof ConcurrentEditError) {
              raced = true;
              break;
            }
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
              if (exp && exp.has(file) && exp.get(file) !== null) {
                raced = true;
                break;
              }
              continue;
            }
            throw e;
          }
          // КР6/К7: register `trashed` IMMEDIATELY after `rename(file, trash)` succeeds, BEFORE `readB(trash)` so any
          // EIO/EACCES in `readB(trash)` rolls back by renaming `trash` right back to `file`.
          const trashRec: { file: string; trash: string; was?: Buffer | null } = { file, trash };
          trashed.push(trashRec);
          const trashedBytes = await readB(trash);
          if (exp && exp.has(file) && fileHash(trashedBytes) !== exp.get(file)) {
            raced = true;
            break;
          }
          trashRec.was = trashedBytes;
        } else {
          const staged = stagedTemps.get(file)!;
          let curBefore: Buffer | null = null;
          try {
            // КР5/К3: re-verify hash right before EVERY rename attempt (including after EBUSY/EPERM retry pauses)!
            await renameWithRetry(staged.tmp, file, renameF, async () => {
              curBefore = await readB(file);
              return !(exp && exp.has(file) && fileHash(curBefore) !== exp.get(file));
            });
          } catch (e) {
            if (e instanceof ConcurrentEditError) {
              raced = true;
              break;
            }
            throw e;
          }
          stagedTemps.delete(file);
          groupDone.push({ file, was: curBefore, wroteHash: fileHash(staged.bytes) });
        }
      }

      if (raced) {
        await rollbackGroup();
        skipped.push(...group);
        continue;
      }
      // Entire group succeeded: permanently remove trashed files and commit entries.
      const finalEntries: RestoredEntry[] = [...groupDone];
      for (const t of trashed) {
        await rmF(t.trash).catch(() => undefined);
        finalEntries.push({ file: t.file, was: t.was ?? null, wroteHash: null });
      }
      committed.push(...finalEntries);
      pendingUndo.push(...finalEntries);
    } catch (e) {
      const rbConflicts = await rollbackGroup().catch(() => [] as string[]);
      await back().catch(() => undefined);
      const note = rbConflicts.length
        ? `; файлы ${rbConflicts.join(', ')} успели появиться заново и не перезаписаны (копия сохранена в .qed-rm-*)`
        : '';
      throw new Error(`${curFile}: ${(e as Error).message}${note}`);
    }
  }

  return { skipped, entries: committed, undoErrors, undo: back };
}

/** The files a note of a rewind names; more — «и ещё N». */
const KEPT_NAMED = 5;

/** The chat's note of a rewind's files that stayed: changed since the agent's edit (`who` — `AGENT_WHO`-like: «Codex», «Antigravity»). */
export function keptNote(kept: readonly string[], who: string): string {
  const named = kept.slice(0, KEPT_NAMED).join(', ');
  const more = kept.length > KEPT_NAMED ? ` и ещё ${kept.length - KEPT_NAMED}` : '';
  return kept.length === 1
    ? `Файл ${named} не вернулся: его меняли после правки ${who} — остался как есть`
    : `Файлы ${named}${more} не вернулись: их меняли после правок ${who} — остались как есть`;
}
