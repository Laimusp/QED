/** arrow right. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcArrowRight(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 10h11.5M10.5 5l5 5-5 5" />
    </Svg>
  );
}
