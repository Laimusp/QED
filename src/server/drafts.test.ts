import { describe, expect, it } from 'vitest';
import { DRAFT_TEXT_MAX } from '../shared/api.js';
import { DraftStore } from './drafts.js';

describe('DraftStore (T-148)', () => {
  it('off: takes nothing; on: keeps the last text by session, an emptied one too', () => {
    const d = new DraftStore(false);
    expect(d.set('s1', 'а')).toBe(false);
    expect(d.snapshot()).toEqual({ on: false, drafts: {} });
    expect(d.setEnabled(true)).toBe(true);
    expect(d.setEnabled(true)).toBe(false);
    expect(d.set('s1', 'а')).toBe(true);
    expect(d.set('s1', 'а')).toBe(false);
    expect(d.set('s1', '')).toBe(true);
    // '' never seen: told too — a board may hold text a restarted server forgot
    expect(d.set('s2', '')).toBe(true);
    expect(d.snapshot()).toEqual({ on: true, drafts: { s1: '', s2: '' } });
    d.forget('s1');
    expect(d.snapshot().drafts).toEqual({ s2: '' });
  });

  it('a text longer than DRAFT_TEXT_MAX is not taken', () => {
    const d = new DraftStore(true);
    expect(d.set('s', 'x'.repeat(DRAFT_TEXT_MAX))).toBe(true);
    expect(d.set('s', 'x'.repeat(DRAFT_TEXT_MAX + 1))).toBe(false);
    expect(d.snapshot().drafts.s).toHaveLength(DRAFT_TEXT_MAX);
  });

  it('over the limit: the draft changed longest ago goes', () => {
    const d = new DraftStore(true, 2);
    d.set('a', '1');
    d.set('b', '2');
    d.set('a', '3'); // a is the newest now
    d.set('c', '4');
    expect(d.snapshot().drafts).toEqual({ a: '3', c: '4' });
  });

  it('switched off: every draft is forgotten, switched on again — none', () => {
    const d = new DraftStore(true);
    d.set('a', '1');
    expect(d.setEnabled(false)).toBe(true);
    expect(d.snapshot()).toEqual({ on: false, drafts: {} });
    d.setEnabled(true);
    expect(d.snapshot()).toEqual({ on: true, drafts: {} });
  });
});
