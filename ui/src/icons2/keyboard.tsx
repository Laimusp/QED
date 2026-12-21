/** keyboard: a frame, a row of keys, the space bar. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcKeyboard(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2.5" y="4.5" width="15" height="11" rx="2.5" />
      <path d="M6.5 8.25h.01M10 8.25h.01M13.5 8.25h.01M7 11.75h6" />
    </Svg>
  );
}
