/**
 * «идёт»: a faint ring and a quarter arc on the 12-grid of the state indicators. The host turns it (`.spin`, a
 * transform — DESIGN.md §«Правила» п.10); under reduced motion it stands still and still reads as «in progress».
 * Part of icons2 — keep the 12-grid, stroke 1.5, round caps.
 */
import { Dot, type IconProps } from './Icon';

export function IcSpinner(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="6" cy="6" r="4.25" opacity="0.28" />
      <path d="M6 1.75a4.25 4.25 0 0 1 4.25 4.25" />
    </Dot>
  );
}
