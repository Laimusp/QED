/** Three vertical bars (usage statistics entry in the header and limits card). Part of icons2 — 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcStats(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.5 16v-5M10 16V4M15.5 16V8" />
    </Svg>
  );
}
