/** Enter (↵): down from the top right, then left to an arrowhead. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcEnter(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M15.5 4.5v4.25a3 3 0 0 1-3 3h-8M8 8.25l-3.5 3.5L8 15.25" />
    </Svg>
  );
}
