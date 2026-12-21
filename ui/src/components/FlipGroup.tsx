import { Component, createRef, type HTMLAttributes, type ReactNode } from 'react';
import { centerInside, cssToken, intersect, invert, motionEase, motionMs, near, parseTranslate, sameSize, toBox, ZERO, type Box, type Vec } from '../lib/motion';

/** Scrolling column bodies (they clip their cards) and the cards inside them. */
const CLIP = '[data-flip-clip]';
const ITEM = `${CLIP} .card[data-id]`;
/** More cards appearing in one commit than this is a bulk change (search cleared, reconnect): no enter animation. */
const MAX_ENTERS = 24;

interface Seen {
  rect: Box;
  visible: boolean;
  clip: string | undefined;
}
interface Flight {
  clone: HTMLElement;
  el: HTMLElement;
  anim: Animation;
  target: Box;
}
type Plan =
  | { kind: 'stop'; el: HTMLElement; id: string }
  | { kind: 'move'; el: HTMLElement; from: Box; rest: Box }
  | { kind: 'enter'; el: HTMLElement }
  | { kind: 'fly'; el: HTMLElement; id: string; from: Box; rest: Box; lift: boolean };

export type FlipGroupProps = HTMLAttributes<HTMLDivElement> & { children: ReactNode };

/**
 * FLIP for the board (ui/design/motion.md). Before every commit it records where each card IS on screen
 * (getSnapshotBeforeUpdate — the one React hook that runs before DOM mutations); after the commit it animates each
 * card from there to where it now rests, so a status change from the server, a drop, a new card or a filter glides
 * instead of jumping.
 * - inside one column the card animates `translate` (the individual property: `transform` stays free for the hover
 *   lift, so a hover transition cannot cut the glide);
 * - between columns, and from the drag ghost, a clone flies in a fixed layer above the board — a column body clips
 *   its cards, so the card itself would vanish over the neighbour column; the real card stays hidden until it lands;
 * - a card that changed size (panel opened, window resized) is a reflow, not a move: it jumps;
 * - a card appearing fades in from 0.97 scale; nothing on mount and nothing for bulk changes.
 */
export class FlipGroup extends Component<FlipGroupProps> {
  private root = createRef<HTMLDivElement>();
  private layer = createRef<HTMLDivElement>();
  private flights = new Map<string, Flight>();
  private moving = new WeakMap<HTMLElement, Animation>();
  private primed = new Map<string, { rect: Box; lift: boolean }>();
  private scrollRoot: HTMLDivElement | null = null;

  /** The next commit settles card `id` from `rect` (the drag ghost) instead of its last seen place; `lift`: it was in the air. */
  prime(id: string, rect: Box, lift: boolean): void {
    this.primed.set(id, { rect, lift });
  }

  getSnapshotBeforeUpdate(): Map<string, Seen> | null {
    const root = this.root.current;
    if (!root) return null;
    const clips = new Map<Element, Box>();
    const board = toBox(root.getBoundingClientRect());
    const seen = new Map<string, Seen>();
    for (const el of root.querySelectorAll<HTMLElement>(ITEM)) {
      const id = el.dataset.id!;
      const flight = this.flights.get(id);
      const rect = toBox((flight ? flight.clone : el).getBoundingClientRect());
      if (!rect.width && !rect.height) continue; // display: none — the drag origin while the card is over another column
      const clipEl = el.closest<HTMLElement>(CLIP)!;
      seen.set(id, { rect, visible: centerInside(rect, clipBox(clips, clipEl, board)), clip: clipEl.dataset.flipClip });
    }
    return seen;
  }

  componentDidUpdate(_p: FlipGroupProps, _s: unknown, seen: Map<string, Seen> | null): void {
    const primed = this.primed;
    this.primed = new Map();
    const root = this.root.current;
    if (!seen || !root) return;
    // a card settling from the ghost must be seen landing: scroll its slot into its column's view first (a column
    // that lost the card while it hovered elsewhere is shorter, its scroll may have clamped the slot out of view).
    // Not motion: done under prefers-reduced-motion too.
    for (const id of primed.keys()) {
      const el = root.querySelector<HTMLElement>(`${CLIP} .card[data-id="${CSS.escape(id)}"]`);
      const clipEl = el?.closest<HTMLElement>(CLIP);
      if (el && clipEl) reveal(clipEl, el);
    }
    const duration = motionMs('--t-slow');
    if (!duration) return; // prefers-reduced-motion: tokens.css zeroes the durations
    const clips = new Map<Element, Box>();
    const board = toBox(root.getBoundingClientRect());
    const plans: Plan[] = [];
    let enters = 0;
    // read pass (geometry only: one layout for the whole board)
    for (const el of root.querySelectorAll<HTMLElement>(ITEM)) {
      const id = el.dataset.id!;
      const box = toBox(el.getBoundingClientRect());
      if (!box.width && !box.height) continue;
      // a running glide shifts the visual box; the layout box is what the next animation must end on
      const running = this.moving.get(el);
      const off = running ? parseTranslate(getComputedStyle(el).translate) : ZERO;
      const rest: Box = { ...box, left: box.left - off.x, top: box.top - off.y };
      const clipEl = el.closest<HTMLElement>(CLIP)!;
      const visible = centerInside(rest, clipBox(clips, clipEl, board));
      const lift = primed.get(id);
      const flight = this.flights.get(id);
      const prev = seen.get(id);
      if (lift) {
        if (visible) plans.push({ kind: 'fly', el, id, from: lift.rect, rest, lift: lift.lift });
        continue;
      }
      if (flight) {
        if (flight.el === el && near(flight.target, rest) && sameSize(flight.target, rest)) continue; // still landing on the same spot
        if (prev && visible && sameSize(prev.rect, rest)) plans.push({ kind: 'fly', el, id, from: prev.rect, rest, lift: false });
        else plans.push({ kind: 'stop', el, id });
        continue;
      }
      if (!prev) {
        if (visible) {
          enters++;
          plans.push({ kind: 'enter', el });
        }
        continue;
      }
      if (near(prev.rect, box)) continue; // nothing moved under this card; a running glide continues untouched
      if (!sameSize(prev.rect, rest) || !visible) {
        if (running) plans.push({ kind: 'stop', el, id });
        continue;
      }
      if (!prev.visible) {
        enters++;
        plans.push({ kind: 'enter', el });
      } else if (prev.clip === clipEl.dataset.flipClip) plans.push({ kind: 'move', el, from: prev.rect, rest });
      else plans.push({ kind: 'fly', el, id, from: prev.rect, rest, lift: false });
    }
    // write pass
    const easing = motionEase();
    for (const p of plans) {
      if (p.kind === 'enter') {
        if (enters <= MAX_ENTERS) p.el.animate([{ opacity: 0, scale: '0.97' }, { opacity: 1, scale: '1' }], { duration, easing });
        continue;
      }
      this.moving.get(p.el)?.cancel();
      if (p.kind === 'stop') this.land(p.id);
      else if (p.kind === 'move') this.glide(p.el, invert(p.from, p.rest), duration, easing);
      else this.fly(p.el, p.id, p.from, p.rest, p.lift, duration, easing);
    }
  }

  componentDidMount(): void {
    // scroll events do not bubble: capture on the board catches every column body
    this.scrollRoot = this.root.current;
    this.scrollRoot?.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    window.addEventListener('resize', this.onResize);
  }

  componentWillUnmount(): void {
    this.scrollRoot?.removeEventListener('scroll', this.onScroll, { capture: true });
    this.scrollRoot = null;
    window.removeEventListener('resize', this.onResize);
    for (const id of [...this.flights.keys()]) this.land(id);
  }

  /** A column scrolled mid-flight: the clone follows its landing spot (start and end shift together, like the content). */
  private onScroll = (): void => {
    for (const f of this.flights.values()) {
      const r = f.el.getBoundingClientRect();
      const dx = r.left - f.target.left;
      const dy = r.top - f.target.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      f.clone.style.left = `${parseFloat(f.clone.style.left) + dx}px`;
      f.clone.style.top = `${parseFloat(f.clone.style.top) + dy}px`;
      f.target = { ...f.target, left: r.left, top: r.top };
    }
  };

  /** The window resized mid-flight: sizes changed and a clone cannot follow — show the real cards now. */
  private onResize = (): void => {
    for (const id of [...this.flights.keys()]) this.land(id);
  };

  private glide(el: HTMLElement, from: Vec, duration: number, easing: string): void {
    if (Math.abs(from.x) < 1 && Math.abs(from.y) < 1) return;
    const anim = el.animate([{ translate: `${from.x}px ${from.y}px` }, { translate: '0px 0px' }], { duration, easing });
    this.moving.set(el, anim);
    const done = () => {
      if (this.moving.get(el) === anim) this.moving.delete(el);
    };
    anim.onfinish = done;
    anim.oncancel = done;
  }

  private fly(el: HTMLElement, id: string, from: Box, rest: Box, lift: boolean, duration: number, easing: string): void {
    this.land(id);
    const layer = this.layer.current;
    if (!layer) return;
    const clone = el.cloneNode(true) as HTMLElement;
    clone.removeAttribute('data-id');
    clone.removeAttribute('tabindex');
    clone.removeAttribute('title');
    clone.classList.remove('drag-origin', 'away');
    Object.assign(clone.style, { left: `${rest.left}px`, top: `${rest.top}px`, width: `${rest.width}px`, height: `${rest.height}px`, visibility: '' });
    layer.appendChild(clone);
    el.style.visibility = 'hidden'; // inline: React never writes this element's style, a re-render keeps it hidden
    const d = invert(from, rest);
    const start: Keyframe = { translate: `${d.x}px ${d.y}px` };
    const end: Keyframe = { translate: '0px 0px' };
    if (lift) {
      // the ghost's pose (.card.dragging); shadow and background settle to the card's own values (implicit keyframe)
      Object.assign(start, { rotate: '1deg', scale: '1.02', boxShadow: cssToken('--shadow-float'), backgroundColor: cssToken('--bg-3') });
      Object.assign(end, { rotate: '0deg', scale: '1' });
    }
    const anim = clone.animate([start, end], { duration, easing });
    const flight: Flight = { clone, el, anim, target: rest };
    this.flights.set(id, flight);
    anim.onfinish = () => this.land(id, flight);
  }

  /** Ends a flight now: the clone goes, the real card shows. */
  private land(id: string, only?: Flight): void {
    const f = this.flights.get(id);
    if (!f || (only && f !== only)) return;
    this.flights.delete(id);
    f.anim.onfinish = null;
    f.anim.cancel();
    f.clone.remove();
    f.el.style.visibility = '';
  }

  render() {
    const { children, ...rest } = this.props;
    return (
      <div {...rest} ref={this.root}>
        {children}
        <div className="flights" ref={this.layer} aria-hidden="true" />
      </div>
    );
  }
}

/** Scrolls `clip` (a column body) the least that shows all of `el`; the neighbours' glide covers the jump. */
function reveal(clip: HTMLElement, el: HTMLElement): void {
  const c = clip.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (!r.height) return;
  const pad = 12; // the column body's padding
  if (r.top < c.top + pad) clip.scrollTop -= c.top + pad - r.top;
  else if (r.bottom > c.bottom - pad) clip.scrollTop += Math.min(r.bottom - c.bottom + pad, r.top - c.top - pad);
}

/**
 * What is seen of a column body: its part inside the board. The phone's columns stand side by side and only one is in
 * view — a card of another one is not on screen, so it neither flies there nor glides (Board.tsx `phone`).
 */
function clipBox(cache: Map<Element, Box>, el: Element, board: Box): Box {
  let b = cache.get(el);
  if (!b) {
    b = intersect(toBox(el.getBoundingClientRect()), board);
    cache.set(el, b);
  }
  return b;
}
