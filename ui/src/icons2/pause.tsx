/** two bars. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcPause(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M7 4.5v11M13 4.5v11" />
    </Svg>
  );
}
