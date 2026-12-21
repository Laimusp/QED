import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import graphemesPkg from '@xterm/addon-unicode-graphemes';
import headlessPkg from '@xterm/headless';
import type { ITerminalAddon, Terminal as HeadlessTerminal } from '@xterm/headless';
import { SNAPSHOT_SCROLLBACK_LINES, TerminalMirror } from './mirror.js';

const { Terminal } = headlessPkg;
const { UnicodeGraphemesAddon } = graphemesPkg;

/** A browser terminal stand-in: what the UI does with term-scrollback (CAN + RIS in the stream, then the snapshot). */
async function restore(text: string, cols: number, rows: number): Promise<HeadlessTerminal> {
  const t = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  // the browser terminal's cell widths (ui/src/terminals.ts)
  t.loadAddon(new UnicodeGraphemesAddon() as unknown as ITerminalAddon);
  await new Promise<void>((r) => t.write('\x18\x1bc' + text, r));
  return t;
}

/** Every visible cell with its colours and boldness — what a leaked pen would change. */
function cells(t: HeadlessTerminal): string[] {
  const b = t.buffer.active;
  const out: string[] = [];
  for (let y = 0; y < t.rows; y++) {
    const line = b.getLine(b.baseY + y);
    for (let x = 0; x < t.cols; x++) {
      const c = line?.getCell(x);
      out.push(c ? `${y}:${x} ${c.getChars() || '·'} fg${c.getFgColorMode()}/${c.getFgColor()} bg${c.getBgColorMode()}/${c.getBgColor()} b${c.isBold()}` : `${y}:${x} -`);
    }
  }
  return out;
}

async function feed(t: HeadlessTerminal | TerminalMirror, data: string): Promise<void> {
  if (t instanceof TerminalMirror) {
    t.write(Buffer.from(data, 'utf8'));
    return;
  }
  await new Promise<void>((r) => t.write(data, r));
}

function screen(t: HeadlessTerminal): string[] {
  const b = t.buffer.active;
  const out: string[] = [];
  for (let y = 0; y < t.rows; y++) out.push(b.getLine(b.baseY + y)?.translateToString(true) ?? '');
  return out;
}

function internals(t: HeadlessTerminal): { encoding?: string; cursorHidden?: boolean } {
  const core = (t as unknown as { _core: { coreMouseService: { activeEncoding: string }; coreService: { isCursorHidden: boolean } } })._core;
  return { encoding: core.coreMouseService.activeEncoding, cursorHidden: core.coreService.isCursorHidden };
}

/** What Claude Code's fullscreen mode sets up (raw output captured under ConPTY), then a frame. */
const CLAUDE_START = '\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[2J\x1b[H\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?25l';
const FRAME = '\x1b[1;1H\x1b[38;2;215;119;87m✻\x1b[m Thinking…\x1b[30;1H──────\x1b[31;1H❯ привет\x1b[33;3H\x1b[31m⏵⏵ bypass permissions on\x1b[m';

describe('TerminalMirror', () => {
  it('a snapshot rebuilds the screen, the alternate buffer, the modes and the cursor that the raw tail would lose', async () => {
    const m = new TerminalMirror(120, 35);
    // history in the normal buffer, then Claude's fullscreen frame — the modes were set once, long before
    for (let i = 0; i < 60; i++) await feed(m, `строка ${i}\r\n`);
    await feed(m, CLAUDE_START + FRAME);
    const snap = await m.snapshot();
    expect(snap).not.toBeNull();
    expect([snap!.cols, snap!.rows]).toEqual([120, 35]);
    const t = await restore(snap!.text, 120, 35);
    const ref = new Terminal({ cols: 120, rows: 35, scrollback: 5000, allowProposedApi: true });
    for (let i = 0; i < 60; i++) await feed(ref, `строка ${i}\r\n`);
    await feed(ref, CLAUDE_START + FRAME);
    expect(t.buffer.active.type).toBe('alternate');
    expect(screen(t)).toEqual(screen(ref));
    expect(screen(t)[32]).toContain('⏵⏵ bypass permissions on');
    expect(t.modes).toMatchObject({ bracketedPasteMode: true, sendFocusMode: true, mouseTrackingMode: 'any' });
    // SerializeAddon itself leaves these two out — the mirror adds them
    expect(internals(t)).toEqual({ encoding: 'SGR', cursorHidden: true });
    expect([t.buffer.active.cursorX, t.buffer.active.cursorY]).toEqual([ref.buffer.active.cursorX, ref.buffer.active.cursorY]);
    // the normal buffer keeps its history under the alternate screen
    const normal = t.buffer.normal;
    const lines: string[] = [];
    for (let y = 0; y < normal.length; y++) lines.push(normal.getLine(y)?.translateToString(true) ?? '');
    expect(lines.join('\n')).toContain('строка 0');
    expect(lines.join('\n')).toContain('строка 59');
    m.dispose();
  });

  it('the pen left set by the last frame does not leak into the alternate screen, nor back into the normal one', async () => {
    // ConPTY often ends a chunk with the pen still set (bold on a coloured background here)
    const stream = 'история\r\n' + CLAUDE_START + FRAME + '\x1b[3;1Hпусто дальше\x1b[1;48;5;22m';
    const m = new TerminalMirror(40, 35);
    const ref = new Terminal({ cols: 40, rows: 35, scrollback: 100, allowProposedApi: true });
    await feed(m, stream);
    await feed(ref, stream);
    const t = await restore((await m.snapshot())!.text, 40, 35);
    expect(cells(t)).toEqual(cells(ref));
    // Claude leaves the fullscreen mode (/exit): the normal screen comes back as it was
    for (const term of [t, ref]) await feed(term, '\x1b[?1049lпосле');
    expect(cells(t)).toEqual(cells(ref));
    m.dispose();
  });

  it('counts cells as ConPTY does: its redraw of a line with ✅ or ⚠️ lands on the letters it meant', async () => {
    // Recorded from the in-box ConPTY (Windows 26100): two lines, then their redraw — the cursor goes to an absolute
    // column past the emoji and skips unchanged cells (CUF). ConPTY gives ✅ and ⚠️ two cells
    const stream =
      '\x1b[1;1H● ✅ Проверено: всё влито, пересобрано и проверено на тестовом порту 4243.' +
      '\x1b[3;1H⚠️ Не проверено: телефон, доска на 4242, живой сервер и вход.' +
      '\x1b[1;6HВсё влит\x1b[1C и пересобрано. Новая д\x1b[1Cска уже \x1b[1Cаб\x1b[1Cтает на живом сервере.  ' +
      '\x1b[3;4HПроверено \x1b[1Cа ПК; телефон ждёт перезапуска сервера и входа';
    const want = [
      '● ✅ Всё влито и пересобрано. Новая доска уже работает на живом сервере.',
      '',
      '⚠️ Проверено на ПК; телефон ждёт перезапуска сервера и входа.',
    ];
    const m = new TerminalMirror(100, 5);
    await feed(m, stream);
    // ConPTY clears the tail of the old line with spaces
    const lines = (term: HeadlessTerminal): string[] => screen(term).slice(0, 3).map((l) => l.trimEnd());
    const t = await restore((await m.snapshot())!.text, 100, 5);
    expect(lines(t)).toEqual(want);
    // xterm's own count (Unicode 6, one cell each) lays the same output out as «● ✅ ПВсё влит: и пересобрано. Новая д ска…»
    const plain = new Terminal({ cols: 100, rows: 5, allowProposedApi: true });
    await feed(plain, stream);
    expect(lines(plain)[0]).not.toBe(want[0]);
    expect(lines(plain)[2]).not.toBe(want[2]);
    m.dispose();
  });

  it('parses with the xterm.js version of the browser terminal (another version may lay the screen out differently)', () => {
    const require = createRequire(import.meta.url);
    expect(require('@xterm/headless/package.json').version).toBe(require('@xterm/xterm/package.json').version);
  });

  it('covers what was written before the call, not after it', async () => {
    const m = new TerminalMirror(40, 5);
    m.write(Buffer.from('раньше'));
    const pending = m.snapshot();
    m.write(Buffer.from('\r\nпозже'));
    const snap = (await pending)!.text;
    expect(snap).toContain('раньше');
    expect(snap).not.toContain('позже');
    m.dispose();
  });

  it('applies a resize at its place in the stream (output before it was laid out for the old width)', async () => {
    const m = new TerminalMirror(20, 5);
    const ref = new Terminal({ cols: 20, rows: 5, scrollback: 100, allowProposedApi: true });
    await feed(ref, 'abcdefghijklmnopqrstuvwxyz');
    m.write(Buffer.from('abcdefghijklmnopqrstuvwxyz'));
    m.resize(10, 5);
    ref.resize(10, 5);
    await feed(ref, '\r\n0123456789AB');
    m.write(Buffer.from('\r\n0123456789AB'));
    const snap = (await m.snapshot())!;
    expect([snap.cols, snap.rows]).toEqual([10, 5]);
    const t = await restore(snap.text, 10, 5);
    expect(screen(t)).toEqual(screen(ref));
    m.dispose();
  });

  it('history is capped to SNAPSHOT_SCROLLBACK_LINES', async () => {
    const m = new TerminalMirror(30, 5);
    let s = '';
    for (let i = 0; i < SNAPSHOT_SCROLLBACK_LINES + 200; i++) s += `L${i}\r\n`;
    m.write(Buffer.from(s));
    const snap = (await m.snapshot())!.text;
    expect(snap).toContain(`L${SNAPSHOT_SCROLLBACK_LINES + 199}`);
    expect(snap).not.toContain('L5\r\n');
    m.dispose();
  });

  it('dispose answers a waiting snapshot with null, later snapshots too', async () => {
    const m = new TerminalMirror(30, 5);
    m.write(Buffer.from('x'.repeat(100_000)));
    const pending = m.snapshot();
    m.dispose();
    expect(await pending).toBeNull();
    expect(await m.snapshot()).toBeNull();
    expect(await m.screen()).toBeNull();
    expect(m.failed).toBe(true);
  });

  it('screen(): the visible lines as text after all written so far — the alternate screen of a full-screen program, scrolled history aside (T-078)', async () => {
    const m = new TerminalMirror(40, 4);
    m.write(Buffer.from('старая строка 1\r\nстарая 2\r\nстарая 3\r\nстарая 4\r\nстарая 5\r\n'));
    expect(await m.screen()).toEqual(['старая 3', 'старая 4', 'старая 5', '']);
    // Claude Code's full-screen interface: the alternate screen, its rewind window drawn where the input was
    m.write(Buffer.from('\x1b[?1049h\x1b[H ▔▔▔▔\r\n Rewind\r\n\x1b[1m ❯ ответь одним словом: два\x1b[0m   \r\n Enter to continue'));
    expect(await m.screen()).toEqual([' ▔▔▔▔', ' Rewind', ' ❯ ответь одним словом: два', ' Enter to continue']);
    m.write(Buffer.from('\x1b[?1049l'));
    expect((await m.screen())?.[2]).toBe('старая 5');
    m.dispose();
  });
});
