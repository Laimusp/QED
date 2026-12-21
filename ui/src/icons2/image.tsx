/** a frame with hills and a sun — a picture in the chat. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcImage(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.75 3.5h10.5a1.75 1.75 0 0 1 1.75 1.75v9.5a1.75 1.75 0 0 1-1.75 1.75H4.75A1.75 1.75 0 0 1 3 14.75v-9.5A1.75 1.75 0 0 1 4.75 3.5z" />
      <path d="M3.5 14.25l3.75-3.75 3 3 2-2 4.25 4.25" />
      <path d="M14.25 7.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0z" />
    </Svg>
  );
}
