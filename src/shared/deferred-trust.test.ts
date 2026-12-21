import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deferredTrustFile, isDeferredTrusted, trustDeferred, untrustDeferred } from './deferred-trust.js';

const AT_1 = '2026-11-10T10:00:00+03:00';
const AT_2 = '2026-11-11T09:00:00+03:00';

describe('deferred task local trust registry (T-279 K1)', () => {
  let tmp: string;
  let file: string;
  let repoA: string;
  let repoB: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-deftrust-'));
    file = deferredTrustFile({ QED_HOME: path.join(tmp, 'home') });
    repoA = path.join(tmp, 'repo-a');
    repoB = path.join(tmp, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('fails closed when registry is missing or corrupted', () => {
    expect(isDeferredTrusted(repoA, 'T-001', AT_1, file)).toBe(false);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ broken', 'utf8');
    expect(isDeferredTrusted(repoA, 'T-001', AT_1, file)).toBe(false);
  });

  it('trusts only the exact project, task id and start_at moment', () => {
    expect(trustDeferred(repoA, 'T-001', AT_1, file)).toBe(true);
    expect(trustDeferred(repoA, 'T-001', AT_1, file)).toBe(false);

    expect(isDeferredTrusted(repoA, 'T-001', AT_1, file)).toBe(true);
    expect(isDeferredTrusted(repoA, 'T-001', Date.parse(AT_1), file)).toBe(true);
    // Foreign repo with same task id and time is NOT trusted
    expect(isDeferredTrusted(repoB, 'T-001', AT_1, file)).toBe(false);
    // Different task id in same repo is NOT trusted
    expect(isDeferredTrusted(repoA, 'T-002', AT_1, file)).toBe(false);
    // Tampered start_at in card is NOT trusted
    expect(isDeferredTrusted(repoA, 'T-001', AT_2, file)).toBe(false);

    // Rescheduling updates the trusted moment and revokes the old one
    expect(trustDeferred(repoA, 'T-001', AT_2, file)).toBe(true);
    expect(isDeferredTrusted(repoA, 'T-001', AT_1, file)).toBe(false);
    expect(isDeferredTrusted(repoA, 'T-001', AT_2, file)).toBe(true);
  });

  it('untrustDeferred revokes trust without touching other projects and is a no-op when absent', () => {
    expect(untrustDeferred(repoA, 'T-001', file)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);

    trustDeferred(repoA, 'T-001', AT_1, file);
    trustDeferred(repoB, 'T-001', AT_1, file);
    expect(untrustDeferred(repoA, 'T-001', file)).toBe(true);
    expect(isDeferredTrusted(repoA, 'T-001', AT_1, file)).toBe(false);
    expect(isDeferredTrusted(repoB, 'T-001', AT_1, file)).toBe(true);
  });
});
