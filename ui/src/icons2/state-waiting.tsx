/** waiting for you: half disc. Part of icons2 — keep the 12-grid, stroke 1.5, round caps. */
import { Dot, type IconProps } from './Icon';

export function IcStateWaiting(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="6" cy="6" r="4.25" />
      <path d="M6 1.75a4.25 4.25 0 010 8.5z" fill="currentColor" stroke="none" />
    </Dot>
  );
}
