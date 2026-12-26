/**
 * Every test worker: `qed serve` keeps its terminals in its own process, as before T-173 — a test that runs it must not
 * start a terminal holder (a process of its own that outlives the test) on its port. The holder's own tests set up their
 * holder by hand (src/server/ptyhost.test.ts).
 */
import { beforeAll } from 'vitest';

process.env.QED_PTY_HOST = 'off';

beforeAll(() => {
  process.env.QED_PTY_HOST = 'off';
});
