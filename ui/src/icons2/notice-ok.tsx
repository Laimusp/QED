/** notice mark «success»: a solid disc with a check cut in (`.ic-cut`, ui/design/notifications.md). Part of icons2 — 20-grid. */
import { Svg, type IconProps } from './Icon';

export function IcNoticeOk(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="10" r="8.25" fill="currentColor" stroke="none" />
      <path className="ic-cut" d="M6.25 10.25l2.5 2.5 5-5.25" strokeWidth={2} />
    </Svg>
  );
}
