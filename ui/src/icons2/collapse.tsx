/** arrows in (exit fullscreen). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcCollapse(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M16.5 3.5L11 9M11 4.5V9h4.5M3.5 16.5L9 11M9 15.5V11H4.5" />
    </Svg>
  );
}
