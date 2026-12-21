/** three linked nodes. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcGraph(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="4.5" cy="4.5" r="2" />
      <circle cx="15.5" cy="6" r="2" />
      <circle cx="9" cy="15.5" r="2" />
      <path d="M7.75 4.95l4.5.6M5.75 7.55l2 4.9M13.65 8.75l-2.8 4" />
    </Svg>
  );
}
