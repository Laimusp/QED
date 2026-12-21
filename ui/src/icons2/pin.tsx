/**
 * a pushpin upright: a cap, a body widening to its rim, a needle (pin a project to the top of the menu). `filled` — the
 * pinned state: the cap and body solid. Part of icons2 — keep the 20-grid, stroke 1.75, round caps.
 */
import { Svg, type IconProps } from './Icon';

export function IcPin({ filled = false, ...p }: IconProps & { filled?: boolean }) {
  const fill = filled ? 'currentColor' : 'none';
  return (
    <Svg {...p}>
      <path d="M7 2.75h6" />
      <path d="M8.25 2.75V7L5.5 10.5v1.75h9V10.5L11.75 7V2.75" fill={fill} />
      <path d="M10 12.25v5" />
    </Svg>
  );
}
