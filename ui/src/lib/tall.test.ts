import { describe, expect, it } from 'vitest';
import { BOTTOM_ROWS, PANEL_AGENTS, inputFrameShown, isFrameRule, tallRows } from './tall';

/**
 * Screens of the real Claude Code (2.1.309–2.1.310, analysis T-042): a header `# name cols=N rows=N …`, then `NN|row`
 * — what xterm's `translateToString(true)` gave for each row, written spaces and U+00A0 kept.
 */
const SCREENS = import.meta.glob<string>('../../../fixtures/screens/*.txt', { query: '?raw', import: 'default', eager: true });

function screen(name: string): { lines: string[]; cols: number } {
  const text = Object.entries(SCREENS).find(([p]) => p.endsWith(`/${name}.txt`))?.[1];
  if (text === undefined) throw new Error(`${name}: no such screen in fixtures/screens`);
  const all = text.split(/\r?\n/);
  const m = /cols=(\d+) rows=(\d+)/.exec(all[0]);
  if (!m) throw new Error(`${name}: no header`);
  const lines = all.slice(1).flatMap((l) => (/^\d+\|/.test(l) ? [l.slice(l.indexOf('|') + 1)] : []));
  expect(lines, name).toHaveLength(Number(m[2]));
  return { lines, cols: Number(m[1]) };
}

/** What Claude Code gives its bottom (input, «bypass permissions on», the agents panel) on a pty of `rows` rows. */
const bottomOf = (rows: number): number => Math.floor(rows / 2);

describe('tallRows: P = min(2R, max(R, 2·(9 + min(N, 5) + [N > 5])))', () => {
  it('no agents, or a box of under 2 rows: the rows on view', () => {
    for (const r of [2, 11, 30]) expect(tallRows(r, 0)).toBe(r);
    expect(tallRows(1, 3)).toBe(1);
    expect(tallRows(11, -1)).toBe(11);
    expect(tallRows(11, Number.NaN)).toBe(11);
    // a session on Codex (T-229) never has Claude Code's agents panel: no rows are told, the pty keeps the box's rows
    expect(tallRows(11, undefined as unknown as number)).toBe(11);
  });

  it('the board’s dock by default (280 px = 11 rows): 1 agent — 20, 2 and 3 — 22', () => {
    expect(tallRows(11, 1)).toBe(20);
    expect(tallRows(11, 2)).toBe(22);
    expect(tallRows(11, 3)).toBe(22);
  });

  it('the bottom Claude Code gets fits on view; with 1–3 agents it holds the panel (8 + N rows)', () => {
    for (let r = 2; r <= 60; r++)
      for (let n = 1; n <= 8; n++) {
        const p = tallRows(r, n);
        expect(p, `${r}/${n}`).toBeGreaterThanOrEqual(r);
        expect(p, `${r}/${n}`).toBeLessThanOrEqual(2 * r);
        expect(bottomOf(p), `${r}/${n}`).toBeLessThanOrEqual(r);
      }
    // 280 px and 1–3 agents: input frame, status line, «bypass permissions on», «● main» and every agent (8 + N)
    for (let n = 1; n <= 3; n++) expect(bottomOf(tallRows(11, n))).toBeGreaterThanOrEqual(BOTTOM_ROWS - 1 + n);
  });

  it('enough rows on view already: no taller pty (a tall dock, the phone’s full screen)', () => {
    expect(tallRows(20, 1)).toBe(20);
    expect(tallRows(30, 5)).toBe(30);
    expect(tallRows(40, 12)).toBe(40);
  });

  it('more agents than the panel lists: one row «↓ N more» on top of five', () => {
    expect(PANEL_AGENTS).toBe(5);
    expect(tallRows(20, 5)).toBe(28);
    expect(tallRows(20, 6)).toBe(30);
    expect(tallRows(20, 9)).toBe(30);
  });
});

describe('inputFrameShown: Claude Code’s own input at the bottom, or a dialog in its place', () => {
  it('real plain screens: the input is there — with agents, cut short, in the agent’s view, two lines, at start', () => {
    // c200r22: 1 agent, all on view; c200r12 / r11 / r08: too few rows, the panel and the footer cut, the frame not;
    // big6-enter: the agent's view (its task in the top rule, «❯ Message @general-purpose…»); ml-c080r24: two lines;
    // boot1: Claude Code at start, its effort note at the right end of the row over the frame
    for (const name of ['c200r22', 'c200r12', 'c200r11', 'c200r08', 'big6-enter', 'ml-c080r24', 'boot1']) {
      const s = screen(name);
      expect(inputFrameShown(s.lines, s.cols), name).toBe(true);
    }
  });

  it('real dialogs: a question of Claude, /config, /model, /tasks, «Background this session?» — no', () => {
    for (const name of ['d-ask-r24', 'd-config-r24', 'a-model-r24b', 'a-tasks-r24b', 'big1-left']) {
      const s = screen(name);
      expect(inputFrameShown(s.lines, s.cols), name).toBe(false);
    }
  });

  it('a list of `/` commands over the input: no — on a taller screen its top (the picked one) would be cut', () => {
    const s = screen('a24-model-typed');
    expect(inputFrameShown(s.lines, s.cols)).toBe(false);
    // the same screen without the list: the row over the frame is empty again
    const t = s.lines.findIndex((l, i) => isFrameRule(l, s.cols) && s.lines[i + 1]?.startsWith('❯\xA0'));
    expect(t).toBeGreaterThan(0);
    const closed = s.lines.map((l, i) => (i >= t - 5 && i < t ? '' : l));
    expect(inputFrameShown(closed, s.cols)).toBe(true);
  });

  // shapes the measured screens lack, from Claude Code's code (2.1.310), and lookalikes
  const C = 80;
  const R = (n: number): string => '─'.repeat(n);
  const NB = '\xA0';
  const pad = (rows: number, bottom: string[]): string[] => [...Array<string>(Math.max(0, rows - bottom.length)).fill(''), ...bottom];
  const zone = (top: string, prompt: string, extra: string[] = [], bottomRule = R(C)): string[] => [
    top,
    prompt,
    ...extra,
    bottomRule,
    '',
    '  ⏵⏵ bypass permissions on · 1 shell',
    '',
    '  ● main',
    '  ◯ general-purpose  size test wait',
  ];

  it.each<[string, string[], number]>([
    ['a label at the end of the top rule (ultracode, fast mode)', pad(24, ['', ...zone(R(C - 15) + ' ultracode  ↯ ─', '❯' + NB)]), C],
    ['«History 3/10» at the start of the top rule', pad(24, ['', ...zone('─── History 3/10 ' + R(C - 17), '❯' + NB + 'earlier prompt')]), C],
    ['the session’s name in the top rule (a board session)', pad(24, ['', ...zone(R(C - 34) + ' T-043 Терминал на телефоне… ─', '❯' + NB)]), C],
    ['a name of wide characters (2 cells each)', pad(24, ['', ...zone(R(C - 43) + ' ' + '漢'.repeat(20) + ' ─', '❯' + NB)]), C],
    ['a command: «!» and NBSP', pad(24, ['', ...zone(R(C), '!' + NB + 'ls -la')]), C],
    ['«>» in a terminal without Unicode', pad(24, ['', ...zone(R(C), '>' + NB)]), C],
    ['an empty prompt with the NBSP trimmed', pad(24, ['', ...zone(R(C), '❯')]), C],
    ['spaces written after the rules and the prompt', pad(24, ['', ...zone(R(C) + '   ', '❯' + NB + '   ', [], R(C) + ' ')]), C],
    ['three lines of input, the middle one empty', pad(24, ['', ...zone(R(C), '❯' + NB + 'a', ['', '  c'])]), C],
    ['the bottom rule below the edge: 11 rows, 3 lines of input', pad(11, ['', R(C), '❯' + NB + 'line 1', '  line 2', '  line 3']), C],
    ['rows longer than the screen after it got narrower', pad(20, ['', ...zone(R(120), '❯' + NB, [], R(120))]), C],
    ['the effort note at the right end of the row over the frame', pad(24, [' '.repeat(C - 16) + '◐ medium · /effort', ...zone(R(C), '❯' + NB)]), C],
  ])('yes: %s', (_name, lines, cols) => {
    expect(inputFrameShown(lines, cols)).toBe(true);
  });

  it.each<[string, unknown, number]>([
    ['«❯ text» with a plain space between two rules (an echo, a picked item)', pad(24, ['', R(C), '❯ /model', R(C), '', 'x']), C],
    ['the question’s divider, then «❯ 6. Chat about this»', pad(24, ['❯ 1. Alpha', '  5. Type something.', R(C), '❯ 6. Chat about this', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel']), C],
    ['the frame on the top half (the classic screen)', [R(C), '❯' + NB, R(C), '  ⏵⏵ bypass permissions on', '', '  ● main', ...Array<string>(18).fill('')], C],
    ['a rule of half the width (a remnant of a resize)', pad(24, ['', R(40), '❯' + NB, R(C)]), C],
    ['a rule indented by two (inside a message)', pad(24, ['', '  ' + R(C - 2), '❯' + NB, R(C)]), C],
    ['two labels in one rule', pad(24, ['', R(10) + ' a ' + R(10) + ' b ' + R(C - 26), '❯' + NB, R(C)]), C],
    ['a dialog’s top ▔ over a row with NBSP', pad(24, ['', '▔'.repeat(C), '❯' + NB, R(C)]), C],
    ['a row not indented inside the frame', pad(24, ['', R(C), '❯' + NB + 'a', 'X not indented', R(C)]), C],
    ['`@` files listed over the input', pad(24, ['', '  ❯ src/a.ts', '    src/b.ts', ...zone(R(C), '❯' + NB + '@src/')]), C],
    ['an empty screen (cleared before a redraw)', Array<string>(24).fill(''), C],
    ['no rows', [], C],
    ['no width', pad(24, ['', ...zone(R(C), '❯' + NB)]), 0],
    ['not a list', null, C],
  ])('no: %s', (_name, lines, cols) => {
    expect(inputFrameShown(lines as string[], cols)).toBe(false);
  });

  it('rows that are not strings count as empty', () => {
    expect(inputFrameShown([undefined, null, 42, R(C), '❯' + NB, R(C)] as unknown as string[], C)).toBe(true);
  });
});
