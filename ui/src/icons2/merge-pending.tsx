/** git merge: two branch nodes joining. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcMergePending(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="6" cy="4.75" r="2" />
      <circle cx="6" cy="15.25" r="2" />
      <circle cx="14" cy="10" r="2" />
      <path d="M6 6.75v6.5" />
      <path d="M6 6.75c0 2.5 1.5 3.25 6 3.25" />
    </Svg>
  );
}
