/**
 * «Настройки» → «Ревью» (T-395, ui/design/other-models.md):
 * One recessed list with 3 compact expandable rows (Codex, Antigravity, Claude Code) and an independent neutral
 * toggle switch on the right controlling default participation in review.
 */
import { Fragment, useEffect, useId, useState, type ReactNode } from 'react';
import {
  AGY_EFFORTS,
  CODEX_EFFORTS,
  EFFORT_LEVELS,
  HELPER_IDS,
  isAgyEffort,
  isCodexEffort,
  isEffortLevel,
  type AgyModel,
  type AgyModelsResponse,
  type CodexModel,
  type EffortLevel,
  type HelperId,
  type HelperInfo,
  type HelperLimitsResponse,
  type LimitsResponse,
  type ModelOption,
} from '@shared/api';
import {
  AGY_EFFORT_LABEL,
  EFFORT_LABEL,
  HELPER_INSTALL_HINT,
  HELPER_LABEL,
  HELPER_LOGIN_HINT,
  MODEL_DEFAULT_LABEL,
  modelLabel,
} from '@shared/labels';
import { agyChoice, agyEffortShown, agyEffortSteps, agyFamiliesOfIds, agyLevels, agyModelGroupsOf, agyModelOf } from '../lib/agy';
import { CODEX_MODEL_UNSET_LABEL, codexEffortShown, codexEffortSteps, codexLevels } from '../lib/codex';
import {
  REVIEW_AGENT_LABEL,
  effectiveHelperAuth,
  reviewAgentIssue,
  reviewAgentSummary,
  sentence,
} from '../lib/helpers';
import { PHONE_QUERY } from '../lib/mobile';
import { cancelCodexLogin, codexLogin, connectHelper, loadHelpers, setHelperEffort, setHelperEnabled, setHelperModel } from '../helpers';
import { IcChevronDown, IcChevronRight, IcHarness } from '../icons2';
import { clock } from '../lib/time';
import { isDevice, useAccess } from '../remote/access';
import { loadAgyModels, loadCodexModels, loadModels } from '../settings';
import { useStore } from '../store';
import { useExpandOnJump } from './settingsNav';
import { StepSlider } from './StepSlider';
import { Switch } from './Switch';
import { useMedia } from './useMedia';

/** Commands a person types in a terminal: set in mono, the rest of the line stays words. */
const COMMAND_RE = /(npm install -g @openai\/codex|codex login|\bagy\b|\bclaude\b(?!\.)|\/login)/g;
export function withCommands(text: string): ReactNode {
  const parts = text.split(COMMAND_RE);
  return parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <Fragment key={i}>{p}</Fragment>));
}

export type ReviewRowAction = 'login' | 'cancel-login' | 'recheck';

export interface HelperRowsProps {
  helpers: readonly HelperInfo[];
  limits: HelperLimitsResponse | null;
  claudeLimits?: LimitsResponse | null;
  now: number;
  phone?: boolean;
  busy?: Partial<Record<HelperId, boolean>>;
  errors?: Partial<Record<HelperId, string | null>>;
  modelErrors?: Partial<Record<HelperId, boolean>>;
  onToggle: (id: HelperId, enabled: boolean) => void;
  onAction: (id: HelperId, action: ReviewRowAction) => void;
  onModel: (id: HelperId, model: string | null) => void;
  onEffort?: (id: HelperId, effort: string | null) => void;
  claudeModels?: readonly ModelOption[] | null;
  codexModels?: readonly CodexModel[] | null;
  agyModels?: readonly AgyModel[] | null;
  agyDefault?: AgyModelsResponse['default'];
}

/** Codex's login started from the board: where to go (and the code to type, from another device). */
function LoginLine({ h }: { h: HelperInfo }) {
  const login = h.login;
  if (!login) return null;
  const until = login.expires_at ? clock(login.expires_at) : '';
  if (login.code) {
    return (
      <span className="set-hint hl-login">
        Открой{' '}
        <a href={login.url} target="_blank" rel="noopener noreferrer">
          {login.url.replace(/^https?:\/\//, '')}
        </a>{' '}
        и введи код
        <span className="hl-code-line">
          <span className="hl-code">{login.code}</span>
          {until && <span className="hl-until">действует до {until}</span>}
        </span>
      </span>
    );
  }
  return (
    <span className="set-hint hl-login">
      Войди в OpenAI ·{' '}
      <a href={login.url} target="_blank" rel="noopener noreferrer">
        открыть страницу
      </a>
    </span>
  );
}

function agyFamilies(h: HelperInfo, props: HelperRowsProps): AgyModel[] {
  const own = props.agyModels?.filter((m) => !m.provider);
  return own?.length ? own : agyFamiliesOfIds(h.models ?? []);
}

function AgyModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const families = agyFamilies(h, props);
  const value = agyChoice(h.model, null, families).model ?? '';
  const listed = !value || !!agyModelOf(value, families);
  const wait = !!props.busy?.[h.id];
  const groups = agyModelGroupsOf(families);
  return (
    <div className="rv-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <span className="rv-row-label" id={id}>
        Модель
      </span>
      <span className={`select${wait ? ' disabled' : ''}`}>
        <select value={value} disabled={wait} aria-label={`Модель ${REVIEW_AGENT_LABEL[h.id]} для ревью`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
          <option value="">Самая сильная</option>
          {!listed && (
            <option value={value} disabled>
              {value}
            </option>
          )}
          {groups.map((g) =>
            g.name ? (
              <optgroup key={g.name} label={g.name}>
                {g.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </optgroup>
            ) : (
              g.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))
            ),
          )}
        </select>
        <IcChevronDown size={16} />
      </span>
    </div>
  );
}

function ClaudeModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const models = (props.claudeModels ?? []).filter((m) => m.value !== 'default');
  const value = h.model ?? '';
  const listed = !value || models.some((m) => m.value === value);
  const wait = !!props.busy?.[h.id];
  return (
    <div className="rv-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <span className="rv-row-label" id={id}>
        Модель
      </span>
      <span className={`select${wait ? ' disabled' : ''}`}>
        <select value={value} disabled={wait} aria-label={`Модель ${REVIEW_AGENT_LABEL[h.id]} для ревью`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
          <option value="">{MODEL_DEFAULT_LABEL}</option>
          {!listed && (
            <option value={value} disabled>
              {modelLabel(value, props.claudeModels ?? [])}
            </option>
          )}
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.name}
            </option>
          ))}
        </select>
        <IcChevronDown size={16} />
      </span>
    </div>
  );
}

function CodexModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const models = (props.codexModels ?? []).filter((m) => !m.provider);
  const value = h.model ?? '';
  const listed = !value || models.some((m) => m.value === value);
  const wait = !!props.busy?.[h.id];
  return (
    <div className="rv-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <span className="rv-row-label" id={id}>
        Модель
      </span>
      <span className={`select${wait ? ' disabled' : ''}`}>
        <select value={value} disabled={wait} aria-label={`Модель ${REVIEW_AGENT_LABEL[h.id]} для ревью`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
          <option value="">{CODEX_MODEL_UNSET_LABEL}</option>
          {!listed && (
            <option value={value} disabled>
              {value}
            </option>
          )}
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.name}
            </option>
          ))}
        </select>
        <IcChevronDown size={16} />
      </span>
    </div>
  );
}

function SliderRow<T extends string>({
  label,
  aria,
  hint,
  rowKey,
  steps,
  value,
  disabled,
  onChange,
}: {
  label: string;
  aria: string;
  hint?: string;
  rowKey?: string;
  steps: ReadonlyArray<{ value: T; label: string }>;
  value: T | null;
  disabled: boolean;
  onChange: (v: T) => void;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="rv-row rv-scale" data-row={rowKey} role="group" aria-labelledby={id} aria-describedby={hint ? hintId : undefined}>
      <div className="set-text">
        <span className="rv-row-label" id={id}>
          {label}
        </span>
        {hint && (
          <span className="set-hint" id={hintId}>
            {hint}
          </span>
        )}
      </div>
      {steps.length > 0 && (
        <div className="rv-slider-wrap">
          <StepSlider steps={steps} value={value} onChange={onChange} label={aria} disabled={disabled} />
        </div>
      )}
    </div>
  );
}

function claudeLevels(value: string, models: readonly ModelOption[]): { levels: readonly EffortLevel[]; noEffort: boolean } {
  const m = models.find((x) => x.value === (value || 'default'));
  if (m && !m.efforts.length) return { levels: [], noEffort: true };
  return { levels: m?.efforts.length ? m.efforts : EFFORT_LEVELS, noEffort: false };
}

function ClaudeEffortRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const l = claudeLevels(h.model ?? '', props.claudeModels ?? []);
  const chosen = isEffortLevel(h.effort) ? h.effort : null;
  const value = l.noEffort || !chosen ? null : l.levels.includes(chosen) ? chosen : null;
  const unknown = l.noEffort && props.modelErrors?.claude;
  const hint = l.noEffort ? 'У модели нет глубины' : chosen && !value ? `Нет «${EFFORT_LABEL[chosen]}» — Claude Code выберет сам` : undefined;
  return (
    <SliderRow
      label="Глубина размышлений"
      aria={`Глубина размышлений ${REVIEW_AGENT_LABEL[h.id]} для ревью`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={(unknown ? EFFORT_LEVELS : l.levels).map((v) => ({ value: v, label: EFFORT_LABEL[v] }))}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

function AgyEffortRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const families = agyFamilies(h, props);
  const pick = agyChoice(h.model, isAgyEffort(h.effort) ? h.effort : null, families);
  const l = agyLevels(
    pick.model,
    families,
    props.agyDefault ?? (families[0]?.efforts.length ? { model: families[0].id, effort: families[0].default_effort ?? 'high' } : undefined),
  );
  const chosen = pick.effort;
  const value = agyEffortShown(chosen, l);
  const unknown = l.noEffort && (!props.agyModels?.length || props.modelErrors?.antigravity);
  const hint = l.noEffort
    ? 'У модели нет глубины'
    : chosen && chosen !== value
      ? `Нет «${AGY_EFFORT_LABEL[chosen]}»${value ? ` — будет «${AGY_EFFORT_LABEL[value]}»` : ''}`
      : undefined;
  return (
    <SliderRow
      label="Глубина размышлений"
      aria={`Глубина размышлений ${REVIEW_AGENT_LABEL[h.id]} для ревью`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={agyEffortSteps(unknown ? AGY_EFFORTS : l.levels)}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

function CodexEffortRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const models = (props.codexModels ?? []).filter((m) => !m.provider);
  const l = codexLevels(h.model, models);
  const chosen = isCodexEffort(h.effort) ? h.effort : null;
  const value = codexEffortShown(chosen, l);
  const unknown = l.noEffort && props.modelErrors?.codex;
  const hint = l.noEffort ? 'У модели нет глубины' : chosen && chosen !== value ? 'Нет такой глубины — Codex возьмёт свою' : undefined;
  return (
    <SliderRow
      label="Глубина размышлений"
      aria={`Глубина размышлений ${REVIEW_AGENT_LABEL[h.id]} для ревью`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={codexEffortSteps(unknown ? CODEX_EFFORTS : l.levels)}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

function ReviewAgentRow({
  h,
  open,
  onToggleOpen,
  props,
}: {
  h: HelperInfo;
  open: boolean;
  onToggleOpen: () => void;
  props: HelperRowsProps;
}) {
  const { limits, claudeLimits, now, busy, errors, onToggle, onAction } = props;
  const wait = !!busy?.[h.id];
  const error = errors?.[h.id] ?? null;
  const helperLimit = limits?.helpers.find((l) => l.id === h.id);
  const issue = reviewAgentIssue(h, helperLimit, claudeLimits, now);
  const auth = effectiveHelperAuth(h);
  const summary = reviewAgentSummary(h, {
    claudeModels: props.claudeModels,
    codexModels: props.codexModels,
    agyModels: props.agyModels,
    agyDefault: props.agyDefault,
  });
  const label = REVIEW_AGENT_LABEL[h.id];
  const missing = h.state === 'missing';
  const checking = h.state === 'checking';
  const switchBlocked = wait || (!!issue && !h.enabled);
  const foldId = useId();

  // Issue details shown inside the expanded fold only when there is a problem, active login, or request error
  const issueHint = missing
    ? sentence(HELPER_INSTALL_HINT[h.id])
    : auth === 'no-login' && !h.login
      ? sentence(HELPER_LOGIN_HINT[h.id])
      : h.problem && (auth === 'blocked' || auth === 'failed')
        ? sentence(h.problem)
        : '';
  const showLoginBtn = !missing && h.id === 'codex' && auth === 'no-login' && !h.login;
  const showCancelLogin = !missing && h.id === 'codex' && !!h.login;
  const showRecheck = !missing && !h.login && (auth === 'no-login' || auth === 'blocked' || auth === 'failed');
  const hasStatusRow = !!(issueHint || h.login || error || showLoginBtn || showCancelLogin || showRecheck);

  return (
    <article className={`rv-agent${open ? ' open' : ''}`} data-row={`rev:${h.id}`}>
      <div className="rv-top">
        <button
          type="button"
          className="rv-summary"
          aria-expanded={open}
          aria-controls={foldId}
          onClick={onToggleOpen}
        >
          <span className="harness-mark">
            <IcHarness agent={h.id} size={20} />
          </span>
          <span className="rv-name-col">
            <span className="rv-name">{label}</span>
            {issue ? <small className="rv-warn">{issue}</small> : checking ? <small>Проверяю вход…</small> : null}
          </span>
          {!missing && (
            <span className="rv-values">
              <span>{summary.model}</span>
              <small>{summary.effort}</small>
            </span>
          )}
          <IcChevronRight size={16} />
        </button>
        <div className="rv-sw-wrap">
          <Switch
            checked={h.enabled}
            disabled={switchBlocked}
            label={`${label} по умолчанию для ревью`}
            onChange={(next) => onToggle(h.id, next)}
          />
        </div>
      </div>

      <div className="rv-fold" id={foldId} aria-hidden={!open}>
        <div>
          {hasStatusRow && (
            <div className="rv-row rv-status-row">
              <div className="set-text">
                {issueHint && <span className="set-hint">{withCommands(issueHint)}</span>}
                <LoginLine h={h} />
                {error && <span className="set-hint set-err">{error}</span>}
              </div>
              {(showLoginBtn || showCancelLogin || showRecheck) && (
                <div className="rv-status-actions">
                  {showLoginBtn && (
                    <button type="button" className="btn" disabled={wait} onClick={() => onAction(h.id, 'login')}>
                      Войти
                    </button>
                  )}
                  {showCancelLogin && (
                    <button type="button" className="btn" disabled={wait} onClick={() => onAction(h.id, 'cancel-login')}>
                      Отменить вход
                    </button>
                  )}
                  {showRecheck && (
                    <button type="button" className="btn" disabled={wait} onClick={() => onAction(h.id, 'recheck')}>
                      Проверить снова
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {!missing && h.id === 'codex' && <CodexModelRow h={h} props={props} />}
          {!missing && h.id === 'codex' && h.effort !== undefined && <CodexEffortRow h={h} props={props} />}
          {!missing && h.id === 'antigravity' && <AgyModelRow h={h} props={props} />}
          {!missing && h.id === 'antigravity' && h.effort !== undefined && <AgyEffortRow h={h} props={props} />}
          {!missing && h.id === 'claude' && <ClaudeModelRow h={h} props={props} />}
          {!missing && h.id === 'claude' && h.effort !== undefined && <ClaudeEffortRow h={h} props={props} />}
        </div>
      </div>
    </article>
  );
}

/** Expandable review agent rows in canonical order (Codex, Antigravity, Claude Code). */
export function HelperRows(props: HelperRowsProps) {
  const [openIds, setOpenIds] = useState<Partial<Record<HelperId, boolean>>>({});

  useExpandOnJump(
    (e) => e.kind === 'review-agent',
    (e) => {
      if (e.kind === 'review-agent') setOpenIds((cur) => ({ ...cur, [e.id]: true }));
    },
  );

  const byId = new Map(props.helpers.map((h) => [h.id, h]));
  const ordered = HELPER_IDS.map((id) => byId.get(id)).filter((h): h is HelperInfo => !!h);

  return (
    <div className="rv-section">
      <div className="set-list rv-list">
        {ordered.map((h) => (
          <ReviewAgentRow
            key={h.id}
            h={h}
            open={!!openIds[h.id]}
            onToggleOpen={() => setOpenIds((cur) => ({ ...cur, [h.id]: !cur[h.id] }))}
            props={props}
          />
        ))}
      </div>
      <p className="rv-hint">
        {props.phone
          ? 'На один раз удерживай «Ревью» в задаче.'
          : 'На один раз нажми «Ревью» в задаче правой кнопкой мыши.'}
      </p>
    </div>
  );
}

function useMinuteNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** «Ревью» of the settings window: the store's models and their actions. */
export function OtherModels() {
  const helpers = useStore((s) => s.helpers);
  const limits = useStore((s) => s.helperLimits);
  const claudeLimits = useStore((s) => s.limits);
  const claudeModels = useStore((s) => s.models?.models ?? null);
  const codexModels = useStore((s) => s.codexModels?.models ?? null);
  const agyList = useStore((s) => s.agyModels);
  const claudeError = useStore((s) => !!(s.modelsError || s.models?.problem));
  const codexError = useStore((s) => !!(s.codexModelsError || s.codexModels?.problem));
  const agyError = useStore((s) => !!(s.agyModelsError || s.agyModels?.problem));
  const agyOn = useStore((s) => !!s.helpers?.some((h) => h.id === 'antigravity' && h.state !== 'missing'));
  const phone = useMedia(PHONE_QUERY);
  const device = useAccess(isDevice);
  const now = useMinuteNow();
  const [busy, setBusy] = useState<Partial<Record<HelperId, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<HelperId, string | null>>>({});

  // Refresh installed logins (without toggling defaults) and model lists on mount
  useEffect(() => {
    void loadHelpers(true);
    void loadModels();
    void loadCodexModels();
  }, []);

  useEffect(() => {
    if (agyOn) void loadAgyModels();
  }, [agyOn]);

  if (!helpers) return null;

  const run = async (id: HelperId, call: () => Promise<string | null>) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setErrors((e) => ({ ...e, [id]: null }));
    const failed = await call();
    setBusy((b) => ({ ...b, [id]: false }));
    setErrors((e) => ({ ...e, [id]: failed }));
  };

  const onAction = (id: HelperId, a: ReviewRowAction) => {
    const h = helpers.find((x) => x.id === id);
    switch (a) {
      case 'recheck':
        return void run(id, async () => {
          if (h?.enabled) return connectHelper(id);
          await loadHelpers(true);
          return null;
        });
      case 'login':
        return void run(id, () => codexLogin(device));
      case 'cancel-login':
        return void run(id, () => cancelCodexLogin());
    }
  };

  return (
    <HelperRows
      helpers={helpers}
      limits={limits}
      claudeLimits={claudeLimits}
      now={now}
      phone={phone}
      busy={busy}
      errors={errors}
      modelErrors={{ claude: claudeError, codex: codexError, antigravity: agyError }}
      onToggle={(id, enabled) => void run(id, () => setHelperEnabled(id, enabled))}
      onAction={onAction}
      onModel={(id, m) => void run(id, () => setHelperModel(id, m))}
      onEffort={(id, e) => void run(id, () => setHelperEffort(id, e))}
      claudeModels={claudeModels}
      codexModels={codexModels}
      agyModels={agyList?.models.length ? agyList.models : null}
      agyDefault={agyList?.default}
    />
  );
}

/** The section is there while the server knows the models (an older one sends none — no section at all). */
export const useOtherModelsShown = (): boolean => useStore((s) => s.helpers !== null);

/** Kept for compatibility with tests checking labels. */
export { HELPER_LABEL };
