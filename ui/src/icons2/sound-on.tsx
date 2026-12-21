/** speaker with waves. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcSoundOn(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M2.5 7.75v4.5h2.9L9.5 16V4L5.4 7.75z" />
      <path d="M12.5 7.25a3.75 3.75 0 010 5.5" />
      <path d="M14.75 5a6.75 6.75 0 010 10" />
    </Svg>
  );
}
