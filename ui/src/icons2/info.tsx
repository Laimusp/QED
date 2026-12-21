/** circle with i. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcInfo(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M10 9v4.5M10 6.5v.25" />
    </Svg>
  );
}
