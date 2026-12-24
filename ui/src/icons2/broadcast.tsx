/** radio signal waves — live presence («Статус в Discord»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcBroadcast(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="1.5" fill="currentColor" stroke="none" />
      <path d="M6.8 6.8a4.5 4.5 0 0 0 0 6.4M13.2 6.8a4.5 4.5 0 0 1 0 6.4" />
      <path d="M4.3 4.3a8 8 0 0 0 0 11.4M15.7 4.3a8 8 0 0 1 0 11.4" />
    </Svg>
  );
}
