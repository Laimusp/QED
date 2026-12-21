/** arrow left (back). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcArrowLeft(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M16 10H4.5M9.5 5l-5 5 5 5" />
    </Svg>
  );
}
