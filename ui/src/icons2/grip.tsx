/** six dots in two columns (a handle to drag a row by). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcGrip(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="7.5" cy="5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="5" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="7.5" cy="10" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="10" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="7.5" cy="15" r="1.3" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="15" r="1.3" fill="currentColor" stroke="none" />
    </Svg>
  );
}
