import { describe, expect, it } from 'vitest';
import { QR_MIN_PX, QR_QUIET, qrMatrix, qrScale } from './qrmatrix';

/** Is the module at (x, y) — quiet zone included — dark? */
function dark(m: ReturnType<typeof qrMatrix>, x: number, y: number): boolean {
  return m.runs.some((r) => r.y === y && x >= r.x && x < r.x + r.w);
}

describe('the QR of the pairing address', () => {
  const m = qrMatrix('https://qed.example.com/#pair=482913');

  it('a version that fits the address, with 4 modules of quiet zone on each side', () => {
    const n = m.size - 2 * QR_QUIET;
    expect([25, 29, 33]).toContain(n); // versions 2–4
    for (const r of m.runs) {
      expect(r.x).toBeGreaterThanOrEqual(QR_QUIET);
      expect(r.y).toBeGreaterThanOrEqual(QR_QUIET);
      expect(r.x + r.w).toBeLessThanOrEqual(QR_QUIET + n);
      expect(r.y).toBeLessThan(QR_QUIET + n);
    }
  });

  it('the three finder patterns sit in their corners (dark ring, light ring, dark 3×3 core)', () => {
    const n = m.size - 2 * QR_QUIET;
    for (const [cx, cy] of [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ]) {
      const at = (dx: number, dy: number) => dark(m, QR_QUIET + cx + dx, QR_QUIET + cy + dy);
      expect(at(0, 0) && at(6, 0) && at(0, 6) && at(6, 6)).toBe(true);
      expect(at(1, 1) || at(5, 5)).toBe(false);
      expect(at(2, 2) && at(3, 3) && at(4, 4)).toBe(true);
    }
  });

  it('whole pixels per module, the code never under 220 px', () => {
    const s = qrScale(m.size);
    expect(Number.isInteger(s)).toBe(true);
    expect(m.size * s).toBeGreaterThanOrEqual(QR_MIN_PX);
    expect(qrScale(37)).toBe(6); // 222 px
    expect(qrScale(33)).toBe(7); // 231 px
  });

  it('the same address — the same picture', () => {
    expect(qrMatrix('https://qed.example.com/#pair=482913')).toEqual(m);
    expect(qrMatrix('https://qed.example.com/#pair=000000')).not.toEqual(m);
  });
});
