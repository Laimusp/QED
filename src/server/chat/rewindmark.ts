/**
 * The rewind in the journal (T-210). Claude Code's rewind by keys (chat/rewind.ts) cuts only the conversation of the
 * running process: nothing reaches the journal, and its next `--resume` (another profile, the task opened again, the
 * server restarted) takes the branch the journal last named — the rewound one — so Claude knew the messages again.
 *
 * Read in 2.1.319: `--resume` picks the conversation's last row by the journal's `last-prompt` lines; a line with
 * `explicit: true` is taken as it says. Claude Code itself writes such a line when it rewinds in `-p` mode (the control
 * request `rewind_conversation`): `{"type":"last-prompt","leafUuid":<the last message kept, or null>,"explicit":true,
 * "rewound":true,"cutUuid":<the message rewound to>,"sessionId":…}`. The board writes the same line for a rewind from the
 * chat (`rewindMark`; since T-212 between the old Claude Code's exit and its `--resume`, chat/rewind.ts; to an item of
 * Claude's — no `cutUuid`). One more trap, checked live: a process that rewound by keys still holds the old last row and
 * stamps it again (`last-prompt` without `explicit`) when it exits or rewrites its metadata — over the mark, if no
 * message came after the rewind. So before Claude Code goes on with a conversation and after it exits the mark is made
 * the last word again (`keepRewindMark`): a mark with no message line after it, followed by such a stamp, is written
 * once more.
 */
import fs from 'node:fs';
import path from 'node:path';

/** How much of the journal's end is looked at for the last mark: only metadata lines come after it (a few KB). */
export const MARK_TAIL_BYTES = 256 * 1024;
/** A line of the conversation (user, assistant, system, attachment) starts so; metadata lines start with their `type`. */
const CHAIN_HEAD = '{"parentUuid":';

export interface RewindMark {
  type: 'last-prompt';
  /** the last message kept (a user or assistant line); null — the rewind went to the first message */
  leafUuid: string | null;
  explicit: true;
  rewound: true;
  /** the person's message rewound to: it and all after it left the conversation; none — a rewind to an item of Claude's (T-212): every line after the leaf left */
  cutUuid?: string;
  sessionId: string;
}

/** The mark of a rewind of the journal `file`: to before the message `cut` (none — to an item of Claude's), the conversation kept up to `leaf`. */
export function rewindMark(file: string, cut: string | undefined, leaf: string | null): RewindMark {
  return { type: 'last-prompt', leafUuid: leaf, explicit: true, rewound: true, ...(cut !== undefined && { cutUuid: cut }), sessionId: path.basename(file, '.jsonl') };
}

/** Appends `mark` to the journal as a line of its own (after a line Claude Code cut off mid-write — on a new line). */
export async function writeRewindMark(file: string, mark: RewindMark): Promise<void> {
  const fd = await fs.promises.open(file, 'r');
  let lead = '';
  try {
    const { size } = await fd.stat();
    if (size > 0) {
      const last = Buffer.alloc(1);
      await fd.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) lead = '\n';
    }
  } finally {
    await fd.close();
  }
  // one write in append mode: Claude Code appends its own lines the same way, neither cuts into the other
  await fs.promises.appendFile(file, `${lead}${JSON.stringify(mark)}\n`, 'utf8');
}

/**
 * The last rewind mark of the journal `file` is the last word on its branch again: when no line of the conversation
 * came after it and a `last-prompt` naming another row did (the exit stamp of a process that kept the old branch), the
 * mark is written once more. true — written. Never throws: a journal that does not read is left as it is.
 */
export function keepRewindMark(file: string, log?: (line: string) => void): boolean {
  let tail: { text: string; cut: boolean };
  try {
    tail = readTail(file, MARK_TAIL_BYTES);
  } catch {
    return false; // no journal yet, or it does not read: nothing to keep
  }
  const lines = tail.text.split('\n');
  // the first line of a cut window may be the end of a longer one
  const from = tail.cut ? 1 : 0;
  /** rows the `last-prompt` lines after the mark name */
  const named: string[] = [];
  for (let i = lines.length - 1; i >= from; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith(CHAIN_HEAD)) return false; // the conversation went on after the rewind: its own rows lead
    if (!line.startsWith(LAST_PROMPT_HEAD)) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const leaf = typeof o.leafUuid === 'string' && o.leafUuid ? o.leafUuid : null;
    if (o.rewound === true && o.explicit === true && typeof o.cutUuid === 'string' && o.cutUuid) {
      if (!named.some((n) => n !== leaf)) return false; // still the last word
      try {
        fs.appendFileSync(file, `${JSON.stringify(rewindMark(file, o.cutUuid, leaf))}\n`, 'utf8');
      } catch (e) {
        log?.(`чат: откат не записан в журнал заново ${file}: ${(e as Error).message ?? e}`);
        return false;
      }
      return true;
    }
    if (leaf) named.push(leaf);
  }
  return false;
}

const LAST_PROMPT_HEAD = '{"type":"last-prompt"';

/** The last `bytes` of `file` as text; `cut` — the file is longer (the window starts mid-line, maybe). */
function readTail(file: string, bytes: number): { text: string; cut: boolean } {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = fs.readSync(fd, buf, got, n - got, size - n + got);
      if (r <= 0) break;
      got += r;
    }
    return { text: buf.toString('utf8', 0, got), cut: size > n };
  } finally {
    fs.closeSync(fd);
  }
}
