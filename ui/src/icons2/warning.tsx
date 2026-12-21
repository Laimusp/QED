/** triangle with exclamation. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcWarning(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8.65 4.3a1.55 1.55 0 012.7 0l6.1 10.9A1.55 1.55 0 0116.1 17.5H3.9a1.55 1.55 0 01-1.35-2.3z" />
      <path d="M10 8v4M10 14.75v.25" />
    </Svg>
  );
}
