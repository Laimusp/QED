import { HEARTBEAT_MS, WS_CLOSE_UNPAIRED } from '@shared/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECT_TIMEOUT_MS,
  NO_SESSION_ERROR,
  PONG_TIMEOUT_MS,
  QUICK_RETRY_MS,
  QUICK_RETRY_SECOND_MS,
  SPARE_DELAY_MS,
  STALE_HIDDEN_MS,
  SUSPECT_HIDDEN_MS,
  WsClient,
} from '../api';
import {
  BOARD_TABS,
  DEFAULT_BOARD_TAB,
  FLING_MIN,
  TouchScroller,
  WHEEL_MAX_ROWS,
  WHEEL_PAUSE_MS,
  afterOwnSize,
  bufferText,
  fitsBox,
  inInputLine,
  isFocusReport,
  isRule,
  isWindowsPath,
  keySequence,
  needsClaim,
  parseBoardTab,
  shouldClaim,
  typedBytes,
  typedDiff,
  typedRecently,
  typedText,
  wheelReports,
  type BufferLike,
  type Size,
  type WheelDir,
} from './mobile';

describe('parseBoardTab', () => {
  it('keeps the tab the browser kept', () => {
    for (const t of BOARD_TABS) expect(parseBoardTab(t)).toBe(t);
  });

  it('anything else opens the work in progress — «Отменённые» are not a tab, a damaged value is not one either', () => {
    expect(DEFAULT_BOARD_TAB).toBe('doing');
    for (const raw of [null, undefined, '', 'dropped', 'Doing', ' done', 'done ', '{"tab":"done"}']) expect(parseBoardTab(raw)).toBe('doing');
  });
});

describe('keySequence', () => {
  const normal = { applicationCursorKeysMode: false };
  const app = { applicationCursorKeysMode: true };

  it('sends what xterm.js sends for the key on a keyboard', () => {
    expect(keySequence('esc', normal)).toBe('\x1b');
    expect(keySequence('tab', normal)).toBe('\t');
    expect(keySequence('ctrl-c', normal)).toBe('\x03');
    expect(keySequence('backspace', normal)).toBe('\x7f');
    expect(keySequence('enter', normal)).toBe('\r');
    // Shift+Tab switches Claude Code's mode; PgUp / PgDn scroll its conversation by half a screen
    expect(keySequence('shift-tab', normal)).toBe('\x1b[Z');
    expect(keySequence('pgup', normal)).toBe('\x1b[5~');
    expect(keySequence('pgdn', normal)).toBe('\x1b[6~');
    expect(keySequence('pgup', app)).toBe('\x1b[5~');
  });

  it('arrows follow DECCKM: ESC [ A normally, ESC O A in the application cursor mode', () => {
    expect(['up', 'down', 'right', 'left'].map((k) => keySequence(k as 'up', normal))).toEqual(['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D']);
    expect(['up', 'down', 'right', 'left'].map((k) => keySequence(k as 'up', app))).toEqual(['\x1bOA', '\x1bOB', '\x1bOC', '\x1bOD']);
    // the mode changes nothing but the arrows
    expect(keySequence('esc', app)).toBe('\x1b');
    expect(keySequence('enter', app)).toBe('\r');
  });
});

describe('the pty size: who types, that one’s size', () => {
  const s = (cols: number, rows: number): Size => ({ cols, rows });

  it('needsClaim: another or an unknown size of the pty; never an unusable own size', () => {
    expect(needsClaim(s(45, 20), s(200, 50))).toBe(true);
    expect(needsClaim(s(45, 20), null)).toBe(true);
    expect(needsClaim(s(45, 20), s(45, 20))).toBe(false);
    expect(needsClaim(s(1, 20), s(200, 50))).toBe(false); // a dock squeezed to a sliver
    expect(needsClaim(s(45, 1), null)).toBe(false);
  });

  it('shouldClaim: typing takes it at once; a refit or a return only while the person is at the board', () => {
    const base = { opened: true, own: s(45, 20), server: s(200, 50) };
    expect(shouldClaim({ ...base, force: true, inUse: false })).toBe(true); // keys typed: always
    expect(shouldClaim({ ...base, force: false, inUse: true })).toBe(true); // keyboard opened, phone turned
    expect(shouldClaim({ ...base, force: false, inUse: false })).toBe(false); // a board reconnecting by itself
    expect(shouldClaim({ ...base, opened: false, force: true, inUse: true })).toBe(false); // never fitted: 80×24 means nothing
    expect(shouldClaim({ ...base, server: s(45, 20), force: true, inUse: true })).toBe(false); // the same size: no resize
  });

  it('fitsBox: a box under 2 rows or columns leaves the terminal its size (T-235)', () => {
    expect(fitsBox(s(174, 15))).toBe(true);
    expect(fitsBox(s(2, 2))).toBe(true);
    expect(fitsBox(s(174, 1))).toBe(false); // FitAddon's least: a sliver of a dock would cut the screen to one row
    expect(fitsBox(s(1, 15))).toBe(false);
  });

  it('afterOwnSize: a size the pty did not take marks the screen; back at the pty’s size the server’s comes again (T-235)', () => {
    const pty = s(174, 15);
    // the box shrank while nobody was at the board: xterm cut the alternate screen, Codex draws nothing for it
    const away = afterOwnSize({ own: s(174, 8), server: pty, stale: false });
    expect(away).toEqual({ stale: true, refetch: false });
    // the box grew back: the screen holds the cut layout — the server's snapshot replaces it, once
    const back = afterOwnSize({ own: s(174, 15), server: pty, stale: away.stale });
    expect(back).toEqual({ stale: false, refetch: true });
    // a sliver came and went (the size never changed for the pty): the same
    expect(afterOwnSize({ own: s(174, 15), server: pty, stale: true })).toEqual({ stale: false, refetch: true });
    // the pty's size, nothing laid out meanwhile: nothing to ask
    expect(afterOwnSize({ own: s(174, 15), server: pty, stale: false })).toEqual({ stale: false, refetch: false });
    // the pty's size unknown: left as it was
    expect(afterOwnSize({ own: s(174, 8), server: null, stale: true })).toEqual({ stale: true, refetch: false });
  });

  it('a squeeze and back, with the person away: one fresh screen, no ask while the size differs (T-235)', () => {
    // the dock's box over time; the pty keeps 174×15 (nobody at this board claims)
    const pty = s(174, 15);
    let stale = false;
    let asks = 0;
    for (const rows of [10, 6, 10, 15, 15]) {
      const next = afterOwnSize({ own: s(174, rows), server: pty, stale });
      stale = next.stale;
      if (next.refetch) asks++;
    }
    expect(asks).toBe(1);
    expect(stale).toBe(false);
  });

  it('two boards typing in turn: the size moves to the one who types, once per turn — no pulling back and forth', () => {
    // the server keeps one size and tells every board after each change (S1); a board claims only on its own input
    type Board = { own: Size; server: Size | null; sent: number };
    const pc: Board = { own: s(200, 50), server: null, sent: 0 };
    const phone: Board = { own: s(45, 20), server: null, sent: 0 };
    let pty = s(120, 30);
    const boards = [pc, phone];
    const broadcast = (): void => {
      for (const b of boards) b.server = { ...pty }; // a `session` message: noted, never answered
    };
    const type = (b: Board, keys: number): void => {
      for (let i = 0; i < keys; i++) {
        if (shouldClaim({ opened: true, force: true, inUse: true, own: b.own, server: b.server })) {
          b.sent++;
          b.server = { ...b.own };
          if (pty.cols !== b.own.cols || pty.rows !== b.own.rows) {
            pty = { ...b.own };
            broadcast();
          }
        }
      }
    };
    broadcast();
    type(pc, 10);
    expect(pty).toEqual(pc.own);
    type(phone, 10);
    expect(pty).toEqual(phone.own);
    type(pc, 3);
    type(phone, 3);
    expect(pty).toEqual(phone.own);
    // each turn moved the size exactly once, however many keys
    expect(pc.sent).toBe(2);
    expect(phone.sent).toBe(2);
    // a broadcast alone makes nobody claim
    const before = pc.sent + phone.sent;
    broadcast();
    broadcast();
    expect(pc.sent + phone.sent).toBe(before);
  });

  it('focus reports and answers to queries are not typing', () => {
    expect(isFocusReport('\x1b[I')).toBe(true);
    expect(isFocusReport('\x1b[O')).toBe(true);
    expect(isFocusReport('\x1b[A')).toBe(false);
    expect(isFocusReport('i')).toBe(false);
    expect(typedRecently(1000, 1500)).toBe(true);
    expect(typedRecently(1000, 2000)).toBe(false);
    expect(typedRecently(-Infinity, 5)).toBe(false); // never typed
    expect(typedRecently(2000, 1000)).toBe(false); // a clock going back proves nothing
  });

  it('isWindowsPath: the server is Windows when its folders are C:\\… or \\\\host\\…', () => {
    expect(isWindowsPath('C:\\Users\\dev\\qed')).toBe(true);
    expect(isWindowsPath('d:/work/repo')).toBe(true);
    expect(isWindowsPath('\\\\nas\\share\\repo')).toBe(true);
    expect(isWindowsPath('/Users/dev/qed')).toBe(false);
    expect(isWindowsPath('')).toBe(false);
    expect(isWindowsPath(null)).toBe(false);
  });
});

describe('bufferText', () => {
  const buf = (rows: Array<[string, boolean?]>): BufferLike => ({
    length: rows.length,
    getLine: (y) => {
      const r = rows[y];
      if (!r) return undefined;
      return { isWrapped: !!r[1], translateToString: (trim?: boolean) => (trim ? r[0].replace(/\s+$/, '') : r[0]) };
    },
  });

  it('joins rows the terminal wrapped back into one line, spaces at the wrap included', () => {
    const b = buf([['$ echo привет мир   '], ['first half of a long ', false], ['line that wrapped    ', true], ['ok']]);
    expect(bufferText(b)).toBe('$ echo привет мир\nfirst half of a long line that wrapped\nok');
  });

  it('drops the empty screen below the last line, keeps empty lines inside', () => {
    const b = buf([['a'], [''], ['b'], ['   '], [''], ['']]);
    expect(bufferText(b)).toBe('a\n\nb');
    expect(bufferText(buf([['   '], ['']]))).toBe('');
  });

  it('keeps the last `max` lines', () => {
    const rows: Array<[string]> = Array.from({ length: 700 }, (_, i) => [`line ${i}`]);
    const text = bufferText(buf(rows), 500);
    const lines = text.split('\n');
    expect(lines).toHaveLength(500);
    expect(lines[0]).toBe('line 200');
    expect(lines.at(-1)).toBe('line 699');
  });
});

describe('TouchScroller', () => {
  it('hands the distance out in whole rows, the remainder waits; finger up → newer lines', () => {
    const t = new TouchScroller();
    t.start(500, 0);
    expect(t.move(490, 10, 20)).toBe(0); // 10 px: half a row
    expect(t.move(470, 20, 20)).toBe(1); // 30 px in total
    expect(t.move(430, 30, 20)).toBe(2); // 70 px: 3 rows, the remainder 10
    expect(t.move(470, 40, 20)).toBe(-1); // back down 40: 30 → -1 row, remainder 10 - 40 + 20 = -10
    expect(t.move(480, 50, 20)).toBe(-1);
  });

  it('a fast release flings and slows down to a stop; a finger held still flings nothing', () => {
    const t = new TouchScroller();
    t.start(600, 0);
    for (let i = 1; i <= 5; i++) t.move(600 - i * 20, i * 16, 20); // 100 px in 80 ms
    const v = t.release(85);
    expect(v).toBeGreaterThan(FLING_MIN);
    let speed = v;
    let rows = 0;
    let frames = 0;
    while (speed && frames < 1000) {
      const r = t.fling(speed, 16, 20);
      rows += r.rows;
      expect(Math.abs(r.v)).toBeLessThan(Math.abs(speed));
      speed = r.v;
      frames++;
    }
    expect(speed).toBe(0);
    expect(rows).toBeGreaterThan(5);
    expect(frames).toBeLessThan(1000);

    const held = new TouchScroller();
    held.start(600, 0);
    held.move(500, 50, 20);
    expect(held.release(400)).toBe(0); // lifted long after the last move
  });

  it('no row height (not laid out) — nothing to scroll', () => {
    const t = new TouchScroller();
    t.start(100, 0);
    expect(t.move(0, 10, 0)).toBe(0);
  });
});

describe('typedDiff / typedBytes: the hidden field types its changes', () => {
  it('new letters go as they are; ⌫ erases one', () => {
    expect(typedBytes('', 'при')).toBe('при');
    expect(typedBytes('при', 'привет')).toBe('вет');
    expect(typedBytes('привет', 'приве')).toBe('\x7f');
    expect(typedBytes('same', 'same')).toBe('');
  });

  it('a correction of the keyboard: ⌫ back to the common start, then the rest anew', () => {
    // «превет» → «привет » on the space: the common start «пр» stays
    expect(typedDiff('превет', 'привет ')).toEqual({ erase: 4, text: 'ивет ' });
    expect(typedBytes('превет', 'привет ')).toBe('\x7f'.repeat(4) + 'ивет ');
    // voice input rewrites its phrase on the fly
    expect(typedBytes('как дила', 'как дела')).toBe('\x7f\x7f\x7fела');
    // a letter put in the middle (the keyboard moved its cursor): the tail goes again after Claude Code's cursor
    expect(typedBytes('abcdef', 'abXcdef')).toBe('\x7f'.repeat(4) + 'Xcdef');
    // everything erased
    expect(typedBytes('ёлка', '')).toBe('\x7f'.repeat(4));
  });

  it('counts characters as Claude Code erases them: a cluster with its accent or skin tone is one', () => {
    expect(typedDiff('ok 👍🏽', 'ok ')).toEqual({ erase: 1, text: '' });
    expect(typedDiff('й', '')).toEqual({ erase: 1, text: '' }); // и + a combining breve
    expect(typedDiff('a👍🏽', 'a👍🏿')).toEqual({ erase: 1, text: '👍🏿' });
  });

  it('control characters never go as keys; line breaks go as LF', () => {
    expect(typedText('a\x1b[2Jb\x03c')).toBe('a[2Jbc');
    expect(typedText('one\r\ntwo\rthree\n')).toBe('one\ntwo\nthree\n');
    expect(typedBytes('', 'x\u009by')).toBe('xy');
  });
});

describe('isRule / inInputLine: a tap on Claude Code’s input line opens the keyboard', () => {
  // the bottom of a live full-screen Claude Code (24.10, 236 columns): the input between two rules, the cursor in it
  const rule = '─'.repeat(40);
  const screen = [
    '● Беру реализацию: сначала читаю код терминала.',
    '',
    '  Read 4 files, listed 2 directories',
    '',
    `${'─'.repeat(30)} T-043 Терминал на телефоне: шрифт, прокрутка ─`,
    '❯ ',
    rule,
    '',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ];
  const line = (y: number): string => screen[y] ?? '';

  it('isRule: a line of ─ across, the session name may sit in it; a rounded frame of older versions', () => {
    expect(isRule(rule)).toBe(true);
    expect(isRule(`  ${screen[4]}  `)).toBe(true);
    expect(isRule('╭────────╮')).toBe(true);
    expect(isRule('╰────────╯')).toBe(true);
    expect(isRule('❯ ')).toBe(false);
    expect(isRule('── a word')).toBe(false);
    expect(isRule('│ ─────── │')).toBe(false);
    expect(isRule('')).toBe(false);
  });

  it('the input — between the rules around the cursor; the rules and the rest — not', () => {
    expect(inInputLine(line, 0, 8, 5, 5)).toBe(true);
    for (const row of [0, 2, 4, 6, 8]) expect(inInputLine(line, 0, 8, 5, row)).toBe(false);
  });

  it('a text of several lines: any of its rows', () => {
    const multi = [rule, '❯ first line', '  second line', '  third', rule, ''];
    const at = (y: number): string => multi[y] ?? '';
    for (const row of [1, 2, 3]) expect(inInputLine(at, 0, 5, 2, row)).toBe(true);
    expect(inInputLine(at, 0, 5, 2, 4)).toBe(false);
  });

  it('a rounded frame (older Claude Code)', () => {
    const framed = ['╭──────────╮', '│ > hello  │', '╰──────────╯'];
    expect(inInputLine((y) => framed[y] ?? '', 0, 2, 1, 1)).toBe(true);
    expect(inInputLine((y) => framed[y] ?? '', 0, 2, 1, 0)).toBe(false);
  });

  it('no rules around the cursor (a shell, the input not shown): only the cursor’s row; a cursor on a rule — nowhere', () => {
    const shell = ['$ ls', 'a b c', '$ '];
    expect(inInputLine((y) => shell[y] ?? '', 0, 2, 2, 2)).toBe(true);
    expect(inInputLine((y) => shell[y] ?? '', 0, 2, 2, 1)).toBe(false);
    expect(inInputLine(line, 0, 8, 6, 6)).toBe(false);
  });

  it('rows are absolute: the screen may start deep in the history; the cursor off the screen — nowhere', () => {
    const deep = (y: number): string => line(y - 100);
    expect(inInputLine(deep, 100, 108, 105, 105)).toBe(true);
    expect(inInputLine(deep, 100, 108, 105, 104)).toBe(false);
    expect(inInputLine(line, 0, 4, 5, 3)).toBe(false);
  });
});

describe('wheelReports: a finger turns Claude Code’s wheel row for row', () => {
  /**
   * Claude Code 2.1.309–2.1.319, the wheel with its decay curve (Windows, acceleration on): rows for a report of direction
   * `dir` at `now`. Taken from its code; the starting state as its own.
   */
  interface Wheel {
    time: number;
    dir: number;
    mult: number;
    frac: number;
    base: number;
  }
  const claude = (base: number): Wheel => ({ time: 0, dir: 0, mult: base, frac: 0, base });
  function rowsOf(h: Wheel, dir: number, now: number): number {
    const gap = now - h.time;
    const same = dir === h.dir;
    h.time = now;
    h.dir = dir;
    if (same && gap < 5) return 1;
    if (!same || gap > 500) {
      h.mult = Math.max(2, h.base);
      h.frac = 0;
    } else {
      const decay = Math.pow(0.5, gap / 150);
      h.mult = Math.min(gap >= 80 ? 3 : 36, 1 + (h.mult - 1) * decay + 7 * decay);
    }
    const t = h.mult + h.frac;
    const n = Math.floor(t);
    h.frac = t - n;
    return n;
  }
  /** Claude Code's rows for one message that arrives at `now`: its reports are read together. */
  const scrolled = (h: Wheel, dirs: WheelDir[], now: number): number => dirs.reduce((sum, d) => sum + d * rowsOf(h, d, now), 0);

  /**
   * Claude Code's conversation (2.1.319): `at` — the row of the screen's top, 0…`max` (`max` — the end, where it sticks).
   * A report counts with what the message has moved already: one that reaches the end scrolls to it (and sticks there),
   * one that reaches the start scrolls to 0 — the rest of its rows is lost.
   */
  function scroll(h: Wheel, pos: { at: number; max: number }, dirs: WheelDir[], now: number): void {
    for (const d of dirs) {
      const n = rowsOf(h, d, now);
      pos.at = d === 1 ? (pos.at + n >= pos.max ? pos.max : pos.at + n) : pos.at - n <= 0 ? 0 : pos.at - n;
    }
  }

  /** A drag in a conversation of `max` rows above the screen, from `start` (the end by default): where it ends. */
  function dragIn(base: number, max: number, rows: number[], start = max, gap = 16): number {
    const h = claude(base);
    const pos = { at: start, max };
    let last: WheelDir | 0 = 0;
    let t = 10_000;
    let lastAt = -Infinity;
    for (const r of rows) {
      t += gap;
      const dirs = wheelReports(r, last, t - lastAt);
      if (!dirs.length) continue;
      scroll(h, pos, dirs, t);
      last = dirs[dirs.length - 1];
      lastAt = t;
    }
    return pos.at;
  }

  /** A drag: moves of `rows` at the given gaps (ms); the network shifts each arrival by up to `jitter` ms, in order. */
  function drag(base: number, moves: Array<{ rows: number; gap: number }>, jitter = 0, seed = 7): { asked: number; got: number } {
    const h = claude(base);
    let rnd = seed;
    const random = (): number => {
      rnd = (rnd * 1103515245 + 12345) % 2147483648;
      return rnd / 2147483648;
    };
    let sent = 10_000;
    let arrived = 0;
    let last: WheelDir | 0 = 0;
    let lastAt = -Infinity;
    let asked = 0;
    let got = 0;
    for (const m of moves) {
      sent += m.gap;
      const dirs = wheelReports(m.rows, last, sent - lastAt);
      if (!dirs.length) continue;
      arrived = Math.max(arrived, sent + random() * jitter); // TCP keeps the order
      asked += m.rows;
      got += scrolled(h, dirs, arrived);
      last = dirs[dirs.length - 1];
      lastAt = sent;
    }
    return { asked, got };
  }

  it('one report per row would race far ahead of the finger: Claude Code speeds up', () => {
    const h = claude(5);
    let got = 0;
    for (let i = 0; i < 20; i++) got += scrolled(h, [1], 10_000 + i * 16); // a row every frame
    expect(got).toBeGreaterThan(20 * 10);
  });

  it('exactly the rows of the finger, whatever the gaps and the speed setting', () => {
    const gaps = [16, 16, 8, 33, 16, 90, 250, 16, 3, 16, 40, 16, 16, 120, 16];
    const moves = gaps.map((gap, i) => ({ rows: 1 + (i % 3), gap }));
    for (const base of [1, 3, 5, 20]) {
      const r = drag(base, moves);
      expect(r.got).toBe(r.asked);
    }
    // and back up the same way
    const up = drag(5, moves.map((m) => ({ ...m, rows: -m.rows })));
    expect(up.got).toBe(up.asked);
  });

  it('the network shifting the arrivals changes nothing', () => {
    const moves = Array.from({ length: 60 }, (_, i) => ({ rows: 1 + (i % 4), gap: 16 }));
    for (const seed of [1, 2, 3, 42]) {
      const r = drag(5, moves, 120, seed);
      expect(r.got).toBe(r.asked);
    }
  });

  it('a new drag the other way after a pause is exact too', () => {
    const moves = [
      { rows: 3, gap: 16 },
      { rows: 2, gap: 16 },
      { rows: -2, gap: WHEEL_PAUSE_MS },
      { rows: -1, gap: 16 },
    ];
    const r = drag(5, moves);
    expect(r.got).toBe(r.asked);
  });

  it('the finger turning right away and back and forth: exact, no overshoot (T-208)', () => {
    for (const base of [3, 5, 20]) {
      const zigzag = [3, -2, -1, 1, 1, -3, 2, -1, 1, -1, -2, 4].map((rows) => ({ rows, gap: 16 }));
      const r = drag(base, zigzag);
      expect(r.got).toBe(r.asked);
    }
  });

  it('a drag from the end of the conversation goes row for row: no jump, no sticking to the end (T-208)', () => {
    for (const base of [3, 5, 20]) {
      // a finger held, then pulled down slowly: a row a message, older
      expect(dragIn(base, 200, Array(12).fill(-1), 200, 70)).toBe(188);
      // down, then back up to the end and past it
      expect(dragIn(base, 200, [-1, -1, -1, 1, 1, 1, 1, 1], 200, 70)).toBe(200);
      // a few rows over the end, then down
      expect(dragIn(base, 200, [-1, -1], 198)).toBe(196);
    }
  });

  it('at the start of the conversation the turn back leaves T rows above the screen: the banner', () => {
    expect(dragIn(5, 200, Array(10).fill(-1), 3)).toBe(5);
    expect(dragIn(3, 200, Array(10).fill(-1), 3)).toBe(3);
    // and from there down again row for row
    expect(dragIn(5, 200, [-1, -1, 1, 1, 1], 5)).toBe(8);
  });

  it('a message: a turn older, the rows, a turn newer (older) / two turns, the rows (newer); at most WHEEL_MAX_ROWS rows', () => {
    expect(wheelReports(-2, 1, 16)).toEqual([-1, -1, -1, 1]);
    expect(wheelReports(-2, 0, Infinity)).toEqual([-1, -1, -1, 1]);
    expect(wheelReports(2, 0, Infinity)).toEqual([-1, 1, 1, 1]);
    expect(wheelReports(2, 1, 16)).toEqual([-1, 1, 1, 1]);
    // Claude Code turned older last (no message of this kind leaves it): a turn newer first
    expect(wheelReports(-1, -1, 16)).toEqual([1, -1, -1]);
    expect(wheelReports(-1, -1, WHEEL_PAUSE_MS)).toEqual([-1, -1, 1]);
    expect(wheelReports(0, 1, 16)).toEqual([]);
    expect(wheelReports(0.7, 1, 16)).toEqual([]);
    expect(wheelReports(1000, 1, 16)).toHaveLength(WHEEL_MAX_ROWS + 2);
    expect(wheelReports(-1000, 1, 16)).toHaveLength(WHEEL_MAX_ROWS + 2);
  });
});

// ---------- WsClient: heartbeat, presence, unpaired ------------------------------------------------------------------

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string): void {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
  }
  /** A dead connection: the browser reports nothing for a long time — the test fires `onclose` itself if needed. */
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: object): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  types(): string[] {
    return this.sent.map((s) => (JSON.parse(s) as { type: string }).type);
  }
  last(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1]) as Record<string, unknown>;
  }
}

describe('WsClient', () => {
  let client: WsClient;
  const sockets = (): FakeSocket[] => FakeSocket.all;
  const current = (): FakeSocket => FakeSocket.all[FakeSocket.all.length - 1];

  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.all = [];
    client = new WsClient('ws://qed.test/ws', (u) => new FakeSocket(u) as unknown as WebSocket);
  });
  afterEach(() => {
    client.close();
    vi.useRealTimers();
  });

  it('says presence on open and pings every HEARTBEAT_MS while visible; an answer keeps the connection', () => {
    client.connect();
    current().open();
    expect(current().sent.map((s) => JSON.parse(s))).toEqual([{ type: 'presence', visible: true, focused: true, client: 'device' }]);
    vi.advanceTimersByTime(HEARTBEAT_MS);
    expect(current().types()).toEqual(['presence', 'ping']);
    current().receive({ type: 'pong' });
    vi.advanceTimersByTime(PONG_TIMEOUT_MS + 1);
    expect(sockets()).toHaveLength(1); // alive: no reconnect
    vi.advanceTimersByTime(HEARTBEAT_MS - PONG_TIMEOUT_MS - 1); // the next beat
    expect(current().types()).toEqual(['presence', 'ping', 'ping']);
    expect(sockets()).toHaveLength(1);
  });

  it('a ping without an answer: the socket that says «open» is dropped and a new one opens at once', () => {
    const onClose = vi.fn();
    const onOpen = vi.fn();
    client.handlers = { onClose, onOpen };
    client.connect();
    const first = current();
    first.open();
    client.wake(); // the phone is back from the pocket
    expect(first.types()).toEqual(['presence', 'ping']);
    vi.advanceTimersByTime(PONG_TIMEOUT_MS - 1);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(first.closed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(client.status).toBe('connecting');
    expect(sockets()).toHaveLength(2); // no reconnect pause
    current().open();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(client.status).toBe('open');
    // the old socket's late close changes nothing
    first.serverClose();
    expect(client.status).toBe('open');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('any message answers the ping (terminal output under way)', () => {
    client.connect();
    current().open();
    client.wake();
    vi.advanceTimersByTime(PONG_TIMEOUT_MS - 100);
    current().receive({ type: 'term', session: 's1', data: '' });
    vi.advanceTimersByTime(PONG_TIMEOUT_MS * 3);
    expect(sockets()).toHaveLength(1);
  });

  it('a server from before ping: its «no session» error is the answer and shows no notice', () => {
    const onServer = vi.fn();
    client.handlers = { onServer };
    client.connect();
    current().open();
    client.wake();
    current().receive({ type: 'error', message: NO_SESSION_ERROR });
    vi.advanceTimersByTime(PONG_TIMEOUT_MS * 2);
    expect(sockets()).toHaveLength(1);
    expect(onServer).not.toHaveBeenCalled();
    // any other error still reaches the board
    current().receive({ type: 'error', message: 'сессия не принимает ввод' });
    expect(onServer).toHaveBeenCalledTimes(1);
    // and a pong is not a server message for the store
    current().receive({ type: 'pong' });
    expect(onServer).toHaveBeenCalledTimes(1);
  });

  it('hidden: presence false and no pings; visible again: presence true and a ping at once', () => {
    client.connect();
    const first = current();
    first.open();
    client.setVisible(false);
    expect(first.last()).toEqual({ type: 'presence', visible: false, focused: false, client: 'device' });
    vi.advanceTimersByTime(HEARTBEAT_MS * 4);
    expect(first.types()).toEqual(['presence', 'presence']);
    client.setVisible(true);
    expect(first.types()).toEqual(['presence', 'presence', 'presence', 'ping']);
    expect(first.sent.map((s) => JSON.parse(s))[2]).toEqual({ type: 'presence', visible: true, focused: true, client: 'device' });
  });

  it('T-316: setFocused and noteTrustedActivity throttle pulses while visible and stay silent while hidden', () => {
    client.connect();
    const first = current();
    first.open();
    // Initial open sends presence
    expect(first.sent).toHaveLength(1);

    // Focus blur & regain while visible
    client.setFocused(false);
    expect(first.last()).toEqual({ type: 'presence', visible: true, focused: false, client: 'device' });
    client.setFocused(true);
    expect(first.last()).toEqual({ type: 'presence', visible: true, focused: true, client: 'device' });

    // Trusted activity pulse is throttled
    const beforePulse = first.sent.length;
    client.noteTrustedActivity();
    expect(first.sent).toHaveLength(beforePulse + 1);
    expect(first.last()).toEqual({ type: 'presence', visible: true, focused: true, client: 'device', active: true });
    client.noteTrustedActivity();
    expect(first.sent).toHaveLength(beforePulse + 1);
    vi.advanceTimersByTime(15_000);
    client.noteTrustedActivity();
    expect(first.sent).toHaveLength(beforePulse + 2);

    // Hidden: trusted activity and focus changes send zero frames (preserves quiet hidden mobile parking)
    client.setVisible(false);
    const hiddenMark = first.sent.length;
    vi.advanceTimersByTime(30_000);
    client.noteTrustedActivity();
    client.setFocused(true);
    expect(first.sent).toHaveLength(hiddenMark);
  });

  // ---------- T-227: back after a while hidden ----------

  /** The page is hidden `ms`, then looked at again; returns the socket it came back with. */
  const away = (ms: number): FakeSocket => {
    const first = current();
    client.setVisible(false);
    vi.advanceTimersByTime(ms);
    client.setVisible(true);
    return first;
  };

  it('T-227 / T-282: back after SUSPECT_HIDDEN_MS, live socket answers before SPARE_DELAY_MS → zero wasted spare handshakes', () => {
    const onWake = vi.fn();
    const onOpen = vi.fn();
    client.handlers = { onWake, onOpen };
    client.connect();
    current().open();
    const first = away(SUSPECT_HIDDEN_MS);
    expect(sockets()).toHaveLength(1); // spare waits SPARE_DELAY_MS so healthy sockets answer without a wasted TLS handshake
    expect(first.types().slice(-1)).toEqual(['ping']);
    vi.advanceTimersByTime(120);
    first.receive({ type: 'pong' });
    expect(onWake).toHaveBeenCalledTimes(1);
    expect(onWake.mock.calls[0][0]).toBe(120);
    expect(onWake.mock.calls[0][1]).toBe(`hidden ${SUSPECT_HIDDEN_MS / 1000}s socket open pong`);
    vi.advanceTimersByTime(PONG_TIMEOUT_MS * 2);
    expect(sockets()).toHaveLength(1);
    expect(client.send({ type: 'input', session: 's1', data: 'x' })).toBe(true);
    expect(first.last()).toEqual({ type: 'input', session: 's1', data: 'x' });
  });

  it('T-227 / T-282: live socket answers after SPARE_DELAY_MS → spare drops before opening', () => {
    const onWake = vi.fn();
    const onOpen = vi.fn();
    client.handlers = { onWake, onOpen };
    client.connect();
    current().open();
    const first = away(SUSPECT_HIDDEN_MS);
    vi.advanceTimersByTime(SPARE_DELAY_MS);
    expect(sockets()).toHaveLength(2);
    const spare = current();
    vi.advanceTimersByTime(120);
    first.receive({ type: 'pong' });
    expect(spare.closed).toBe(true);
    expect(onWake).toHaveBeenCalledWith(SPARE_DELAY_MS + 120, `hidden ${SUSPECT_HIDDEN_MS / 1000}s socket open pong`);
    spare.open();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('T-227 / T-282: the old socket is dead though it says «open»: the spare opens after SPARE_DELAY_MS (or at once past STALE_HIDDEN_MS) and finishes wake on state or state-sync', () => {
    const onWake = vi.fn();
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const onStateSync = vi.fn();
    client.handlers = { onWake, onOpen, onClose, onStateSync };
    client.connect();
    current().open();
    const first = away(5 * 60_000);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(SPARE_DELAY_MS);
    expect(sockets()).toHaveLength(2);
    const spare = current();
    vi.advanceTimersByTime(300);
    spare.open();
    expect(first.closed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(client.status).toBe('open');
    expect(spare.types()).toEqual(['presence']);
    expect(spare.last()).toEqual({ type: 'presence', visible: true, focused: true, client: 'device' });
    // the board has the server's word when state-sync (or state) arrives on the new connection
    vi.advanceTimersByTime(100);
    expect(onWake).not.toHaveBeenCalled();
    spare.receive({ type: 'state-sync', seq: 42 });
    expect(onStateSync).toHaveBeenCalledWith(42);
    expect(onWake).toHaveBeenCalledWith(SPARE_DELAY_MS + 400, 'hidden 300s socket open spare');
    // no ping deadline of the old one drops the new one; the old one's late close changes nothing
    vi.advanceTimersByTime(PONG_TIMEOUT_MS * 2);
    first.serverClose();
    expect(sockets()).toHaveLength(2);
    expect(client.status).toBe('open');
    expect(onClose).toHaveBeenCalledTimes(1);

    // Past STALE_HIDDEN_MS (server reclaimed parked socket): spare opens immediately at T=0
    away(STALE_HIDDEN_MS);
    expect(sockets()).toHaveLength(3);
  });

  it('T-227 / T-282: the old socket closes right after the return: pending spare is cancelled and one reconnect opens at once', () => {
    const onOpen = vi.fn();
    client.handlers = { onOpen };
    client.connect();
    current().open();
    const first = away(60_000);
    expect(sockets()).toHaveLength(1);
    first.serverClose(1006);
    vi.advanceTimersByTime(0);
    expect(sockets()).toHaveLength(2);
    expect(client.status).toBe('connecting');
    // delayed spare timer does not spawn a third socket
    vi.advanceTimersByTime(SPARE_DELAY_MS);
    expect(sockets()).toHaveLength(2);
    current().open();
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(client.status).toBe('open');
  });

  it('T-227: the old socket gives no answer and the spare is still on its way: the spare becomes the connection', () => {
    client.connect();
    current().open();
    const first = away(60_000);
    vi.advanceTimersByTime(SPARE_DELAY_MS);
    const spare = current();
    vi.advanceTimersByTime(PONG_TIMEOUT_MS - SPARE_DELAY_MS);
    expect(first.closed).toBe(true);
    expect(sockets()).toHaveLength(2);
    spare.open();
    expect(client.status).toBe('open');
  });

  it('T-282: tracks stateSeq across state/deltas/pong and sends ?since=&repo= on reconnect; allows second quick retry if first fails before open', () => {
    client.connect();
    const s1 = current();
    s1.open();
    s1.receive({ type: 'state', seq: 100, state: { repo: { root: '/r/qed' } } });
    s1.receive({ type: 'task-removed', id: 'T-1' }); // seq → 101
    s1.receive({ type: 'pong', seq: 105 }); // exact cursor from server
    away(1000);
    s1.serverClose(1006);
    vi.advanceTimersByTime(0);
    expect(sockets()).toHaveLength(2);
    expect(current().url).toBe('ws://qed.test/ws?since=105&repo=%2Fr%2Fqed');
    // First quick retry fails before open (Android resume network bounce): second quick retry runs in QUICK_RETRY_SECOND_MS
    current().serverClose(1006);
    vi.advanceTimersByTime(QUICK_RETRY_SECOND_MS - 1);
    expect(sockets()).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets()).toHaveLength(3);
  });

  it('T-227: back after a short while: only the ping; a close soon after reconnects without the pause, once', () => {
    client.connect();
    current().open();
    away(SUSPECT_HIDDEN_MS - 1000);
    expect(sockets()).toHaveLength(1);
    current().serverClose(1006);
    vi.advanceTimersByTime(0);
    expect(sockets()).toHaveLength(2);
    // the next close keeps the pause
    current().open();
    current().serverClose(1006);
    vi.advanceTimersByTime(0);
    expect(sockets()).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(3);
  });

  it('T-227: a close long after the return keeps the pause', () => {
    client.connect();
    current().open();
    away(1000);
    current().receive({ type: 'pong' });
    vi.advanceTimersByTime(QUICK_RETRY_MS);
    current().serverClose(1006);
    vi.advanceTimersByTime(0);
    expect(sockets()).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(2);
  });

  it('T-227: hidden again before the server spoke: no journal line', () => {
    const onWake = vi.fn();
    client.handlers = { onWake };
    client.connect();
    current().open();
    const first = away(60_000);
    client.setVisible(false);
    first.receive({ type: 'pong' });
    expect(onWake).not.toHaveBeenCalled();
  });

  it('T-227: wake(true) — unfrozen, a new network — opens the spare too; one at a time', () => {
    client.connect();
    current().open();
    client.wake(true);
    expect(sockets()).toHaveLength(2);
    client.wake(true);
    expect(sockets()).toHaveLength(2);
  });

  it('going hidden right after a ping does not count the frozen time as silence', () => {
    client.connect();
    current().open();
    client.wake();
    client.setVisible(false); // the deadline goes with the page
    vi.advanceTimersByTime(PONG_TIMEOUT_MS * 10);
    expect(sockets()).toHaveLength(1);
  });

  it('a pong timer that fires late (the page was frozen) asks again instead of dropping', () => {
    client.connect();
    current().open();
    client.wake();
    // the page froze: the clock moves on, timers do not run
    vi.setSystemTime(Date.now() + 60_000);
    vi.advanceTimersByTime(PONG_TIMEOUT_MS);
    expect(sockets()).toHaveLength(1);
    expect(current().types()).toEqual(['presence', 'ping', 'ping']);
    vi.advanceTimersByTime(PONG_TIMEOUT_MS);
    expect(sockets()).toHaveLength(2); // the second ping got no answer either: now it is dead
  });

  it('wake while closed connects now, without waiting for the reconnect pause', () => {
    client.connect();
    current().serverClose(1006); // server gone: a pause starts
    expect(sockets()).toHaveLength(1);
    client.wake();
    expect(sockets()).toHaveLength(2);
    // no second socket when the pause would have ended
    vi.advanceTimersByTime(10_000);
    expect(sockets()).toHaveLength(2);
  });

  it('wake with a socket already closed but its close not delivered (a frozen page): a new one at once', () => {
    const onClose = vi.fn();
    client.handlers = { onClose };
    client.connect();
    const first = current();
    first.open();
    first.readyState = 3; // closed underneath, the event still queued
    client.wake();
    expect(sockets()).toHaveLength(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    first.serverClose(1006); // the late event changes nothing
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(client.status).toBe('connecting');
  });

  it('closed with WS_CLOSE_UNPAIRED: tells the board and never knocks again', () => {
    const calls: string[] = [];
    const onUnpaired = vi.fn(() => calls.push('unpaired'));
    const onClose = vi.fn(() => calls.push('close'));
    client.connect();
    current().open();
    // handlers are read at the moment of the event: the device client appends its own after boot (Object.assign / a guard)
    client.handlers = { onClose };
    Object.assign(client.handlers, { onUnpaired });
    current().serverClose(WS_CLOSE_UNPAIRED);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onUnpaired).toHaveBeenCalledTimes(1);
    // the pairing screen first: a guard on onClose that re-asks /api/me finds it shown
    expect(calls).toEqual(['unpaired', 'close']);
    expect(client.status).toBe('closed');
    vi.advanceTimersByTime(60_000);
    client.wake();
    expect(sockets()).toHaveLength(1);
    // a new pairing reloads the page; connect() would start again anyway
    client.connect();
    expect(sockets()).toHaveLength(2);
  });

  it('an ordinary close reconnects after a pause and does not call onUnpaired', () => {
    const onUnpaired = vi.fn();
    client.handlers = { onUnpaired };
    client.connect();
    current().open();
    current().serverClose(1001);
    expect(onUnpaired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(2);
  });

  it('a connect that hangs is given up and tried again', () => {
    client.connect();
    expect(client.status).toBe('connecting');
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(sockets()[0].closed).toBe(true);
    expect(client.status).toBe('closed');
    vi.advanceTimersByTime(1000);
    expect(sockets()).toHaveLength(2);
  });

  it('send: false while not open, true once open', () => {
    expect(client.send({ type: 'input', session: 's1', data: 'x' })).toBe(false);
    client.connect();
    expect(client.send({ type: 'input', session: 's1', data: 'x' })).toBe(false);
    current().open();
    expect(client.send({ type: 'input', session: 's1', data: 'x' })).toBe(true);
    expect(current().last()).toEqual({ type: 'input', session: 's1', data: 'x' });
  });
});
