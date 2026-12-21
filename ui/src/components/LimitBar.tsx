/**
 * Parts of both limits cards — Claude's (Limits.tsx) and the other models' (HelperLimits.tsx): the thin bar, the way a
 * card closes, a clock of half a minute.
 */
import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { limitLevel, pct } from '../lib/limits';

/** Date.now(), again every `ms` (the times of the limits read in minutes). */
export function useClock(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/**
 * Closes the open card: a press outside its wrapper, Esc (a phone's «Назад» comes as Esc too — boot.ts `watchBack`) and,
 * for a card placed by measuring (`onResize`), a new size of the window.
 */
export function useCardDismiss(open: boolean, setOpen: Dispatch<SetStateAction<boolean>>, wrap: RefObject<HTMLElement | null>, onResize: boolean): void {
  useEffect(() => {
    if (!open) return;
    // pointerdown, not mousedown: a finger that starts scrolling the board sends no mouse events, and the card stays open
    const onDown = (e: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onSize = () => setOpen(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    if (onResize) window.addEventListener('resize', onSize);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onSize);
    };
  }, [open, setOpen, wrap, onResize]);
}

/**
 * Thin bar: the fill is a full-width rounded strip shifted left by the unused share (a transform keeps its rounded
 * end and can move smoothly). `used` null — the window reset since the read, its share is unknown: an empty track.
 */
export function LimitBar({ used, big }: { used: number | null; big?: boolean }) {
  const p = used == null ? 0 : pct(used);
  return (
    <span className={`lim-bar ${limitLevel(used ?? 0)}${big ? ' big' : ''}`} aria-hidden="true">
      <span className="track">
        <span className="fill" style={{ transform: `translateX(${p - 100}%)` }} />
      </span>
    </span>
  );
}

