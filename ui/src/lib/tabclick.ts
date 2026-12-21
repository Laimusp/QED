/**
 * Double click on a terminal tab opens the panel of its task (TerminalDock). The pair belongs to the tab its first
 * press hit: that press itself may move the strip under the pointer — a collapsed dock opens and lifts the strip by
 * the terminal's height, the tab drops its attention dot and narrows, a half-hidden tab scrolls into view — and the
 * second press lands on the terminal, on «×» or on another tab. It still opens the first tab's panel, at the press, as
 * the system's double click acts, and nothing under the pointer gets it: no word selected in the terminal, no
 * «Остановить сессию?», no other tab. The system counts presses by time and place, not by element, so a pair that
 * began off a tab body (on «×», in the terminal, on the board) is no double click on a tab.
 */

export interface TabPress {
  /** session id of the tab whose task panel opens now */
  open: string | null;
  /** the press belongs to a double click on a tab: its mousedown, mouseup and click go to nobody else */
  swallow: boolean;
}

const PASS: TabPress = { open: null, swallow: false };

/**
 * Follows the presses of the page. Call it on every mousedown with the button, `detail` (the system's press count)
 * and the session id of the tab body under the pointer (null — «×» or anything off the strip).
 */
export function tabPairs(): (button: number, detail: number, tab: string | null) => TabPress {
  let first: string | null = null;
  return (button, detail, tab) => {
    if (button !== 0) {
      first = null;
      return PASS;
    }
    if (detail <= 1) {
      first = tab;
      return PASS;
    }
    // a third press of the same run opens nothing more, but it is no one else's either
    return first ? { open: detail === 2 ? first : null, swallow: true } : PASS;
  };
}
