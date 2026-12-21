/** kanban board: frame + three columns of different height. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcBoard(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="2.5" y="2.5" width="15" height="15" rx="2.75" />
      <path d="M6.5 6.5v7M10 6.5v4M13.5 6.5v8" />
    </Svg>
  );
}
