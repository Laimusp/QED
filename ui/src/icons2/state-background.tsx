/** waits for its subagents: two discs — the work goes on without Claude. Part of icons2 — keep the 12-grid, stroke 1.5, round caps. */
import { Dot, type IconProps } from './Icon';

export function IcStateBackground(p: IconProps) {
  return (
    <Dot {...p}>
      <circle cx="3.1" cy="6" r="2.4" fill="currentColor" stroke="none" />
      <circle cx="8.9" cy="6" r="2.4" fill="currentColor" stroke="none" />
    </Dot>
  );
}
