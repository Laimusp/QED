/**
 * Quiet neutral toggle switch (T-370, D-2026-12-23-T368): single binary on/off control across every settings theme
 * and both limits customization views.
 * - On: light neutral track (--switch-on / --switch-on-hover) with a dark thumb (--switch-on-thumb) on the right.
 * - Off: dark translucent track (--switch-off / --switch-off-hover) with a light thumb (--switch-off-thumb) on the left.
 * - Unknown (checked === null, e.g. loading, old server, or read error): disabled with a centered dimmed thumb so an
 *   unknown state is never presented as Off.
 */
import type { MouseEvent } from 'react';

export interface SwitchProps {
  /** true = on, false = off, null = unknown (loading / unavailable / old server) */
  checked: boolean | null;
  /** Accessible name announced by screen readers */
  label: string;
  id?: string;
  disabled?: boolean;
  className?: string;
  onChange: (next: boolean) => void;
}

/** Accessible quiet switch (`role="switch"`, >= 44 px hit width, >= 44 px height on coarse pointers). */
export function Switch({ checked, label, id, disabled = false, className, onChange }: SwitchProps) {
  const unknown = checked === null;
  const on = checked === true;
  const isDisabled = disabled || unknown;
  const state = unknown ? 'unknown' : on ? 'on' : 'off';
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      data-state={state}
      className={`switch${on ? ' on' : ''}${unknown ? ' unknown' : ''}${className ? ` ${className}` : ''}`}
      disabled={isDisabled}
      onClick={() => {
        if (!isDisabled) onChange(!on);
      }}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
    </button>
  );
}

/**
 * True when a click on a safe single-switch row should toggle its switch: ignores clicks on nested buttons, links,
 * form controls or the switch itself (preventing double-toggles) and ignores drag text selections.
 */
export function canTriggerRowToggle(e: MouseEvent<HTMLElement>): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
  if (sel && sel.toString().length > 0) return false;
  const target = e.target as HTMLElement | null;
  if (!target) return false;
  const hit = target.closest('button, a, input, select, textarea, [role="switch"]');
  return !hit || hit === e.currentTarget;
}
