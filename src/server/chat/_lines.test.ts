import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_FIXTURES, Journal } from './lines-testkit.js';

describe('chat test helpers', () => {
  it('journal lines chain by parentUuid and carry the fields Claude Code writes', () => {
    const j = new Journal();
    const a = JSON.parse(j.human('привет')) as Record<string, unknown>;
    const b = JSON.parse(j.text('ответ')) as Record<string, unknown>;
    expect(a.parentUuid).toBeNull();
    expect(b.parentUuid).toBe(a.uuid);
    expect(fs.existsSync(path.join(CHAT_FIXTURES, 'session.jsonl'))).toBe(true);
  });
});
