/**
 * Interactive fine-tuning of limits display (T-364): hide/show whole agents (Antigravity, Codex, Claude) and
 * individual windows within each agent, pin windows for the wide header (>= 1600 px), switch header mode
 * («По сессии | Один агент»), and reset back to defaults. Shared between the in-place card mode (Limits,
 * HelperLimits, LimitsMini) and «Настройки → Сессии».
 */
import { AGENT_KINDS, isAgentKind, type AgentKind } from '@shared/api';
import { AGENT_LABEL } from '@shared/labels';
import { IcPin } from '../icons2';
import { headerLimitAgent, mainAgentOf } from '../lib/agent';
import { helperTitle } from '../lib/helpers';
import {
  buildLimitsCatalog,
  hasLimitsCustomizations,
  limitsVisibilityOf,
  pctText,
  type LimitCatalogAgent,
} from '../lib/limits';
import { PHONE_QUERY } from '../lib/mobile';
import {
  OLD_SERVER,
  noHeaderLimits,
  noLimitsVisibility,
  resetLimitsVisibility,
  setLimitsAgent,
  setLimitsDynamic,
  toggleLimitsAgent,
  toggleLimitsHeaderWindow,
  toggleLimitsWindow,
} from '../settings';
import { useCanSettings } from '../remote/RemoteSection';
import { useStore } from '../store';
import { useHelperLimitsShown } from './HelperLimits';
import { useClock } from './LimitBar';
import { useMedia } from './useMedia';

const HEADER_MODE_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: true, label: 'По сессии' },
  { value: false, label: 'Один агент' },
];

/** Accessible tactile switch (`role="switch"`, target >= 32 px on desktop, >= 44 px on touch). */
export function LimitsSwitch({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`lim-switch${checked ? ' on' : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="lim-switch-track" aria-hidden="true">
        <span className="lim-switch-thumb" />
      </span>
    </button>
  );
}

export interface LimitsCustomizeViewProps {
  catalog: readonly LimitCatalogAgent[];
  plans?: ReadonlyMap<AgentKind, string>;
  /** null while settings are loading or on an older server */
  dynamic: boolean | null;
  fixedAgent: AgentKind;
  hasCustomizations: boolean;
  /** true inside limits cards (shows quick «В шапке» switcher); false in Settings → Сессии (already right above) */
  showHeaderMode?: boolean;
  disabled?: boolean;
  headerModeDisabled?: boolean;
  problem?: string | null;
  onDynamic?: (on: boolean) => void;
  onFixedAgent?: (agent: AgentKind) => void;
  onToggleAgent: (agent: AgentKind, visible: boolean) => void;
  onToggleWindow: (agent: AgentKind, key: string, visible: boolean) => void;
  onTogglePin: (agent: AgentKind, key: string, pinned: boolean) => void;
  onReset: () => void;
}

/** Pure customizable view: used inside cards, Settings → Сессии, showcase and tests. */
export function LimitsCustomizeView({
  catalog,
  plans,
  dynamic,
  fixedAgent,
  hasCustomizations,
  showHeaderMode = true,
  disabled = false,
  headerModeDisabled = false,
  problem = null,
  onDynamic,
  onFixedAgent,
  onToggleAgent,
  onToggleWindow,
  onTogglePin,
  onReset,
}: LimitsCustomizeViewProps) {
  return (
    <div className={`lc-cfg${showHeaderMode ? ' in-card' : ' in-settings'}`}>
      {showHeaderMode ? (
        <div className="lc-cfg-top">
          <div className="lc-cfg-top-head">
            <span className="lc-cfg-label">В шапке</span>
            {hasCustomizations && (
              <button
                type="button"
                className="btn ghost sm lc-reset"
                disabled={disabled}
                onClick={onReset}
                title="Показать все агенты и окна"
              >
                Сбросить
              </button>
            )}
          </div>
          <div className="seg lc-cfg-seg" role="radiogroup" aria-label="Лимиты в шапке">
            {HEADER_MODE_STEPS.map((p) => (
              <button
                key={String(p.value)}
                type="button"
                role="radio"
                aria-checked={dynamic === p.value}
                className={dynamic === p.value ? 'on' : ''}
                disabled={headerModeDisabled || dynamic === null}
                onClick={() => onDynamic?.(p.value)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {dynamic === false && (
            <div className="seg lc-cfg-seg lc-cfg-agents-seg" role="radiogroup" aria-label="Агент в шапке">
              {AGENT_KINDS.map((a) => (
                <button
                  key={a}
                  type="button"
                  role="radio"
                  aria-checked={fixedAgent === a}
                  className={fixedAgent === a ? 'on' : ''}
                  disabled={headerModeDisabled}
                  onClick={() => onFixedAgent?.(a)}
                >
                  {AGENT_LABEL[a]}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        hasCustomizations && (
          <div className="lc-cfg-bar">
            <button
              type="button"
              className="btn sm lc-reset"
              disabled={disabled}
              onClick={onReset}
              title="Показать все агенты и окна"
            >
              Сбросить скрытие и закрепления
            </button>
          </div>
        )
      )}

      {problem && <div className="lc-problem">{problem}</div>}

      <div className="hl-sections lc-cfg-list">
        {catalog.map((entry) => {
          const title = helperTitle(entry.agent, plans?.get(entry.agent));
          return (
            <section
              key={entry.agent}
              className={`hl-model lc-cfg-agent${entry.visible ? '' : ' is-off'}`}
              aria-label={title}
            >
              <div className="hl-model-head lc-cfg-agent-head">
                <div className="lc-cfg-agent-info">
                  <span className="hl-model-title">{title}</span>
                  {!entry.visible && <span className="lc-cfg-off-note">скрыт</span>}
                </div>
                <LimitsSwitch
                  checked={entry.visible}
                  label={`Показывать лимиты ${AGENT_LABEL[entry.agent]}`}
                  disabled={disabled}
                  onChange={(next) => onToggleAgent(entry.agent, next)}
                />
              </div>
              {entry.visible && (
                <div className="lc-cfg-wins">
                  {entry.windows.map((w) => {
                    const pinTitle = w.pinned ? 'Убрать закрепление в шапке' : 'Закрепить в шапке (экран от 1600 px)';
                    return (
                      <div key={w.key} className={`lc-cfg-win${w.visible ? '' : ' is-off'}`}>
                        <div className="lc-cfg-win-main">
                          <span className="lc-cfg-win-name">{w.label}</span>
                          {w.used != null && <span className="lc-cfg-win-pct">{pctText(w.used)}</span>}
                        </div>
                        <div className="lc-cfg-win-ctl">
                          <button
                            type="button"
                            className={`lc-pin${w.pinned && w.visible ? ' on' : ''}`}
                            aria-pressed={w.pinned}
                            aria-label={`${pinTitle}: ${w.label}`}
                            title={pinTitle}
                            disabled={disabled || !w.visible}
                            onClick={() => onTogglePin(entry.agent, w.key, !w.pinned)}
                          >
                            <IcPin size={16} filled={w.pinned} />
                          </button>
                          <LimitsSwitch
                            checked={w.visible}
                            label={`Показывать окно ${w.label}`}
                            disabled={disabled}
                            onChange={(next) => onToggleWindow(entry.agent, w.key, next)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

const VISIBILITY_KEYS = ['limits_hidden_agents', 'limits_hidden_windows', 'limits_header_windows', 'limits_dynamic', 'limits_agent'];

/** Connected customization panel: wired to board settings store and live limits. */
export function LimitsCustomize({ showHeaderMode = true }: { showHeaderMode?: boolean }) {
  const settings = useStore((s) => s.settings);
  const settingsError = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const claudeLimits = useStore((s) => s.limits);
  const helpers = useStore((s) => s.helpers);
  const sessions = useStore((s) => s.sessions);
  const tasks = useStore((s) => s.tasks);
  const selected = useStore((s) => s.selected);
  const view = useStore((s) => s.view);
  const dock = useStore((s) => s.dock);
  const phone = useMedia(PHONE_QUERY);
  const canSettings = useCanSettings();
  const models = useHelperLimitsShown();
  const now = useClock();

  const oldVis = !!settings && noLimitsVisibility(settings);
  const oldHeader = !!settings && noHeaderLimits(settings);
  const refused = saveErr && saveErr.keys.some((k) => VISIBILITY_KEYS.includes(k)) ? `Не сохранено: ${saveErr.message}` : null;
  const problem = settingsError ?? (oldVis ? OLD_SERVER : refused);

  // Order starts from preferred agent ignoring hidden state so toggling an agent never jumps cards under the cursor.
  const leadAgent = showHeaderMode
    ? headerLimitAgent({ settings, sessions, tasks, selected, view, dock, phone })
    : mainAgentOf(settings);
  const visibility = limitsVisibilityOf(settings);
  const catalog = buildLimitsCatalog({
    leadAgent,
    visibility,
    claudeLimits,
    helperLimits: models.list,
    helpers,
    sessionAgents: settings?.session_agents,
    now,
  });

  const fixedAgent =
    settings && !oldHeader && isAgentKind(settings.settings.limits_agent)
      ? settings.settings.limits_agent
      : mainAgentOf(settings);
  const dynamic = settings && !settingsError && !oldHeader ? settings.settings.limits_dynamic : null;
  const disabled = !canSettings || !settings || !!settingsError || oldVis;
  const headerModeDisabled = !canSettings || !settings || !!settingsError || oldHeader;

  return (
    <LimitsCustomizeView
      catalog={catalog}
      plans={models.plans}
      dynamic={dynamic}
      fixedAgent={fixedAgent}
      hasCustomizations={hasLimitsCustomizations(visibility)}
      showHeaderMode={showHeaderMode}
      disabled={disabled}
      headerModeDisabled={headerModeDisabled}
      problem={problem}
      onDynamic={setLimitsDynamic}
      onFixedAgent={setLimitsAgent}
      onToggleAgent={toggleLimitsAgent}
      onToggleWindow={toggleLimitsWindow}
      onTogglePin={toggleLimitsHeaderWindow}
      onReset={resetLimitsVisibility}
    />
  );
}
