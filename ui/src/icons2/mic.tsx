/** microphone: the voice input of the chat (T-105). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcMic(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="7.25" y="2.5" width="5.5" height="9.25" rx="2.75" />
      <path d="M4.75 9.25a5.25 5.25 0 0010.5 0" />
      <path d="M10 14.5v3" />
    </Svg>
  );
}
