/** a cylinder of three discs (a database). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcDatabase(p: IconProps) {
  return (
    <Svg {...p}>
      <ellipse cx="10" cy="5" rx="6" ry="2.25" />
      <path d="M4 5v10c0 1.24 2.69 2.25 6 2.25s6-1 6-2.25V5" />
      <path d="M4 10c0 1.24 2.69 2.25 6 2.25s6-1 6-2.25" />
    </Svg>
  );
}
