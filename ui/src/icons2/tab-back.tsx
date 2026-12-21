/** Shift+Tab (⇤): an arrow to a bar on the left. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTabBack(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M17.5 10H6M10 6l-4 4 4 4M2.5 4.5v11" />
    </Svg>
  );
}
