/** an arrow down onto a tray — save a file to the device. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcDownload(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 3.25v9M6.25 8.75 10 12.5l3.75-3.75" />
      <path d="M3.5 13.25v1.5A1.75 1.75 0 0 0 5.25 16.5h9.5a1.75 1.75 0 0 0 1.75-1.75v-1.5" />
    </Svg>
  );
}
