/** globe: a circle, its equator and one meridian — a page or a search on the internet. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcGlobe(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M2.75 10h14.5M10 2.75c1.9 2 2.85 4.4 2.85 7.25S11.9 15.25 10 17.25C8.1 15.25 7.15 12.85 7.15 10S8.1 4.75 10 2.75z" />
    </Svg>
  );
}
