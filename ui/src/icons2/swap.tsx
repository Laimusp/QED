/** two opposing arrows (swap: the task kind in the «…» menu). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcSwap(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3.5 6.5h13M13.5 3.5l3 3-3 3" />
      <path d="M16.5 13.5h-13M6.5 10.5l-3 3 3 3" />
    </Svg>
  );
}
