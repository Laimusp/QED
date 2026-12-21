/** dial open at the bottom with a needle (the limits button of the phone's header). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcGauge(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M5.05 15.95A7 7 0 1 1 14.95 15.95" />
      <path d="M10 11l3.25-3.25" />
    </Svg>
  );
}
