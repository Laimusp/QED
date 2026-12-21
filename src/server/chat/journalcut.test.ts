import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REWOUND_DIR, compactionAfter, planCut } from './journalcut.js';
import { rewindMark } from './rewindmark.js';

const SID = '11111111-2222-4333-8444-555555555555';

function chainRow(type: string, uuid: string, parent: string | null, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ parentUuid: parent, isSidechain: false, type, ...extra, uuid, timestamp: '2026-11-09T10:00:00.000Z', sessionId: SID });
}
const say = (role: 'user' | 'assistant', text: string) => ({ message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } });
const meta = (o: Record<string, unknown>) => JSON.stringify({ ...o, sessionId: SID });

/**
 * «раз» → «Раз», «два» → «Два», a compaction, «три» → «Три»: the lines as Claude Code 2.1.319 writes them (the records
 * of the session among them), the last one torn mid-write.
 */
const L = {
  title: meta({ type: 'custom-title', customTitle: 'старое' }),
  u1: chainRow('user', 'u1', null, say('user', 'раз')),
  a1: chainRow('assistant', 'a1', 'u1', say('assistant', 'Раз')),
  lp1: meta({ type: 'last-prompt', lastPrompt: 'раз', leafUuid: 'a1' }),
  fh2: meta({ type: 'file-history-snapshot', messageId: 'u2', snapshot: { messageId: 'u2', trackedFileBackups: { 'a.txt': { backupFileName: 'h@v1', version: 1 } } }, isSnapshotUpdate: false }),
  u2: chainRow('user', 'u2', 'a1', say('user', 'два')),
  a2: chainRow('assistant', 'a2', 'u2', say('assistant', 'Два')),
  boundary: chainRow('system', 'c1', null, { subtype: 'compact_boundary', content: 'Conversation compacted', logicalParentUuid: 'a2' }),
  summary: chainRow('user', 's1', 'c1', { ...say('user', 'This session is being continued from a previous conversation… раз, два'), isCompactSummary: true }),
  sum: meta({ type: 'summary', summary: 'раз и два', leafUuid: 'a2' }),
  blob: meta({ type: 'api-request-blob', text: 'Два' }),
  queued: meta({ type: 'queue-operation', operation: 'enqueue', content: 'ещё' }),
  u3: chainRow('user', 'u3', 's1', say('user', 'три')),
  att: JSON.stringify({ type: 'attachment', parentUuid: 'u3', uuid: 'at3', attachment: { type: 'x' }, sessionId: SID }),
  a3: chainRow('assistant', 'a3', 'at3', say('assistant', 'Три')),
  title2: meta({ type: 'custom-title', customTitle: 'новое' }),
  fh3: meta({ type: 'file-history-snapshot', messageId: 'u3', snapshot: { messageId: 'u3', trackedFileBackups: {} }, isSnapshotUpdate: false }),
  repl: meta({ type: 'content-replacement', replacements: [] }),
  lp3: meta({ type: 'last-prompt', lastPrompt: 'три', leafUuid: 'a3' }),
  mode: meta({ type: 'mode', mode: 'normal' }),
  torn: '{"parentUuid":"a3","isSidechain":false,"type":"assis',
};
const ORDER: Array<keyof typeof L> = ['title', 'u1', 'a1', 'lp1', 'fh2', 'u2', 'a2', 'boundary', 'summary', 'sum', 'blob', 'queued', 'u3', 'att', 'a3', 'title2', 'fh3', 'repl', 'lp3', 'mode', 'torn'];
const journalText = ORDER.map((k) => L[k]).join('\n'); // the torn line has no newline after it

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-journalcut-'));
  file = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(file, journalText);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const lines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const backups = () => {
  const d = path.join(dir, SID, REWOUND_DIR);
  return fs.existsSync(d) ? fs.readdirSync(d).map((n) => path.join(d, n)) : [];
};

describe('compactionAfter', () => {
  it('a compaction after the line (or after the start, null); none after it, no such line, no journal — false', async () => {
    expect(await compactionAfter(file, 'a1')).toBe(true);
    expect(await compactionAfter(file, 'u2')).toBe(true);
    expect(await compactionAfter(file, null)).toBe(true);
    expect(await compactionAfter(file, 'a3')).toBe(false);
    expect(await compactionAfter(file, 's1')).toBe(false);
    expect(await compactionAfter(file, 'нет')).toBe(false);
    expect(await compactionAfter(path.join(dir, 'нет.jsonl'), 'a1')).toBe(false);
  });

  it('the words «compact_boundary» in a message are no compaction', async () => {
    fs.writeFileSync(file, [L.u1, L.a1, chainRow('user', 'u2', 'a1', say('user', 'что такое "compact_boundary"?'))].join('\n'));
    expect(await compactionAfter(file, 'a1')).toBe(false);
  });
});

describe('planCut', () => {
  it('the leaf before a compaction: the lines up to it as they were, the records of the session after it (not the marks of a branch), the mark last; the journal as it was in <id>/rewound', async () => {
    const cut = await planCut(file, { leaf: 'a1' });
    expect(cut).not.toBeNull();
    expect(backups()).toEqual([cut!.backup]);
    expect(fs.readFileSync(cut!.backup, 'utf8')).toBe(journalText);
    const mark = rewindMark(file, undefined, 'a1');
    await cut!.write('a1', mark);
    expect(lines()).toEqual([L.title, L.u1, L.a1, L.fh2, L.title2, L.fh3, L.repl, L.mode, JSON.stringify(mark)]);
    // nothing of what left: no line of the conversation, no summary of it, nothing sent to the model, nothing queued
    const text = fs.readFileSync(file, 'utf8');
    for (const gone of ['два', 'Два', 'три', 'Три', 'compact_boundary', 'раз и два', 'ещё']) expect(text).not.toContain(gone);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('the files of the person’s message: the journal through it for `--rewind-files`, then up to the leaf', async () => {
    const cut = await planCut(file, { leaf: 'a1', files: 'u2' });
    await cut!.write('u2');
    expect(lines()).toEqual([L.title, L.u1, L.a1, L.lp1, L.fh2, L.u2, L.title2, L.fh3, L.repl, L.mode]);
    const mark = rewindMark(file, 'u2', 'a1');
    await cut!.write('a1', mark);
    expect(lines()).toEqual([L.title, L.u1, L.a1, L.fh2, L.title2, L.fh3, L.repl, L.mode, JSON.stringify(mark)]);
  });

  it('to the first message with its files: the journal through it, then as it was with the mark (the mark alone empties the conversation)', async () => {
    expect(await planCut(file, { leaf: null })).toBeNull();
    const cut = await planCut(file, { leaf: null, files: 'u1' });
    await cut!.write('u1');
    expect(lines()).toEqual([L.title, L.u1, L.fh2, L.title2, L.fh3, L.repl, L.mode]);
    const mark = rewindMark(file, 'u1', null);
    await cut!.write(null, mark);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${journalText}\n${JSON.stringify(mark)}\n`);
  });

  it('no cut: the leaf after the last compaction, no compaction at all, the leaf not in the journal, no journal', async () => {
    expect(await planCut(file, { leaf: 'a3' })).toBeNull();
    expect(await planCut(file, { leaf: 's1', files: 'u3' })).toBeNull();
    expect(await planCut(file, { leaf: 'нет' })).toBeNull();
    expect(await planCut(path.join(dir, 'нет.jsonl'), { leaf: 'a1' })).toBeNull();
    fs.writeFileSync(file, [L.u1, L.a1, L.u2, L.a2].join('\n') + '\n');
    expect(await planCut(file, { leaf: 'a1', files: 'u2' })).toBeNull();
    expect(backups()).toEqual([]);
  });

  it('restore: the journal byte for byte as it was, the copy gone; a line not in the journal is refused', async () => {
    const cut = await planCut(file, { leaf: 'a1' });
    await cut!.write('a1', rewindMark(file, undefined, 'a1'));
    await expect(cut!.write('нет')).rejects.toThrow('строки нет нет в журнале');
    await cut!.restore();
    expect(fs.readFileSync(file, 'utf8')).toBe(journalText);
    expect(backups()).toEqual([]);
    expect(fs.existsSync(`${file}.qed-cut`)).toBe(false);
  });

  it('a compaction that kept the last messages counts too: Claude Code loads only those of the lines before it', async () => {
    const kept = chainRow('system', 'c1', null, {
      subtype: 'compact_boundary',
      logicalParentUuid: 'a2',
      compactMetadata: { trigger: 'auto', preservedMessages: { anchorUuid: 's1', uuids: ['u2', 'a2'] } },
    });
    fs.writeFileSync(file, [L.u1, L.a1, L.u2, L.a2, kept, L.summary, L.u3, L.a3].join('\n') + '\n');
    const cut = await planCut(file, { leaf: 'a1' });
    await cut!.write('a1', rewindMark(file, undefined, 'a1'));
    expect(lines()).toEqual([L.u1, L.a1, JSON.stringify(rewindMark(file, undefined, 'a1'))]);
  });
});
