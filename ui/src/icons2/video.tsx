/** a frame with a play triangle in it — a video Claude named in the chat. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcVideo(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.75 4h10.5A1.75 1.75 0 0 1 17 5.75v8.5A1.75 1.75 0 0 1 15.25 16H4.75A1.75 1.75 0 0 1 3 14.25v-8.5A1.75 1.75 0 0 1 4.75 4z" />
      <path d="M8.5 7.5v5l4-2.5z" />
    </Svg>
  );
}
