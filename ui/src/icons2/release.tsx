/** upload arrow out of tray — project release («Выкладка»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcRelease(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 12.25v-9M6.25 7L10 3.25L13.75 7" />
      <path d="M3.5 13.25v1.5A1.75 1.75 0 0 0 5.25 16.5h9.5a1.75 1.75 0 0 0 1.75-1.75v-1.5" />
    </Svg>
  );
}
