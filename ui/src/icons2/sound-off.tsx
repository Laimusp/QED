/** speaker with x. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcSoundOff(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M2.5 7.75v4.5h2.9L9.5 16V4L5.4 7.75z" />
      <path d="M13 8l4 4M17 8l-4 4" />
    </Svg>
  );
}
