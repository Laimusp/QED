/**
 * A journal file read as it grows (T-053): from the last offset to the end, in chunks of CHUNK_BYTES (each await of a
 * read gives the event loop its turn), whole lines only — the tail of a line still being written waits for the next
 * read. A line its first bytes say is not wanted (`wantLine`: request dumps of megabytes) is dropped as it is read,
 * neither kept nor decoded. The file at the path replaced by another, cut, or rewritten in place under what was read
 * (Claude Code drops a record by rewriting the file) — `pull` says `reset`: the caller rewinds and reads it anew.
 */
import fsp from 'node:fs/promises';
import { LINE_HEAD_BYTES } from './parse.js';

/** One read: a chunk this big decodes and parses well under the ~30 ms a synchronous piece of work may take. */
export const CHUNK_BYTES = 1 << 20;
/** A line longer than this is dropped (the longest message line seen in the journals of this machine: 1.4 MB, a picture). */
export const MAX_LINE_BYTES = 32 << 20;
/** The bytes before the offset compared at each read: what was read must still be there. */
const ANCHOR_BYTES = 256;
/** Failed reads in a row after which a file that is there counts as unreadable (≈ 3 s at the chat's 300 ms). */
export const UNREADABLE_AFTER = 10;

/** `read` — read to the end; `same` — nothing new; `missing` — no file; `reset` — not the file read before: rewind. */
export type PullResult = 'read' | 'same' | 'missing' | 'reset';

export interface TailOptions {
  /** whether a line is worth decoding, by its first LINE_HEAD_BYTES; undefined — not enough bytes to tell */
  want?: (head: Buffer) => boolean | undefined;
  chunk?: number;
  log?(line: string): void;
}

/** Byte span of one complete line inside its file (T-329: on-demand read of embedded image lines). */
export interface LineLoc {
  offset: number;
  length: number;
}

export class TailFile {
  /** bytes of the file taken so far (lines given out, and the start of a line still being written) */
  offset = 0;
  private carry: Buffer[] = [];
  private carryLen = 0;
  /** file byte offset where the incomplete line in `carry` began */
  private carryStart = 0;
  /** whether the line in `carry` is wanted; undefined — not known yet */
  private wanted: boolean | undefined;
  /** the rest of an unwanted line is dropped up to its end */
  private skipping = false;
  private anchor = Buffer.alloc(0);
  /** `<ino>:<birthtime>` of the file read: another file at the path is read anew */
  private ident: string | null = null;
  private mtime = -1n;
  /** reads failed in a row (a file locked for a moment is read next time; one that stays so is unreadable) */
  private fails = 0;

  constructor(
    readonly file: string,
    private readonly onLine: (line: string, loc: LineLoc) => void,
    private readonly o: TailOptions = {},
  ) {}

  /** Forget what was read: the next pull reads the file from its start. */
  rewind(): void {
    this.offset = 0;
    this.dropCarry();
    this.skipping = false;
    this.anchor = Buffer.alloc(0);
    this.ident = null;
    this.mtime = -1n;
  }

  /** Reads what was added since the last pull. Never called twice at once. `stop` — leave between chunks. */
  async pull(stop?: () => boolean): Promise<PullResult> {
    let st;
    try {
      st = await fsp.stat(this.file, { bigint: true });
    } catch (e) {
      return this.errorResult(e);
    }
    if (!st.isFile()) return 'missing';
    const ident = `${st.ino}:${st.birthtimeNs}`;
    const size = Number(st.size);
    if (this.ident !== null && ident !== this.ident) return 'reset';
    if (size < this.offset) return 'reset';
    if (size === this.offset && st.mtimeNs === this.mtime) {
      this.fails = 0;
      return 'same';
    }
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(this.file, 'r');
    } catch (e) {
      return this.errorResult(e);
    }
    try {
      if (this.offset > 0 && this.anchor.length) {
        const back = Buffer.alloc(this.anchor.length);
        const { bytesRead } = await fh.read(back, 0, back.length, this.offset - back.length);
        if (bytesRead !== back.length || !back.equals(this.anchor)) return 'reset';
      }
      this.ident = ident;
      this.mtime = st.mtimeNs;
      this.fails = 0;
      const buf = Buffer.allocUnsafe(Math.max(1, Math.min(this.o.chunk ?? CHUNK_BYTES, size - this.offset)));
      while (this.offset < size && !stop?.()) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - this.offset), this.offset);
        if (bytesRead <= 0) break;
        const got = buf.subarray(0, bytesRead);
        this.take(got);
        this.offset += bytesRead;
        this.keepAnchor(got);
      }
      return 'read';
    } catch (e) {
      return this.errorResult(e);
    } finally {
      await fh.close().catch(() => {});
    }
  }

  /** Splits a chunk into lines; the start of a line that goes on in the next chunk is kept (or dropped when unwanted). */
  private take(buf: Buffer): void {
    let start = 0;
    if (this.skipping) {
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      this.skipping = false;
      start = nl + 1;
    }
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl < 0) {
        this.keep(buf.subarray(start), this.offset + start);
        return;
      }
      let line: Buffer;
      let locOffset: number;
      if (this.carryLen) {
        locOffset = this.carryStart;
        this.carry.push(buf.subarray(start, nl));
        line = Buffer.concat(this.carry);
        this.dropCarry();
      } else {
        locOffset = this.offset + start;
        line = buf.subarray(start, nl);
      }
      start = nl + 1;
      if (!line.length || this.want(line) === false) continue;
      this.onLine(line.toString('utf8'), { offset: locOffset, length: line.length });
    }
  }

  private keep(part: Buffer, partOffset: number): void {
    if (!part.length) return;
    if (!this.carryLen) this.carryStart = partOffset;
    this.carry.push(Buffer.from(part)); // a copy: the read buffer is filled again
    this.carryLen += part.length;
    if (this.carryLen > MAX_LINE_BYTES) {
      this.o.log?.(`чат: строка журнала длиннее ${MAX_LINE_BYTES >> 20} МБ пропущена: ${this.file}`);
      this.dropCarry();
      this.skipping = true;
      return;
    }
    if (this.wanted === undefined) {
      this.wanted = this.want(this.carry.length === 1 ? this.carry[0] : Buffer.concat(this.carry, Math.min(this.carryLen, LINE_HEAD_BYTES * 2)));
      if (this.wanted === false) {
        this.dropCarry();
        this.skipping = true;
      }
    }
  }

  private want(line: Buffer): boolean | undefined {
    return this.o.want ? this.o.want(line.subarray(0, LINE_HEAD_BYTES)) : true;
  }

  private dropCarry(): void {
    this.carry = [];
    this.carryLen = 0;
    this.carryStart = 0;
    this.wanted = undefined;
  }

  private keepAnchor(got: Buffer): void {
    const joined = got.length >= ANCHOR_BYTES ? got.subarray(got.length - ANCHOR_BYTES) : Buffer.concat([this.anchor, got]);
    this.anchor = Buffer.from(joined.subarray(Math.max(0, joined.length - ANCHOR_BYTES)));
  }

  /** The file is there but does not read, UNREADABLE_AFTER times in a row. */
  get unreadable(): boolean {
    return this.fails >= UNREADABLE_AFTER;
  }

  /** The last pull could not verify the file, including momentary read errors. */
  get readFailed(): boolean {
    return this.fails !== 0;
  }

  /** No file — `missing`; any other failure (a file locked while Claude Code replaces it…) — tried again next time. */
  private errorResult(e: unknown): PullResult {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      this.fails = 0;
      return 'missing';
    }
    if (this.fails++ === 0) this.o.log?.(`чат: журнал не читается: ${this.file}: ${(e as Error).message ?? e}`); // once per run of failures
    return 'same';
  }
}
