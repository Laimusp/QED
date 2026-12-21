/** «Обновить до X» (T-184): a circle with an arrow up — a new version over the one running. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcUpdate(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M10 13.5v-7M7 9.25l3-3 3 3" />
    </Svg>
  );
}
