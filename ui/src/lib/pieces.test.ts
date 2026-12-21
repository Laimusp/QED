/** Big writes into a terminal in pieces (T-208, lib/pieces.ts). */
import { describe, expect, it, vi } from 'vitest';
import { WRITE_PIECE, writeInPieces } from './pieces';

const fake = () => {
  const writes: { data: Uint8Array; cb?: () => void }[] = [];
  return { writes, term: { write: (data: Uint8Array, cb?: () => void) => void writes.push({ data, cb }) } };
};

describe('writeInPieces', () => {
  it('a small write goes whole, with its callback', () => {
    const { writes, term } = fake();
    const done = vi.fn();
    const bytes = new Uint8Array(100).fill(65);
    writeInPieces(term, bytes, done);
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toBe(bytes);
    expect(writes[0].cb).toBe(done);
  });

  it('a big one in pieces of WRITE_PIECE that make it up exactly; the callback with the last only', () => {
    const { writes, term } = fake();
    const done = vi.fn();
    const bytes = Uint8Array.from({ length: WRITE_PIECE * 2 + 5 }, (_, i) => i % 251);
    writeInPieces(term, bytes, done);
    expect(writes.map((w) => w.data.length)).toEqual([WRITE_PIECE, WRITE_PIECE, 5]);
    expect(writes.map((w) => w.cb)).toEqual([undefined, undefined, done]);
    const joined = new Uint8Array(bytes.length);
    let at = 0;
    for (const w of writes) {
      joined.set(w.data, at);
      at += w.data.length;
    }
    expect(joined).toEqual(bytes);
  });

  it('exactly one piece long: one write', () => {
    const { writes, term } = fake();
    writeInPieces(term, new Uint8Array(WRITE_PIECE));
    expect(writes).toHaveLength(1);
  });
});
