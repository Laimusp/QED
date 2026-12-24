/** artist palette — appearance and sound («Внешний вид и звук»). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcPalette(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M10 2.75a7.25 7.25 0 1 0 0 14.5c.9 0 1.5-.55 1.5-1.35 0-.38-.15-.7-.4-.95a1.25 1.25 0 0 1 .9-2.1h1.75a3.5 3.5 0 0 0 3.5-3.5C17.25 5.6 14 2.75 10 2.75Z" />
      <circle cx="6.75" cy="9.5" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="9.25" cy="6.4" r="0.95" fill="currentColor" stroke="none" />
      <circle cx="13" cy="7.4" r="0.95" fill="currentColor" stroke="none" />
    </Svg>
  );
}
