/** document with a check (decision record). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcRecord(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M11.25 2.5H6.25A1.75 1.75 0 004.5 4.25v11.5a1.75 1.75 0 001.75 1.75h7.5a1.75 1.75 0 001.75-1.75V6.75z" />
      <path d="M11.25 2.5v4.25h4.25" />
      <path d="M7.5 12.25l1.75 1.75L12.75 10" />
    </Svg>
  );
}
