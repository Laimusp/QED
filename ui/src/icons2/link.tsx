/** chain links. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcLink(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8.25 11.75l3.5-3.5" />
      <path d="M9.5 6.25l1.25-1.25a3.18 3.18 0 014.5 4.5L14 10.75" />
      <path d="M10.5 13.75l-1.25 1.25a3.18 3.18 0 01-4.5-4.5L6 9.25" />
    </Svg>
  );
}
