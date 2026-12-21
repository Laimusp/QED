/** a box with a lid and a handle slot (an archive). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcArchive(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="3" y="3.5" width="14" height="4" rx="1" />
      <path d="M4.5 7.5v7.5a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5V7.5M8 11h4" />
    </Svg>
  );
}
