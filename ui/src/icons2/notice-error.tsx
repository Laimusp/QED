/** notice mark «error»: a solid disc with ! cut in (`.ic-cut`, ui/design/notifications.md). Part of icons2 — 20-grid. */
import { Svg, type IconProps } from './Icon';

export function IcNoticeError(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="8.25" fill="currentColor" stroke="none" />
      <path className="ic-cut" d="M10 5.75v5M10 13.75v.25" strokeWidth={2} />
    </Svg>
  );
}
