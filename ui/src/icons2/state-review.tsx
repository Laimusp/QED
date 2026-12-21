/**
 * waits for the second opinion (T-180): two rings side by side — two models look while the session waits for them, not
 * for you. Accent, not amber: it calls nobody. Part of icons2 — keep the 12-grid, round caps.
 */
import { Dot, type IconProps } from './Icon';

export function IcStateReview(p: IconProps) {
  return (
    <Dot strokeWidth={1.4} {...p}>
      <circle cx="4.1" cy="6" r="3.2" />
      <circle cx="7.9" cy="6" r="3.2" />
    </Dot>
  );
}
