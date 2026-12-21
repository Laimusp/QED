/** arrow down. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcArrowDown(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 4v11.5M5 10.5l5 5 5-5" />
    </Svg>
  );
}
