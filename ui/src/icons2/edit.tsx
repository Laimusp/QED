/** pencil along the diagonal, a ring near its rounded end (edit a task's text). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcEdit(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M16 7a2.12 2.12 0 0 0-3-3L4.5 12.5l-1 4 4-1z" />
      <path d="M11 6l3 3" />
    </Svg>
  );
}
