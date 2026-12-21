/** a page with a folded corner and two lines of text — reading a file. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcFile(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M11.25 2.5H6.25A1.75 1.75 0 0 0 4.5 4.25v11.5a1.75 1.75 0 0 0 1.75 1.75h7.5a1.75 1.75 0 0 0 1.75-1.75V6.75z" />
      <path d="M11.25 2.5v4.25h4.25M7.75 10.75h4.5M7.75 13.75h3" />
    </Svg>
  );
}
