/**
 * Brand-colored harness icons and the «Аккаунты» tab icon (T-418).
 * Delegates harness marks directly to the shared T-416 `IcHarness` registry in `../icons2`.
 */
import type { AgentKind } from '@shared/api';
import { IcHarness, Svg, type IconProps } from '../icons2';

export const HARNESS_BRAND_COLORS: Record<AgentKind, string> = {
  claude: '#e58867',
  codex: '#bbbcbf',
  antigravity: '#3186ff',
};

/** 20-grid person silhouette matching QED icons2 conventions for the «Аккаунты» settings tab. */
export function IcAccount(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="10" cy="6.5" r="3.25" />
      <path d="M3.5 17a6.5 5.25 0 0 1 13 0" />
    </Svg>
  );
}

export interface HarnessBrandIconProps {
  agent: AgentKind;
  size?: number;
  className?: string;
}

/** Brand-colored mark for Claude Code, Codex (OpenAI Blossom), or Antigravity (Google arch). */
export function HarnessBrandIcon({ agent, size = 18, className }: HarnessBrandIconProps) {
  const cls = className ? `harness-brand harness-${agent} ${className}` : `harness-brand harness-${agent}`;
  return <IcHarness agent={agent} size={size} className={cls} />;
}
