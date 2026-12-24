/** stacked layers — models, providers and profiles («Провайдеры и профили»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcModels(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 3L17 6.5L10 10L3 6.5Z" />
      <path d="M3 10.25L10 13.75L17 10.25" />
      <path d="M3 13.75L10 17.25L17 13.75" />
    </Svg>
  );
}
