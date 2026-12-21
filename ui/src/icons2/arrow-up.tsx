/** arrow up. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcArrowUp(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 16V4.5M5 9.5l5-5 5 5" />
    </Svg>
  );
}
