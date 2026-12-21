/** circular arrow. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcRetry(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M17 10a7 7 0 11-7-7c1.96 0 3.83.77 5.25 2.13L17 6.5" />
      <path d="M17 2.5v4h-4" />
    </Svg>
  );
}
