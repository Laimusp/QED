/**
 * A stepped slider (ui/design/settings.md): an ordered choice of a few steps. A thin track, the passed part in the accent, the
 * steps still ahead as small dots, the name of every step under its place. A native range input on top does the work —
 * mouse, arrows, Home/End, the reading by screen readers; the names under it only catch clicks.
 * `value: null` = nothing chosen: no knob and no fill until the first click or key.
 */
import type { CSSProperties } from 'react';

export interface Step<T extends string> {
  value: T;
  label: string;
}

/** Up to this many steps every name fits under its place in a settings row (six of 13 px in ~590 px); more — only the chosen one. */
export const MANY_STEPS = 6;

export function StepSlider<T extends string>({
  steps,
  value,
  onChange,
  label,
  disabled = false,
}: {
  steps: readonly Step<T>[];
  value: T | null;
  onChange: (value: T) => void;
  /** what the slider sets, for screen readers */
  label: string;
  disabled?: boolean;
}) {
  const last = steps.length - 1;
  const at = value === null ? -1 : steps.findIndex((s) => s.value === value);
  // the input always has a position; with nothing chosen it is hidden, a click on that very place still picks it
  const shown = at < 0 ? Math.floor(last / 2) : at;
  const pick = (i: number) => {
    const s = steps[i];
    if (!disabled && s && i !== at) onChange(s.value);
  };
  const vars = { '--steps': steps.length, '--pos': at < 0 ? 0 : at / last } as CSSProperties;
  // more steps than names fit under them (Codex's levels, T-229): only the chosen name stays, as in a narrow window
  const many = steps.length > MANY_STEPS;
  return (
    <div className={`step-slider${at < 0 ? ' unset' : ''}${disabled ? ' disabled' : ''}${many ? ' many' : ''}`} style={vars}>
      <div className="step-rail">
        <div className="step-track">
          <div className="step-fill" />
        </div>
        {steps.map((s, i) => (
          <span key={s.value} className={`step-dot${i <= at ? ' passed' : ''}`} style={{ '--i': i } as CSSProperties} />
        ))}
        <input
          type="range"
          min={0}
          max={last}
          step={1}
          value={shown}
          disabled={disabled}
          aria-label={label}
          aria-valuetext={at < 0 ? 'не выбрана' : steps[at].label}
          onChange={(e) => pick(Number(e.currentTarget.value))}
          // nothing chosen and the click lands on the hidden knob's place: the value does not change, `change` stays silent
          onClick={(e) => pick(Number(e.currentTarget.value))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') pick(Number(e.currentTarget.value));
          }}
        />
      </div>
      <div className="step-labels" aria-hidden="true">
        {steps.map((s, i) => (
          <span key={s.value} className={i === at ? 'on' : undefined} onClick={() => pick(i)}>
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
}
