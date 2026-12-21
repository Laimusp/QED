/** A bin with a lid (delete for good). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcTrash(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3.5 5.5h13M8 5.5V3.5h4v2" />
      <path d="M5 5.5l.75 10a1.5 1.5 0 0 0 1.5 1.5h5.5a1.5 1.5 0 0 0 1.5-1.5L15 5.5" />
      <path d="M8.25 8.75v5M11.75 8.75v5" />
    </Svg>
  );
}
