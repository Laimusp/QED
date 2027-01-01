import { matches } from './documentText';

export interface Hit { page: number; index: number }
export interface Progress { scanned: number; total: number; skipped: number }

/** Store only the number of matches per page, never the text or a result object per occurrence. */
export class PdfSearch {
  private counts: number[] = [];
  constructor(readonly query: string) {}

  at(index: number): Hit | null {
    for (let page = 0; page < this.counts.length; page++) {
      if (index < this.counts[page]) return { page, index };
      index -= this.counts[page];
    }
    return null;
  }

  async scan(count: number, read: (i: number) => Promise<string>, signal: AbortSignal, progress: (p: Progress) => void) {
    let total = 0;
    let skipped = 0;
    let last = 0;
    for (let i = 0; i < count && !signal.aborted; i++) {
      let found = 0;
      try {
        const text = await read(i);
        if (signal.aborted) return;
        for (const _ of matches(text, this.query)) found++;
      } catch {
        if (signal.aborted) return;
        skipped++;
      }
      this.counts.push(found);
      total += found;
      const now = performance.now();
      if (i === count - 1 || now - last > 80 || (found && found === total)) {
        progress({ scanned: i + 1, total, skipped });
        last = now;
      }
      if (i % 12 === 11) await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
}
