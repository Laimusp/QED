/**
 * Shared primitives, section types, reusable form controls and small helpers for the Settings screen
 * (ui/design/settings.md). Kept free of section imports so individual settings screens can import `SettingRow`
 * and `outside` directly without circular dependencies through `Settings.tsx`.
 */
import { useId, useState, type ComponentType, type MouseEvent, type ReactNode } from 'react';
import {
  AGENT_KINDS,
  EFFORT_LEVELS,
  type AgentKind,
  type EffortLevel,
  type ModelOption,
  type ModelProfile,
  type ModelsResponse,
  type Provider,
} from '@shared/api';
import { EFFORT_LABEL, MODELS_PROBLEM_LABEL } from '@shared/labels';
import { IcClose, type IconProps } from '../../icons2';
import { mainAgentOf } from '../../lib/agent';
import { PHONE_QUERY } from '../../lib/mobile';
import { pickKey, type ModelPick, type PickGroup } from '../../lib/modelchoice';
import { choose } from '../../settings';
import { useStore, type UiState } from '../../store';
import { Switch, canTriggerRowToggle } from '../Switch';
import { useMedia } from '../useMedia';

export interface SettingsSection {
  /** stable key */
  id: string;
  /** section label above the rows; none — an untitled card */
  title?: string;
  /** one line between the label and the rows: what the section is about (most sections need none) */
  note?: string;
  /** the rows of the section: one or more <SettingRow> (a component, so it can read the store) */
  Body: ComponentType;
  /** a hook: false — the section is not drawn at all; absent — always */
  useShown?: () => boolean;
  /** the list of one agent's own rows (T-243, T-249): `agentOrder` places the main agent's first */
  agent?: AgentKind;
  /** true when `Body` renders its own `.set-list` / `<section>` cards directly */
  bare?: boolean;
}

/**
 * The sections in the order they are drawn (T-249): the agents' own lists take their places in the order the main agent
 * first, then the order of `AGENT_KINDS`; every other section stays where it is.
 */
export function agentOrder(sections: readonly SettingsSection[], main: AgentKind): SettingsSection[] {
  const rank = (a: AgentKind) => (a === main ? -1 : AGENT_KINDS.indexOf(a));
  const agents = sections.filter((s) => s.agent).sort((a, b) => rank(a.agent!) - rank(b.agent!));
  let i = 0;
  return sections.map((s) => (s.agent ? agents[i++] : s));
}

/** Order of collapsible model/effort summary rows in «Агенты и модели»: main agent first, remaining agents, then «Названия и связи задач». */
export function agentSummaryOrder(main: AgentKind): Array<AgentKind | 'link'> {
  const rest = AGENT_KINDS.filter((a) => a !== main);
  return [main, ...rest, 'link'];
}

/** What a theme acts on: all projects (`~/.qed/settings.json`), this computer/device (browser), the open project. */
export type SettingsScope = 'app' | 'local' | 'project';
/** Default order of sidebar groups on PC and permitted devices. */
export const SETTINGS_SCOPES: readonly SettingsScope[] = ['app', 'local', 'project'];

/** Sidebar scope order: paired devices without the «Настройки» right put editable local & project settings first. */
export function scopesFor(canSettings: boolean): readonly SettingsScope[] {
  return canSettings ? SETTINGS_SCOPES : ['local', 'project', 'app'];
}

/** One theme of the window: a row of the column (of the phone's list), its sections on the right. */
export interface SettingsTheme {
  /** stable key (the store's `settingsTheme`) */
  id: string;
  /** the row in the column, the heading of the page */
  title: string;
  scope: SettingsScope;
  /** 16 px icons2 glyph shown beside the title in the sidebar and phone list */
  icon?: ComponentType<IconProps>;
  /** one or more lists of rows; a theme of one list gives it no title */
  sections: SettingsSection[];
  /** a hook: false — no row in the column (a part this board does not have); absent — always */
  useShown?: () => boolean;
}

export const effortSteps = (levels: readonly EffortLevel[]) => levels.map((value) => ({ value, label: EFFORT_LABEL[value] }));
export const EFFORT_STEPS = effortSteps(EFFORT_LEVELS);

/** Why a slider of effort is greyed out: the chosen model has no levels. */
export const NO_EFFORT = 'У модели нет глубины';

/** A line of words for a hint: a sentence starts with a capital. */
export const sentence = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** The refused save of one of `keys`, as a line for its row; null — none. */
export function saveError(e: UiState['settingsSaveError'], keys: string[]): string | null {
  return e && e.keys.some((k) => keys.includes(k)) ? `Не сохранено: ${e.message}` : null;
}

/** The main agent of the board (T-243). */
export const useMainAgent = (): AgentKind => useStore((s) => mainAgentOf(s.settings));

/** The place of the panel and «Сессии» are the PC's: the phone has its own panel (it takes the whole screen). */
export function usePcShown(): boolean {
  return !useMedia(PHONE_QUERY);
}

/** Keeps a freshly expanded collapsible block visible inside `.set-page` without hiding its header. */
export function revealExpanded(button: HTMLButtonElement | null): void {
  if (!button) return;
  requestAnimationFrame(() => {
    const page = button.closest<HTMLElement>('.set-page');
    const detail = button.nextElementSibling as HTMLElement | null;
    if (!page || !detail) return;
    const pageRect = page.getBoundingClientRect();
    const detailRect = detail.getBoundingClientRect();
    if (detailRect.bottom <= pageRect.bottom) return;
    const headerRect = button.getBoundingClientRect();
    const needed = detailRect.bottom - pageRect.bottom + 12;
    page.scrollTop += Math.max(0, Math.min(needed, headerRect.top - pageRect.top - 8));
  });
}

export function modelsProblem(models: ModelsResponse | null): string | null {
  return models?.problem && !models.models.length ? sentence(MODELS_PROBLEM_LABEL[models.problem] ?? MODELS_PROBLEM_LABEL.failed) : null;
}

export function pickGone(
  pick: ModelPick | null,
  groups: readonly PickGroup[],
  models: readonly ModelOption[],
  profiles: readonly ModelProfile[] | null,
  providers: readonly Provider[] | null,
): string | null {
  if (!pick) return null;
  const key = pickKey(pick);
  if (groups.some((g) => g.options.some((o) => o.key === key))) return null;
  if ('profile' in pick) return profiles && providers ? 'Этой модели больше нет в выборе → выбери другую.' : null;
  return models.length && pick.model ? 'Этой модели нет в списке Claude Code → выбери другую.' : null;
}

/**
 * One setting: label and optional hint on the left, control on the right (under the text when narrow or `wide`).
 * `rowKey` attaches `data-row` for search navigation, scrolling and soft highlight.
 */
export function SettingRow({
  label,
  hint,
  wide = false,
  className,
  rowKey,
  onToggle,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  wide?: boolean;
  className?: string;
  rowKey?: string;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div
      className={`set-row${wide ? ' wide' : ''}${onToggle ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
      data-row={rowKey}
      role="group"
      aria-labelledby={id}
      aria-describedby={hint ? hintId : undefined}
      onClick={
        onToggle
          ? (e) => {
              if (canTriggerRowToggle(e)) onToggle();
            }
          : undefined
      }
    >
      <div className="set-text">
        <span className="set-label" id={id}>
          {label}
        </span>
        {hint && (
          <span className="set-hint" id={hintId}>
            {hint}
          </span>
        )}
      </div>
      {children && <div className="set-control">{children}</div>}
    </div>
  );
}

export function CloseButton({ onClose }: { onClose?: () => void }) {
  return (
    <button type="button" className="btn icon ghost" onClick={onClose} title="Закрыть (Esc)" aria-label="Закрыть настройки">
      <IcClose />
    </button>
  );
}

/** Sections one under another in a plain window: the showcase draws rows with it; with none — «Настроек пока нет». */
export function SettingsView({ sections, onClose }: { sections: SettingsSection[]; onClose?: () => void }) {
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        <span className="spacer" />
        <CloseButton onClose={onClose} />
      </div>
      <div className="modal-body">
        {sections.length === 0 ? <div className="empty-line">Настроек пока нет</div> : sections.map((s) => <SectionBlock key={s.id} section={s} />)}
      </div>
    </div>
  );
}

const always = () => true;

/** One section; its own component so `useShown` is called in the same place on every render. */
export function SectionBlock({ section: { title, note, Body, useShown = always, bare = false } }: { section: SettingsSection }) {
  if (!useShown()) return null;
  if (bare) return <Body />;
  return (
    <section className="set-section">
      {title && <h3 className="section-label">{title}</h3>}
      {note && <p className="set-note">{note}</p>}
      <div className="set-list">
        <Body />
      </div>
    </section>
  );
}

/** A press outside the window's box lands on the dialog element itself (its ::backdrop). The edit window (EditTask.tsx) uses it too. */
export function outside(e: MouseEvent<HTMLDialogElement>): boolean {
  if (e.target !== e.currentTarget) return false;
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}

export type TextPreference = 'blocked_mcps' | 'time_zone' | 'agy_bridge_family' | 'update_source';

export function PreferenceText({ field, rowKey, label, hint, placeholder }: { field: TextPreference; rowKey: string; label: string; hint: string; placeholder?: string }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const error = saveError(useStore((s) => s.settingsSaveError), [field]);
  const [draft, setDraft] = useState<string | null>(null);
  if (saved === undefined) return null;
  const value = Array.isArray(saved) ? saved.join(', ') : (saved ?? '');
  return (
    <SettingRow label={label} rowKey={rowKey} wide hint={error ? <span className="set-err">{error}</span> : hint}>
      <form
        className="remote-key"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft === null) return;
          const next = draft.trim();
          if (field === 'blocked_mcps') choose({ blocked_mcps: [...new Set(next.split(/[,\s]+/).filter(Boolean))] });
          else choose({ [field]: next || null });
          setDraft(null);
        }}
      >
        <input
          aria-label={label}
          className="input"
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          value={draft ?? value}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

export type StorageDirPreference = 'projects_dir' | 'artifacts_dir';

export function StorageDirInput({
  field,
  rowKey,
  effectiveField,
  label,
  defaultHint,
}: {
  field: StorageDirPreference;
  rowKey: string;
  effectiveField: 'effective_projects_dir' | 'effective_artifacts_dir';
  label: string;
  defaultHint: string;
}) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const effective = useStore((s) => s.settings?.[effectiveField]);
  const error = saveError(useStore((s) => s.settingsSaveError), [field]);
  const [draft, setDraft] = useState<string | null>(null);
  if (saved === undefined) return null;
  const value = saved ?? '';
  const suffix = field === 'artifacts_dir' ? ' (reports/ и scratch/)' : '';
  const hint = error ? (
    <span className="set-err">{error}</span>
  ) : !value && effective ? (
    `${defaultHint}: ${effective}${suffix}`
  ) : effective && effective !== value ? (
    `Сейчас: ${effective}${suffix}. Пустое поле возвращает автовыбор`
  ) : (
    `Пустое поле возвращает автовыбор${suffix ? '; внутри reports/ и scratch/' : ''}`
  );
  return (
    <SettingRow label={label} rowKey={rowKey} wide hint={hint}>
      <form
        className="remote-key"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft === null) return;
          const next = draft.trim();
          choose({ [field]: next || null });
          setDraft(null);
        }}
      >
        <input
          aria-label={label}
          className="input"
          placeholder={effective ?? 'Автовыбор'}
          autoComplete="off"
          spellCheck={false}
          value={draft ?? value}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && draft !== null) {
              e.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <button className="btn" type="submit" disabled={draft === null || draft.trim() === value}>
          Сохранить
        </button>
      </form>
    </SettingRow>
  );
}

export type SwitchPreference =
  | 'git_skip_hooks'
  | 'git_trust_directories'
  | 'updates_enabled'
  | 'auto_restart'
  | 'agent_permissions'
  | 'board_subagents'
  | 'subagent_delivery'
  | 'protect_home_root';

export function PreferenceSwitch({ field, rowKey, label, hint, rowToggle = false }: { field: SwitchPreference; rowKey: string; label: string; hint?: string; rowToggle?: boolean }) {
  const saved = useStore((s) => s.settings?.settings[field]);
  const settingsError = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const error = settingsError ?? saveError(saveErr, [field]);
  if (saved === undefined) return null;
  const on = settingsError ? null : saved === true || saved === 'full' || saved === 'events';
  const apply = (next: boolean) =>
    choose(
      field === 'agent_permissions'
        ? { agent_permissions: next ? 'full' : 'safe' }
        : field === 'subagent_delivery'
          ? { subagent_delivery: next ? 'events' : 'wait' }
          : { [field]: next },
    );
  return (
    <SettingRow
      label={label}
      rowKey={rowKey}
      hint={error ? <span className="set-err">{error}</span> : hint}
      className="has-switch"
      onToggle={rowToggle && on !== null ? () => apply(!on) : undefined}
    >
      <Switch checked={on} label={label} onChange={apply} />
    </SettingRow>
  );
}
