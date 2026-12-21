/** two chevrons down (a page down). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcChevronsDown(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5.5 5L10 9.5 14.5 5M5.5 10.5L10 15l4.5-4.5" />
    </Svg>
  );
}
