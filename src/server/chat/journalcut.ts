/**
 * A rewind past a compaction (T-212, the line of the rewind is not enough there). Claude Code reads a journal from its
 * last compaction on (2.1.319: at a `compact_boundary` line its reader drops every row read before it, and a compaction
 * that keeps the last messages keeps only those), so a rewind's mark naming a line before the compaction names nothing
 * it loaded: `--resume` goes on from the journal's last line, and Claude remembers what the chat erased — the summary
 * of the compaction and all after it. Checked live: a journal «КИТ, СЛОН, ЁЖ → compaction → ЛИС» with the mark on the
 * answer after «КИТ» — Claude named all four; the same journal cut after that answer — «КИТ».
 *
 * So for such a rewind the server cuts the journal itself while no Claude Code holds it: the lines up to the leaf stay as
 * Claude Code wrote them (a journal it had then), the mark goes after them. What came after the leaf leaves, but for
 * the session's own records Claude Code keeps across a compaction too (the snapshots of the files, the names, the mode,
 * the cost — `carried`): not a line of the conversation, not a summary, no request sent to the model. The journal as it
 * was stays in `<id>/rewound/<time>.jsonl` beside the conversation's agents (Claude Code and the board read only
 * `<id>/subagents` there): what the chat erased can be found again by hand.
 *
 * The files (`--rewind-files`) go back from Claude Code's snapshots to before the person's message, and only for a message
 * of the conversation it loads (2.1.319: «… is not a user message in this session» for one before a compaction) — so
 * the journal is cut through that message first (`write(person)`), then up to the leaf.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RewindMark } from './rewindmark.js';

/** Where the journal as it was goes: `<folder>/<id>/rewound/`. */
export const REWOUND_DIR = 'rewound';

/** A line of the conversation starts so; Claude Code's records of the session start with their `type`. */
const CHAIN_HEAD = Buffer.from('{"parentUuid":');
const TYPE_RE = /^\{"type":"([^"]{1,64})"/;
const BOUNDARY = Buffer.from('"compact_boundary"');

/**
 * Rows after the cut that do not stay: lines of the conversation (they left with it), the marks of a branch (the new
 * mark decides), summaries of a branch, messages queued in a turn that left, what was sent to the model, the links of a
 * conversation to another. Every other record of the session stays — as after a mark alone, where Claude Code keeps
 * them all and passes over what is not on the branch.
 */
const DROPPED = new Set([
  'user',
  'assistant',
  'system',
  'attachment',
  'progress',
  'last-prompt',
  'summary',
  'queue-operation',
  'api-request',
  'api-request-shape',
  'api-request-blob',
  'continued-in',
  'resume-head-vouch',
]);

/** How long the journal may stay held by another reader (an antivirus, a plugin) when it is replaced. */
const REPLACE_TRIES = 20;
const REPLACE_PAUSE_MS = 100;

interface Lines {
  buf: Buffer;
  /** [start, end) of each line, the newline not included */
  at: Array<[number, number]>;
}

function splitLines(buf: Buffer): Lines {
  const at: Array<[number, number]> = [];
  let s = 0;
  while (s < buf.length) {
    const nl = buf.indexOf(0x0a, s);
    const e = nl < 0 ? buf.length : nl;
    if (e > s) at.push([s, e]);
    s = e + 1;
  }
  return { buf, at };
}

function lineText(l: Lines, i: number): string {
  const [s, e] = l.at[i];
  return l.buf.toString('utf8', s, e).replace(/\r$/, '');
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(text) as unknown;
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The last line whose own `uuid` is `uuid`; -1 — none. */
function lineOf(l: Lines, uuid: string): number {
  const needle = Buffer.from(uuid);
  for (let i = l.at.length - 1; i >= 0; i--) {
    const [s, e] = l.at[i];
    const k = l.buf.indexOf(needle, s);
    if (k < 0 || k >= e) continue;
    if (parse(lineText(l, i))?.uuid === uuid) return i;
  }
  return -1;
}

/** A compaction's line (`system` / `compact_boundary`) after line `from`. */
function compactedAfter(l: Lines, from: number): boolean {
  for (let i = l.at.length - 1; i > from; i--) {
    const [s, e] = l.at[i];
    const k = l.buf.indexOf(BOUNDARY, s);
    if (k < 0 || k >= e) continue;
    const o = parse(lineText(l, i));
    if (o?.type === 'system' && o.subtype === 'compact_boundary') return true;
  }
  return false;
}

/** The `type` of a row (from its head when it leads with it); null — not a row that reads. */
function rowType(l: Lines, i: number): string | null {
  const [s, e] = l.at[i];
  if (e - s >= CHAIN_HEAD.length && l.buf.compare(CHAIN_HEAD, 0, CHAIN_HEAD.length, s, s + CHAIN_HEAD.length) === 0) return 'chain';
  const head = TYPE_RE.exec(l.buf.toString('utf8', s, Math.min(e, s + 96)));
  if (head) return head[1];
  const t = parse(lineText(l, i))?.type;
  return typeof t === 'string' ? t : null;
}

/** The journal kept through line `last`, the records of the session after it (`DROPPED` aside), `mark` last. */
function cutText(l: Lines, last: number, mark?: RewindMark): Buffer {
  const parts: Buffer[] = [];
  const push = (i: number) => {
    const [s, e] = l.at[i];
    parts.push(l.buf.subarray(s, e), Buffer.from('\n'));
  };
  for (let i = 0; i <= last; i++) push(i);
  for (let i = last + 1; i < l.at.length; i++) {
    const t = rowType(l, i);
    if (t !== null && t !== 'chain' && !DROPPED.has(t)) push(i);
  }
  if (mark) parts.push(Buffer.from(`${JSON.stringify(mark)}\n`));
  return Buffer.concat(parts);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `data` becomes the journal at once (a new file over it): a reader sees the old one or the new one, never a half. */
async function replace(file: string, data: Buffer): Promise<void> {
  const tmp = `${file}.qed-cut`;
  await fs.promises.writeFile(tmp, data);
  for (let i = 0; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i + 1 >= REPLACE_TRIES || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        await fs.promises.rm(tmp, { force: true });
        throw e;
      }
      await sleep(REPLACE_PAUSE_MS);
    }
  }
}

export interface JournalCut {
  /** the journal as it was */
  backup: string;
  /**
   * The journal kept through the line `uuid`, the records of the session after it, `mark` last; the leaf with no
   * compaction after it — the journal as it was and `mark`. Throws when there is no such line.
   */
  write(uuid: string | null, mark?: RewindMark): Promise<void>;
  /** the journal as it was again; the copy goes */
  restore(): Promise<void>;
}

/**
 * A compaction comes after the line `leaf` of the journal (null — after its start): the Claude Code running on it holds
 * nothing before the compaction, its own rewind (the list of Esc Esc) does not reach there. false — no such line, or no
 * journal that reads.
 */
export async function compactionAfter(file: string, leaf: string | null): Promise<boolean> {
  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(file);
  } catch {
    return false;
  }
  const l = splitLines(buf);
  const at = leaf === null ? -1 : lineOf(l, leaf);
  return (leaf === null || at >= 0) && compactedAfter(l, at);
}

export interface CutWanted {
  /** the line the conversation goes on from; null — from nothing */
  leaf: string | null;
  /** the person's message whose files go back (`--rewind-files`): Claude Code must load it */
  files?: string;
}

/**
 * Whether the rewind needs the journal cut: a compaction comes after the leaf (`--resume` would not load it), or after
 * the person's message whose files go back (`--rewind-files` would not find it). null — the mark alone does (or the
 * leaf is not in this journal: nothing to cut by). Claude Code must not hold the journal: the copy of the journal as it
 * was is made here.
 */
export async function planCut(file: string, want: CutWanted): Promise<JournalCut | null> {
  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const l = splitLines(buf);
  const leafAt = want.leaf === null ? -1 : lineOf(l, want.leaf);
  if (want.leaf !== null && leafAt < 0) return null;
  const filesAt = want.files ? lineOf(l, want.files) : -1;
  const conv = want.leaf !== null && compactedAfter(l, leafAt);
  const files = filesAt >= 0 && compactedAfter(l, filesAt);
  if (!conv && !files) return null;
  const dir = path.join(path.dirname(file), path.basename(file, '.jsonl'), REWOUND_DIR);
  await fs.promises.mkdir(dir, { recursive: true });
  const backup = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
  await fs.promises.writeFile(backup, buf, { flag: 'wx' });
  return {
    backup,
    async write(uuid, mark) {
      // the leaf with no compaction after it (null among them): the journal as it was, the mark after it — as without a cut
      if (uuid === want.leaf && !conv) {
        const lead = buf.length > 0 && buf[buf.length - 1] !== 0x0a ? '\n' : '';
        await replace(file, mark ? Buffer.concat([buf, Buffer.from(`${lead}${JSON.stringify(mark)}\n`)]) : buf);
        return;
      }
      const at = uuid === null ? -1 : uuid === want.leaf ? leafAt : uuid === want.files ? filesAt : lineOf(l, uuid);
      if (at < 0) throw new Error(`строки ${uuid ?? 'null'} нет в журнале`);
      await replace(file, cutText(l, at, mark));
    },
    async restore() {
      await replace(file, buf);
      await fs.promises.rm(backup, { force: true });
    },
  };
}
