/**
 * active post-merge release (T-378): static turquoise upward arrow over horizontal bar — calls nobody.
 * Part of icons2 — keep the 12-grid, stroke 1.5, round caps/joins.
 */
import { Dot, type IconProps } from './Icon';

export function IcStateRelease(p: IconProps) {
  return (
    <Dot {...p}>
      <path d="M6 7.4V1.6M2.8 4.8 6 1.6l3.2 3.2M1.8 10.2h8.4" />
    </Dot>
  );
}
