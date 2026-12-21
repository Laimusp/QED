/** a grid of cells with a header row — a table Claude named in the chat. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTable(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.75 3.5h10.5a1.75 1.75 0 0 1 1.75 1.75v9.5a1.75 1.75 0 0 1-1.75 1.75H4.75A1.75 1.75 0 0 1 3 14.75v-9.5A1.75 1.75 0 0 1 4.75 3.5z" />
      <path d="M3 8h14M3 12h14M8.25 8v8.5" />
    </Svg>
  );
}
