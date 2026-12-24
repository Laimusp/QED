/** handheld device frame — paired devices («Устройства», «Это устройство»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcDevices(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="5.5" y="2.5" width="9" height="15" rx="2.25" />
      <path d="M9 14.5h2" />
    </Svg>
  );
}
