/** a note with its flag — a sound Claude named in the chat. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcMusic(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8 14.5V4.25l8-1.5V13" />
      <path d="M8 14.5a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0zM16 13a2.25 2.25 0 1 1-4.5 0 2.25 2.25 0 0 1 4.5 0z" />
    </Svg>
  );
}
