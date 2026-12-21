/** a plug: two prongs, the body, the cord — a tool of a plugged-in server (MCP: codex, antigravity…). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcPlug(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M7.5 2.75v3.5M12.5 2.75v3.5M10 14v3.25" />
      <path d="M5 6.25h10V9a5 5 0 0 1-10 0z" />
    </Svg>
  );
}
