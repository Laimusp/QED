/** needs input: ring with a dot (pulses via .ic-pulse). Part of icons2 — keep the 12-grid, stroke 1.5, round caps. */
import { Dot, type IconProps } from './Icon';

export function IcStateNeedsInput(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="6" cy="6" r="4.25" />
      <circle cx="6" cy="6" r="1.9" fill="currentColor" stroke="none" />
    </Dot>
  );
}
