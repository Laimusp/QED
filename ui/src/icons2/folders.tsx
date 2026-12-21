/** two folders, one behind the other (all projects). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcFolders(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M6 4.25A1.75 1.75 0 017.75 2.5h2.75l2 2h3.25a1.75 1.75 0 011.75 1.75v6a1.75 1.75 0 01-1.75 1.75h-8A1.75 1.75 0 016 12.25z" />
      <path d="M2.5 6v9.75a1.75 1.75 0 001.75 1.75H14" />
    </Svg>
  );
}
