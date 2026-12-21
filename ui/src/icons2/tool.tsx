/** a hex nut — any other tool of Claude Code (a skill, a wait, a message to an agent…). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTool(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 2.75l6.28 3.63v7.24L10 17.25l-6.28-3.63V6.38z" />
      <circle cx="10" cy="10" r="2.5" />
    </Svg>
  );
}
