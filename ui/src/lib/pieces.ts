/**
 * Big writes into a terminal go in pieces (T-208). xterm.js parses one write whole and looks at its time budget (12 ms)
 * only between writes: the server's snapshot of a screen with its history (~1000 lines, ~100 KB) or a burst of a
 * redraw stood a phone's main thread ~100 ms at CPU ×4 in one go — in pieces the frames go on between them. A cut in
 * the middle of an escape sequence or of a UTF-8 letter is fine: xterm's parser and decoder keep their state between
 * writes.
 */

export const WRITE_PIECE = 16 * 1024;

/** The part of xterm's Terminal a write needs. */
export interface Writable {
  write(data: Uint8Array, callback?: () => void): void;
}

/** `bytes` into `term` in pieces of WRITE_PIECE; `done` — after the last one is parsed. */
export function writeInPieces(term: Writable, bytes: Uint8Array, done?: () => void): void {
  if (bytes.length <= WRITE_PIECE) {
    term.write(bytes, done);
    return;
  }
  for (let at = 0; at < bytes.length; at += WRITE_PIECE) {
    const last = at + WRITE_PIECE >= bytes.length;
    term.write(bytes.subarray(at, Math.min(at + WRITE_PIECE, bytes.length)), last ? done : undefined);
  }
}
