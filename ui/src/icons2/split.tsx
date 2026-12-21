/** frame with a vertical divider. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcSplit(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.75" />
      <path d="M10 3.5v13" />
    </Svg>
  );
}
