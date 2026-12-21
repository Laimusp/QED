/** Tab (⇥): an arrow to a bar on the right. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTab(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M2.5 10H14M10 6l4 4-4 4M17.5 4.5v11" />
    </Svg>
  );
}
