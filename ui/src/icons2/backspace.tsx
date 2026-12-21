/** erase a character (⌫): a key pointing left with a cross. Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcBackspace(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M7.5 4.75h8a2 2 0 0 1 2 2v6.5a2 2 0 0 1-2 2h-8L2.5 10z" />
      <path d="M10 7.75l4.5 4.5M14.5 7.75l-4.5 4.5" />
    </Svg>
  );
}
