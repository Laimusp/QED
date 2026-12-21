/** two chevrons up (a page up). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcChevronsUp(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5.5 9.5L10 5l4.5 4.5M5.5 15l4.5-4.5 4.5 4.5" />
    </Svg>
  );
}
