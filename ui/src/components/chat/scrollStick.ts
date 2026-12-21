/**
 * Whether the feed follows its bottom (Scroller.tsx), decided at each scroll event (T-311).
 *
 * Before: «at the bottom» was any place closer than `STICK_PX` to the end. A finger pulling up slowly from the bottom
 * stayed in that zone for its first frames, and each new entry, growing text or late picture of that time took the feed
 * back to its end: the feed shook under the finger and kept the bottom; a quick fling crossed the zone between two scroll
 * events and got away. Now only the person lets go of the bottom, and they do it at once: the finger, the wheel or a
 * scroll away from the end while the feed kept its size. The zone only catches the person coming down to the end.
 */

/** Closer than this to the end and coming down to it — the feed takes the bottom again and follows new lines. */
export const STICK_PX = 40;
/** Closer than this to the end — the end itself (a fraction of a pixel is rounding of a zoomed screen). */
export const END_PX = 1;
/** A finger has to go this far along the feed before its direction counts (a tap shakes by a few pixels). */
export const PULL_PX = 6;

/** The feed at one scroll event. */
export interface ScrollSpot {
  /** px from the bottom of the visible area to the end of the feed */
  dist: number;
  /** the height of everything in the feed */
  height: number;
  /** the height of its visible area */
  view: number;
}

export interface StickInput {
  now: ScrollSpot;
  /** the spot at the previous scroll event; null — none yet */
  last: ScrollSpot | null;
  /** the feed follows its bottom now */
  stuck: boolean;
  /** a finger on the feed goes toward older entries right now */
  pulling: boolean;
}

/** Follow the bottom after this scroll event? */
export function stickAfterScroll({ now, last, stuck, pulling }: StickInput): boolean {
  // the finger goes up: nothing takes the feed back down while it does — the end it is at is our own scroll of a moment ago
  if (pulling) return false;
  if (now.dist <= END_PX) return true;
  // the feed changed its size since the last event (new text, a picture, the keyboard): the move may be the browser's,
  // not the person's — keep what was; following, the feed goes to its end with the next measure
  if (!last || now.height !== last.height || now.view !== last.view) return stuck;
  // the same feed, further from the end: only the person moves it so (a scroll bar, a key, a finger, the wheel)
  if (now.dist > last.dist + 0.5) return false;
  // coming down to the end: close to it — the bottom again
  if (now.dist < last.dist - 0.5) return stuck || now.dist < STICK_PX;
  return stuck;
}

/** Which way a finger goes along the feed, from where its last step was counted. */
export type Pull = 'older' | 'newer' | null;

/**
 * A finger's step: `older` — it went down the screen by `PULL_PX` (the feed shows what is above), `newer` — up the
 * screen, null — not far enough yet, or more sideways than along (a wide code block scrolled aside).
 */
export function pullOf(dx: number, dy: number): Pull {
  if (Math.abs(dy) < PULL_PX || Math.abs(dy) < Math.abs(dx)) return null;
  return dy > 0 ? 'older' : 'newer';
}
