/** x in a circle (dropped / cancel). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcDrop(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M7.5 7.5l5 5M12.5 7.5l-5 5" />
    </Svg>
  );
}
