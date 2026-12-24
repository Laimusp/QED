/**
 * final pre-auto-close state after merge/release succeeded (T-378): static green checkmark — calls nobody.
 * Part of icons2 — keep the 12-grid, stroke 1.5, round caps/joins.
 */
import { Dot, type IconProps } from './Icon';

export function IcStateDone(p: IconProps) {
  return (
    <Dot {...p}>
      <path d="M1.6 6.3 4.7 9.3 10.4 2.8" />
    </Dot>
  );
}
