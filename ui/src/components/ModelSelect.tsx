/**
 * A choice of model (ui/design/settings.md §«Модель и глубина для названий и связей», ui/design/session-model.md): the person's
 * profiles, the providers' models, Claude Code's models (`pickGroups`, T-211) — the chat menu's list. A native <select>
 * drawn like a button: the browser opens the list, keys and screen readers come with it, and in a modal window nothing
 * has to be positioned or caught by hand; in Chrome 135+ the open list is drawn too (`appearance: base-select`),
 * elsewhere it is the system one. A value outside the list (gone from the settings, a list not read yet) stays as its
 * own disabled entry; `unset` — an entry for «nothing chosen» (value '').
 */
import type { PickGroup } from '../lib/modelchoice';
import { IcChevronDown } from '../icons2';

export function ModelSelect({
  value,
  groups,
  shown,
  unset,
  onChange,
  label,
  disabled = false,
}: {
  /** the option key (`pickKey`); '' — nothing chosen; null — not known yet */
  value: string | null;
  groups: readonly PickGroup[];
  /** the name of `value` when no option holds it */
  shown: string;
  /** the words of the «nothing chosen» entry; absent — no such entry */
  unset?: string;
  onChange: (key: string) => void;
  /** what is chosen, for screen readers */
  label: string;
  disabled?: boolean;
}) {
  const listed = value !== null && ((value === '' && unset !== undefined) || groups.some((g) => g.options.some((o) => o.key === value)));
  return (
    <span className={`select${disabled ? ' disabled' : ''}`}>
      <select value={value ?? ''} disabled={disabled} aria-label={label} onChange={(e) => onChange(e.currentTarget.value)}>
        {value === null && unset === undefined && <option value="" disabled />}
        {value !== null && !listed && (
          <option value={value} disabled>
            {shown}
          </option>
        )}
        {unset !== undefined && <option value="">{unset}</option>}
        {groups.map((g, i) =>
          g.label === null ? (
            g.options.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))
          ) : (
            <optgroup key={`${i}:${g.label}`} label={g.label}>
              {g.options.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          ),
        )}
      </select>
      <IcChevronDown size={16} />
    </span>
  );
}
