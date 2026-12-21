/**
 * two speech bubbles, one behind the other — «Второе мнение» (T-072): other models look at the task's changes. The
 * bubble behind is cut where the front one stands (a gap, not an overlap). Part of icons2 — keep the 20-grid, stroke
 * 1.75, round caps.
 */
import { Svg, type IconProps } from './Icon';

export function IcReview(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M11.5 7.75a1.5 1.5 0 0 1-1.5 1.5H5.5l-3 3V4A1.5 1.5 0 0 1 4 2.5h6A1.5 1.5 0 0 1 11.5 4z" />
      <path d="M14.5 7.75H16a1.5 1.5 0 0 1 1.5 1.5v8.25l-3-3H10A1.5 1.5 0 0 1 8.5 13v-.75" />
    </Svg>
  );
}
