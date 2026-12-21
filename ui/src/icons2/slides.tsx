/** a screen on a stand (slides of a presentation). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcSlides(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2.75" y="3.5" width="14.5" height="9.5" rx="1.5" />
      <path d="M10 13v3.5M7 16.5h6" />
    </Svg>
  );
}
