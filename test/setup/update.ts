/**
 * Every test worker: `qed serve` never asks GitHub for a newer release of QED (T-184) — tests run without the network.
 * The update's own tests give their service a fake GitHub (src/server/update/*.test.ts).
 */
import { beforeAll } from 'vitest';

process.env.QED_UPDATE_CHECK = 'off';

beforeAll(() => {
  process.env.QED_UPDATE_CHECK = 'off';
});
