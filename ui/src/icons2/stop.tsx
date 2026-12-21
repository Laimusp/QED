/** stop: a filled rounded square — stop Claude (Esc). Part of icons2 — keep the 20-grid, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcStop(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="5" y="5" width="10" height="10" rx="2.25" fill="currentColor" stroke="none" />
    </Svg>
  );
}
