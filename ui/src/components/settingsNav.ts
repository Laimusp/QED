/** Shared navigation context for Settings search jumps & auto-expanding collapsible sections (T-385). */
import { createContext, useContext, useEffect } from 'react';
import type { SettingsExpandTarget } from '../lib/settings-search';

export interface SettingsJump {
  /** Monotonic sequence so repeated jumps to the same row re-trigger expand, scroll and highlight. */
  seq: number;
  /** Target `[data-row="..."]` key to scroll into view and highlight. */
  rowKey: string;
  /** Optional collapsible region to auto-open on jump. */
  expand?: SettingsExpandTarget;
}

export const SettingsNavContext = createContext<SettingsJump | null>(null);

/** Runs `onExpand` whenever a search jump targets a matching collapsible region. */
export function useExpandOnJump(
  matches: (expand: SettingsExpandTarget) => boolean,
  onExpand: (expand: SettingsExpandTarget) => void,
): void {
  const jump = useContext(SettingsNavContext);
  useEffect(() => {
    if (jump?.expand && matches(jump.expand)) onExpand(jump.expand);
  }, [jump?.seq]);
}
