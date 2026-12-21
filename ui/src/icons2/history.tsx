/** clock with an arrow turning back: «Прошлые чаты» (T-060). Part of icons2 — keep the 20-grid, stroke 1.75, round caps;
 *  the arc and the arrow are IcRetry's mirrored, so the two read as one family. */
import { Svg, type IconProps } from './Icon';

export function IcHistory(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3 10a7 7 0 107-7c-1.96 0-3.83.77-5.25 2.13L3 6.5" />
      <path d="M3 2.5v4h4" />
      <path d="M10 6.5V10l2.5 1.5" />
    </Svg>
  );
}
