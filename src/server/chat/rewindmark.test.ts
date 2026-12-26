/**
 * The rewind in the journal (T-210): the mark the chat writes after a rewind by keys, and its keeping — Claude Code
 * stamps the old branch's last row on exit (checked live on 2.1.319), the mark is written again after it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Journal, SESSION, tmpDir } from './lines-testkit.js';
import { MARK_TAIL_BYTES, keepRewindMark, rewindMark, writeRewindMark } from './rewindmark.js';

const lastPrompt = (leafUuid: string | null, extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'last-prompt', lastPrompt: 'два', leafUuid, sessionId: SESSION, ...extra });
const meta = (type: string) => JSON.stringify({ type, sessionId: SESSION, totalCostUSD: 0.01 });
const linesOf = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const lastOf = (file: string) => JSON.parse(linesOf(file).at(-1)!) as Record<string, unknown>;

/** A journal of two turns, the second rewound by keys: `kept` — the answer to the first, `cut` — the second message. */
function rewound(): { file: string; kept: string; cut: string; old: string } {
  const file = path.join(tmpDir(), `${SESSION}.jsonl`);
  const j = new Journal();
  const lines = [j.human('раз'), j.text('Раз')];
  const kept = j.lastUuid!;
  lines.push(...j.stop());
  const cut = j.uuid();
  lines.push(j.human('два', { uuid: cut }), j.text('Два'), ...j.stop());
  const old = j.lastUuid!;
  lines.push(meta('cost-state'), lastPrompt(old));
  fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return { file, kept, cut, old };
}

describe('rewindMark / writeRewindMark', () => {
  it('the line Claude Code writes for its own `-p` rewind: the row kept, explicit, rewound, the message cut', async () => {
    const { file, kept, cut } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, kept));
    expect(lastOf(file)).toEqual({ type: 'last-prompt', leafUuid: kept, explicit: true, rewound: true, cutUuid: cut, sessionId: SESSION });
    expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('rewound to the first message: nothing kept (`leafUuid: null` — Claude Code goes on with an empty conversation)', () => {
    expect(rewindMark(`C:\\x\\${SESSION}.jsonl`, 'c', null)).toMatchObject({ leafUuid: null, cutUuid: 'c', sessionId: SESSION });
  });

  it('a journal ending mid-line (Claude Code stopped mid-write): the mark goes on a line of its own', async () => {
    const { file, kept, cut } = rewound();
    fs.appendFileSync(file, '{"type":"cost-state","sess');
    await writeRewindMark(file, rewindMark(file, cut, kept));
    const lines = linesOf(file);
    expect(lines.at(-2)).toBe('{"type":"cost-state","sess');
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ rewound: true, cutUuid: cut });
  });

  it('no journal: the write fails (the chat logs it and goes on)', async () => {
    const file = path.join(tmpDir(), 'none.jsonl');
    await expect(writeRewindMark(file, rewindMark(file, 'c', 'k'))).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('keepRewindMark', () => {
  it('Claude Code stamped the old branch on exit after the mark: the mark is written again, once', async () => {
    const { file, kept, cut, old } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, kept));
    fs.appendFileSync(file, `${meta('bridge-session')}\n${meta('cost-state')}\n${lastPrompt(old)}\n${meta('cost-state')}\n`);
    expect(keepRewindMark(file)).toBe(true);
    expect(lastOf(file)).toEqual({ type: 'last-prompt', leafUuid: kept, explicit: true, rewound: true, cutUuid: cut, sessionId: SESSION });
    const size = fs.statSync(file).size;
    expect(keepRewindMark(file)).toBe(false);
    expect(fs.statSync(file).size).toBe(size);
  });

  it('rewound to the first message: written again with no row kept', async () => {
    const { file, cut, old } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, null));
    fs.appendFileSync(file, `${lastPrompt(old)}\n`);
    expect(keepRewindMark(file)).toBe(true);
    expect(lastOf(file)).toMatchObject({ leafUuid: null, rewound: true, cutUuid: cut });
  });

  it('the mark is still the last word: nothing written', async () => {
    const { file, kept, cut } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, kept));
    fs.appendFileSync(file, `${meta('cost-state')}\n`);
    const before = fs.readFileSync(file, 'utf8');
    expect(keepRewindMark(file)).toBe(false);
    // a stamp naming the row the mark names (the process resumed from it) — no conflict either
    fs.appendFileSync(file, `${lastPrompt(kept)}\n`);
    expect(keepRewindMark(file)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(`${before}${lastPrompt(kept)}\n`);
  });

  it('the conversation went on after the rewind: its own rows lead, nothing written', async () => {
    const { file, kept, cut } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, kept));
    const j = new Journal();
    const line = j.human('снова', { parent: kept });
    fs.appendFileSync(file, `${line}\n${lastPrompt('00000000-0000-0000-0000-000000000000', { explicit: true })}\n${j.text('Снова')}\n${lastPrompt(j.lastUuid)}\n`);
    const size = fs.statSync(file).size;
    expect(keepRewindMark(file)).toBe(false);
    expect(fs.statSync(file).size).toBe(size);
  });

  it('no mark, no journal, an empty one: nothing written, nothing thrown', () => {
    const { file } = rewound();
    const size = fs.statSync(file).size;
    expect(keepRewindMark(file)).toBe(false);
    expect(fs.statSync(file).size).toBe(size);
    expect(keepRewindMark(path.join(tmpDir(), 'none.jsonl'))).toBe(false);
    const empty = path.join(tmpDir(), 'empty.jsonl');
    fs.writeFileSync(empty, '');
    expect(keepRewindMark(empty)).toBe(false);
  });

  it('a journal longer than the window: the mark near its end is found, the cut first line is no line', async () => {
    const { file, kept, cut, old } = rewound();
    const big = path.join(tmpDir(), `${SESSION}.jsonl`);
    // a long line of the conversation first, cut by the window: read whole it would stop the look (a row after the mark)
    fs.writeFileSync(big, `${JSON.stringify({ parentUuid: 'x', type: 'user', pad: 'я'.repeat(MARK_TAIL_BYTES) })}\n${fs.readFileSync(file, 'utf8')}`);
    await writeRewindMark(big, rewindMark(big, cut, kept));
    fs.appendFileSync(big, `${lastPrompt(old)}\n`);
    expect(keepRewindMark(big)).toBe(true);
    expect(lastOf(big)).toMatchObject({ leafUuid: kept, rewound: true });
  });

  it('a broken line among the metadata is passed over', async () => {
    const { file, kept, cut, old } = rewound();
    await writeRewindMark(file, rewindMark(file, cut, kept));
    fs.appendFileSync(file, `{"type":"last-prompt","leafUuid":"x\n${lastPrompt(old)}\n`);
    expect(keepRewindMark(file)).toBe(true);
  });
});
