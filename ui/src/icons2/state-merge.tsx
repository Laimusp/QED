/**
 * waits in automatic merge queue (T-365): two converging branches with three filled nodes — static lilac, calls
 * nobody. Part of icons2 — keep the 12-grid, stroke 1.5, round caps.
 */
import { Dot, type IconProps } from './Icon';

export function IcStateMerge(p: IconProps) {
  return (
    <Dot {...p}>
      <path d="M2.5 3.5v5M9.5 3.5C9.5 7 2.5 5.2 2.5 8.5" />
      <circle cx="2.5" cy="2.25" r="1.75" fill="currentColor" stroke="none" />
      <circle cx="9.5" cy="2.25" r="1.75" fill="currentColor" stroke="none" />
      <circle cx="2.5" cy="9.75" r="1.75" fill="currentColor" stroke="none" />
    </Dot>
  );
}
