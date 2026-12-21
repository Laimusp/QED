/** copy: a sheet over another. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcCopy(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="7" y="7" width="10.5" height="10.5" rx="2.25" />
      <path d="M4.5 13a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2H11a2 2 0 0 1 2 2" />
    </Svg>
  );
}
