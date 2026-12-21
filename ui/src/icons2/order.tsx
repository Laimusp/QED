/**
 * order of a board column (ui/design/card-order.md): what it sorts by — a clock (time of the last change) or # (task number) — and
 * an arrow in the corner: down — the newest / largest first, up — the oldest / smallest first. Part of icons2 — keep the
 * 20-grid, stroke 1.75, round caps.
 */
import { Svg, type IconProps } from './Icon';

export function IcOrder({ by, desc, ...p }: IconProps & { by: 'time' | 'number'; desc: boolean }) {
  return (
    <Svg {...p}>
      {by === 'time' ? (
        <>
          {/* the dial is open at the lower right, where the arrow stands */}
          <path d="M8.5 14.5A6 6 0 1 1 14.5 8.5" />
          <path d="M8.5 5.5v3l2 1.25" />
        </>
      ) : (
        <path d="M5.75 2.75v10.5M10.25 2.75v10.5M2.75 5.75h10.5M2.75 10.25h10.5" />
      )}
      {desc ? <path d="M15.5 12v5.25M13.5 15.25l2 2 2-2" /> : <path d="M15.5 17.25V12M13.5 14l2-2 2 2" />}
    </Svg>
  );
}
