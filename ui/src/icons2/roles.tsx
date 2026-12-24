/** two people silhouettes — roles and subagents («Роли и субагенты»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcRoles(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="8" cy="6.75" r="2.75" />
      <path d="M2.75 16.5a5.25 5.25 0 0 1 10.5 0" />
      <path d="M13.5 4.5a2.35 2.35 0 0 1 0 4.5M14.75 11.75a4.25 4.25 0 0 1 2.75 4.75" />
    </Svg>
  );
}
