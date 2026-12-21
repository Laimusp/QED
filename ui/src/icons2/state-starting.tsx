/** starting: dashed ring. Part of icons2 — keep the 12-grid, stroke 1.5, round caps. */
import { Dot, type IconProps } from './Icon';

export function IcStateStarting(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="6" cy="6" r="4.25" strokeDasharray="2.45 2" />
    </Dot>
  );
}
