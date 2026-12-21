/** notice mark «warning»: a solid rounded triangle with ! cut in (`.ic-cut`, ui/design/notifications.md). Part of icons2 — 20-grid. */
import { Svg, type IconProps } from './Icon';

export function IcNoticeWarn(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M8.65 3.3a1.55 1.55 0 012.7 0l6.6 11.9A1.55 1.55 0 0116.6 17.5H3.4a1.55 1.55 0 01-1.35-2.3z" fill="currentColor" strokeWidth={1} />
      <path className="ic-cut" d="M10 8v3.75M10 14.25v.25" strokeWidth={2} />
    </Svg>
  );
}
