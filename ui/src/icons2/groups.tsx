/**
 * the order of the list of sessions (T-180, ui/design/sessions.md): rows under short heads — by groups or in one run.
 * Part of icons2 — keep the 20-grid, stroke 1.75, round caps.
 */
import { Svg, type IconProps } from './Icon';

export function IcGroups(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3.5 4.5h5M3.5 8h13M3.5 12h5M3.5 15.5h13" />
    </Svg>
  );
}
