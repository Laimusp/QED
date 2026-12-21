/** crashed: ring with a slash. Part of icons2 — keep the 12-grid, stroke 1.5, round caps. */
import { Dot, type IconProps } from './Icon';

export function IcStateCrashed(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="6" cy="6" r="4.25" />
      <path d="M3 3l6 6" />
    </Dot>
  );
}
