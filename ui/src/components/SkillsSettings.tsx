/**
 * «Настройки» → «Встроенные скиллы» (T-351, ui/design/settings.md): temporary toggle for optional built-in QED skills
 * without deleting their source files or templates, plus a protected read-only list of core board skills.
 */
import { CORE_SKILLS, OPTIONAL_SKILLS, type OptionalSkillName } from '@shared/api';
import { BUILTIN_SKILL_HINT, BUILTIN_SKILL_LABEL, CORE_SKILL_BADGE_LABEL } from '@shared/labels';
import { OLD_SERVER, noDisabledSkills, toggleBuiltinSkill } from '../settings';
import { useStore, type UiState } from '../store';
import { SettingRow } from './Settings';

const ON_OFF_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: false, label: 'Выкл' },
  { value: true, label: 'Вкл' },
];

function saveError(e: UiState['settingsSaveError']): string | null {
  return e && e.keys.includes('disabled_skills') ? `Не сохранено: ${e.message}` : null;
}

export interface OptionalSkillsViewProps {
  /** null while settings are loading, unavailable or served by a pre-T-351 server */
  disabledSkills: readonly OptionalSkillName[] | null;
  /** read error, old-server notice or refused save line */
  problem: string | null;
  /** true when controls cannot be toggled (loading, read error or old server) */
  blocked: boolean;
  onToggle: (name: OptionalSkillName, enabled: boolean) => void;
}

/** Optional built-in skills: one-click «Выкл | Вкл» segment per skill. */
export function OptionalSkillsView({ disabledSkills, problem, blocked, onToggle }: OptionalSkillsViewProps) {
  return (
    <>
      {problem && (
        <div className="set-row" role="alert">
          <span className="set-hint set-err">{problem}</span>
        </div>
      )}
      {OPTIONAL_SKILLS.map((name) => {
        const enabled = disabledSkills ? !disabledSkills.includes(name) : null;
        return (
          <SettingRow
            key={name}
            label={
              <span className="skill-name">
                <span>{BUILTIN_SKILL_LABEL[name]}</span>
                <span className="chip mono quiet">/{name}</span>
              </span>
            }
            hint={BUILTIN_SKILL_HINT[name]}
          >
            <div className="seg" role="radiogroup" aria-label={BUILTIN_SKILL_LABEL[name]}>
              {ON_OFF_STEPS.map((step) => (
                <button
                  key={String(step.value)}
                  type="button"
                  role="radio"
                  aria-checked={enabled === step.value}
                  className={enabled === step.value ? 'on' : ''}
                  disabled={blocked || enabled === null}
                  onClick={() => onToggle(name, step.value)}
                >
                  {step.label}
                </button>
              ))}
            </div>
          </SettingRow>
        );
      })}
    </>
  );
}

/** Store-connected optional built-in skills section. */
export function OptionalSkillsRows() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(useStore((s) => s.settingsSaveError));
  const old = !!settings && noDisabledSkills(settings);
  const blocked = !settings || !!error || old;
  const disabledSkills = !blocked ? (settings.settings.disabled_skills ?? []) : null;
  return (
    <OptionalSkillsView
      disabledSkills={disabledSkills}
      problem={error ?? (old ? OLD_SERVER : refused)}
      blocked={blocked}
      onToggle={toggleBuiltinSkill}
    />
  );
}

/** Core board skills: always enabled, shown with a non-interactive badge instead of a toggle. */
export function CoreSkillsRows() {
  return (
    <>
      {CORE_SKILLS.map((name) => (
        <SettingRow
          key={name}
          label={
            <span className="skill-name">
              <span>{BUILTIN_SKILL_LABEL[name]}</span>
              <span className="chip mono quiet">/{name}</span>
            </span>
          }
          hint={BUILTIN_SKILL_HINT[name]}
        >
          <span className="chip quiet">{CORE_SKILL_BADGE_LABEL}</span>
        </SettingRow>
      ))}
    </>
  );
}
