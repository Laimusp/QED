/** clock face with hands: the start time of a deferred task (T-202, ui/design/task-later.md). Part of icons2 — keep the
 *  20-grid, stroke 1.75, round caps; the hands are IcHistory's. */
import { Svg, type IconProps } from './Icon';

export function IcClock(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="7" />
      <path d="M10 6.5V10l2.5 1.5" />
    </Svg>
  );
}
