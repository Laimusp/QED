/** terminal window: frame, prompt chevron, cursor bar. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTerminal(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2.5" y="3.5" width="15" height="13" rx="2.75" />
      <path d="M6 8l2.75 2.25L6 12.5M10.5 12.5H14" />
    </Svg>
  );
}
