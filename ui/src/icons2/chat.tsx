/** speech bubble — the chat view of a session (the «Чат | Терминал» switch). Part of icons2 — keep the 20-grid, stroke 1.75, round caps. */
import { Svg, type IconProps } from './Icon';

export function IcChat(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4.75 3.5h10.5a2.25 2.25 0 0 1 2.25 2.25v6.5a2.25 2.25 0 0 1-2.25 2.25H9.5l-4 3v-3h-.75a2.25 2.25 0 0 1-2.25-2.25v-6.5A2.25 2.25 0 0 1 4.75 3.5z" />
    </Svg>
  );
}
