/** notice mark «info»: a solid disc with an i cut in (`.ic-cut`, ui/design/notifications.md). Part of icons2 — 20-grid. */
import { Svg, type IconProps } from './Icon';

export function IcNoticeInfo(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="8.25" fill="currentColor" stroke="none" />
      <path className="ic-cut" d="M10 9.25v4.5M10 6.25v.25" strokeWidth={2} />
    </Svg>
  );
}
