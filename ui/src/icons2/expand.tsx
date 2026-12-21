/** arrows out (fullscreen). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcExpand(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M11.5 3.5h5v5M16.5 3.5L11 9M8.5 16.5h-5v-5M3.5 16.5L9 11" />
    </Svg>
  );
}
