/**
 * «Настройки» → «Второе мнение» (ui/design/other-models.md §«Настройки → «Второе мнение»»): a card per model (T-247).
 * Its header has the name, connection and limits, and actions. Its model, effort and access settings sit below the header.
 *
 * T-243: Claude and Codex have their model and level under their row whenever the program is there — connected or not:
 * the person sets them up first, then connects; the models come in the order of use — the agent that is not the main
 * one first (with a main Codex, Claude leads: it sees the work of another agent).
 */
import { Fragment, useEffect, useId, useState, type ReactNode } from 'react';
import { isAgyEffort, type AgyModel, type AgyModelsResponse } from '@shared/api';
import { AGY_EFFORT_LABEL } from '@shared/labels';
import { agyChoice, agyEffortShown, agyEffortSteps, agyFamiliesOfIds, agyLevels, agyModelGroupsOf, agyModelOf } from '../lib/agy';
import { loadAgyModels } from '../settings';
import { AGY_EFFORTS, CODEX_EFFORTS, EFFORT_LEVELS, isCodexEffort, isEffortLevel, type AgentKind, type CodexModel, type EffortLevel, type HelperId, type HelperInfo, type HelperLimitsResponse, type ModelOption } from '@shared/api';
import { EFFORT_LABEL, HELPER_LABEL, MODEL_DEFAULT_LABEL, modelLabel } from '@shared/labels';
import { mainAgentOf } from '../lib/agent';
import { CODEX_MODEL_UNSET_LABEL, codexEffortShown, codexEffortSteps, codexLevels } from '../lib/codex';
import { StepSlider } from './StepSlider';
import { cancelCodexLogin, codexLogin, connectHelper, disconnectHelper, setCodexAccess, setHelperEffort, setHelperModel } from '../helpers';
import { IcChevronDown, IcSpinner } from '../icons2';
import { helperRowTitle, helperRowView, type HelperAction } from '../lib/helpers';
import { clock } from '../lib/time';
import { isDevice, useAccess } from '../remote/access';
import { useStore } from '../store';

/** Commands a person types in a terminal: set in mono, the rest of the line stays words. */
const COMMAND_RE = /(npm install -g @openai\/codex|codex login|\bagy\b|\bclaude\b(?!\.)|\/login)/g;
export function withCommands(text: string): ReactNode {
  const parts = text.split(COMMAND_RE);
  return parts.map((p, i) => (i % 2 ? <code key={i}>{p}</code> : <Fragment key={i}>{p}</Fragment>));
}

const BUTTON: Record<HelperAction, string> = {
  connect: 'Подключить',
  disconnect: 'Отключить',
  login: 'Войти',
  'cancel-login': 'Отменить вход',
  recheck: 'Проверить снова',
};

const REVIEW_MODEL_LABEL: Record<HelperId, string> = { claude: HELPER_LABEL.claude, codex: 'GPT', antigravity: 'Gemini' };

export interface HelperRowsProps {
  helpers: readonly HelperInfo[];
  limits: HelperLimitsResponse | null;
  now: number;
  /** a request of this model is on its way: its buttons wait */
  busy?: Partial<Record<HelperId, boolean>>;
  /** the last refusal of a model's request, as its row's line */
  errors?: Partial<Record<HelperId, string | null>>;
  /** A failed refresh can leave cached choices; missing levels then say nothing about support. */
  modelErrors?: Partial<Record<HelperId, boolean>>;
  onAction: (id: HelperId, action: HelperAction) => void;
  onModel: (id: HelperId, model: string | null) => void;
  /** Codex's access in the second opinion: true — full, false — read-only */
  onAccess?: (full: boolean) => void;
  /** Claude Code's own models (the board's list, T-241): the choices of Claude's row; null — not read yet */
  claudeModels?: readonly ModelOption[] | null;
  /** Codex's own models (T-243, GET /api/codex/models without the providers' — `codex exec` of the review has no relay); null — not read yet */
  codexModels?: readonly CodexModel[] | null;
  /** the level of Claude or Codex (T-243), of Antigravity (T-251); null — the model's own */
  onEffort?: (id: HelperId, effort: string | null) => void;
  /** Antigravity's families with their levels (T-251, GET /api/agy/models); null — not read yet: the ids of `HelperInfo.models` stand for them */
  agyModels?: readonly AgyModel[] | null;
  /** agy's own default of that list */
  agyDefault?: AgyModelsResponse['default'];
  /** the board's main agent (T-243): the other one leads the list; absent — the order of the server */
  mainAgent?: AgentKind;
}

/** The models in the order of use (T-243): the agent that is not the main one first, Antigravity, the main agent last. */
export function helperOrder(helpers: readonly HelperInfo[], main: AgentKind | undefined): HelperInfo[] {
  if (!main) return [...helpers];
  const rank = (id: HelperId) => (id === main ? 2 : id === 'antigravity' ? 1 : 0);
  return [...helpers].sort((a, b) => rank(a.id) - rank(b.id));
}

/** The dot before the state: green — connected, amber — connected but stuck, a spinner — checking, none — not connected. */
function StateMark({ tone }: { tone: ReturnType<typeof helperRowView>['tone'] }) {
  if (tone === 'checking') return <IcSpinner size={12} className="spin hl-spin" />;
  if (tone === 'none') return null;
  return <span className={`dot8 ${tone}`} />;
}

/** Codex's login started from the board: where to go (and the code to type, from another device). */
function LoginLine({ h }: { h: HelperInfo }) {
  const login = h.login;
  if (!login) return null;
  const until = login.expires_at ? clock(login.expires_at) : '';
  if (login.code)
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
  return (
    <span className="set-hint hl-login">
      Войди в OpenAI ·{' '}
      <a href={login.url} target="_blank" rel="noopener noreferrer">
        открыть страницу
      </a>
    </span>
  );
}

function HelperCard({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const { limits, now, busy, errors, onAction } = props;
  const id = useId();
  const view = helperRowView(
    h,
    limits?.helpers.find((l) => l.id === h.id),
    now,
  );
  const wait = !!busy?.[h.id];
  const error = errors?.[h.id] ?? null;
  const quiet = h.state === 'missing';
  const inline = view.fixes.length > 0 && view.main === 'disconnect';
  const hasDetails = !!(view.about || view.todo || h.login || error || view.fixes.length);
  // An older server says no level (`effort` absent). Installed programs on newer servers can be set up before connecting.
  const leveled = !quiet && h.effort !== undefined;
  const model = REVIEW_MODEL_LABEL[h.id];
  const program = HELPER_LABEL[h.id];
  const agyList = h.id === 'antigravity' ? agyFamilies(h, props) : [];
  const agyReady = h.id === 'antigravity' && (h.enabled || leveled) && agyList.length > 0;
  return (
    <div className="set-list hl-card" role="group" aria-labelledby={id}>
      <div className={`set-row hl-row${quiet ? ' quiet' : ''}`} data-row={`rev:${h.id}`} title={helperRowTitle(h) || undefined}>
        <div className="hl-head">
          <span className="hl-identity" id={id}>
            <span className="hl-name">{model}</span>
            {program !== model && <span className="hl-program">{program}</span>}
          </span>
          <span className="hl-state">
            <StateMark tone={view.tone} />
            {view.status}
          </span>
        </div>
        {view.main && !inline && (
          <div className="set-control">
            <button className="btn" disabled={wait} onClick={() => onAction(h.id, view.main!)}>
              {BUTTON[view.main]}
            </button>
          </div>
        )}
        {hasDetails && (
          <div className="set-text">
            {view.about && <span className="set-hint">{view.about}</span>}
            {view.todo && <span className="set-hint">{withCommands(view.todo)}</span>}
            <LoginLine h={h} />
            {error && <span className="set-hint set-err">{error}</span>}
            {view.fixes.length > 0 && (
              <span className="hl-fixes">
                {view.fixes.map((a) => (
                  <button key={a} className="btn" disabled={wait} onClick={() => onAction(h.id, a)}>
                    {BUTTON[a]}
                  </button>
                ))}
                {/* with fixes, «Отключить» ends their row (on the right): one row of buttons, not two on a phone */}
                {inline && (
                  <button className="btn hl-off" disabled={wait} onClick={() => onAction(h.id, 'disconnect')}>
                    {BUTTON.disconnect}
                  </button>
                )}
              </span>
            )}
          </div>
        )}
      </div>
      {agyReady && <ModelRow h={h} props={props} />}
      {agyReady && h.effort !== undefined && <AgyEffortRow h={h} props={props} />}
      {h.id === 'codex' && leveled && <CodexModelRow h={h} props={props} />}
      {h.id === 'codex' && leveled && <CodexEffortRow h={h} props={props} />}
      {h.id === 'codex' && h.enabled && h.full_access !== undefined && <AccessRow h={h} props={props} />}
      {h.id === 'claude' && (h.enabled || leveled) && <ClaudeModelRow h={h} props={props} />}
      {h.id === 'claude' && leveled && <ClaudeEffortRow h={h} props={props} />}
    </div>
  );
}

/** Antigravity's own families for its rows (T-251): the list of GET /api/agy/models (excluding QED providers), else the ids the check read. */
function agyFamilies(h: HelperInfo, props: HelperRowsProps): AgyModel[] {
  const own = props.agyModels?.filter((m) => !m.provider);
  return own?.length ? own : agyFamiliesOfIds(h.models ?? []);
}

/**
 * The model Antigravity looks with: the strongest by default, or a family of `agy models` by agy's names (T-251: its level
 * apart, `AgyEffortRow`; an older choice — a whole id — shows as its family). A row of the settings list as `SettingRow`
 * draws it (not imported: Settings.tsx imports this file).
 */
function ModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const families = agyFamilies(h, props);
  const value = agyChoice(h.model, null, families).model ?? '';
  const listed = !value || !!agyModelOf(value, families);
  const wait = !!props.busy?.[h.id];
  const groups = agyModelGroupsOf(families);
  return (
    <div className="set-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <div className="set-text">
        <span className="set-label" id={id}>
          Модель
        </span>
      </div>
      <div className="set-control">
        <span className={`select${wait ? ' disabled' : ''}`}>
          <select value={value} disabled={wait} aria-label={`Модель ${HELPER_LABEL[h.id]} для второго мнения`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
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
    </div>
  );
}

/**
 * The model Claude looks with (T-241): Claude Code's default, or one of its own list (the board's models, as the chat's
 * menu names them). A model chosen before and gone from the list stays as the selected one.
 */
function ClaudeModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const models = (props.claudeModels ?? []).filter((m) => m.value !== 'default');
  const value = h.model ?? '';
  const listed = !value || models.some((m) => m.value === value);
  const wait = !!props.busy?.[h.id];
  return (
    <div className="set-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <div className="set-text">
        <span className="set-label" id={id}>
          Модель
        </span>
      </div>
      <div className="set-control">
        <span className={`select${wait ? ' disabled' : ''}`}>
          <select value={value} disabled={wait} aria-label={`Модель ${HELPER_LABEL[h.id]} для второго мнения`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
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
    </div>
  );
}

/** A row with a slider across it, as `SettingRow wide` draws it (not imported: Settings.tsx imports this file). */
function SliderRow<T extends string>({ label, aria, hint, rowKey, steps, value, disabled, onChange }: { label: string; aria: string; hint?: string; rowKey?: string; steps: ReadonlyArray<{ value: T; label: string }>; value: T | null; disabled: boolean; onChange: (v: T) => void }) {
  const id = useId();
  const hintId = useId();
  return (
    <div className="set-row wide" data-row={rowKey} role="group" aria-labelledby={id} aria-describedby={hint ? hintId : undefined}>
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
      {steps.length > 0 && (
        <div className="set-control">
          <StepSlider steps={steps} value={value} onChange={onChange} label={aria} disabled={disabled} />
        </div>
      )}
    </div>
  );
}

/** The levels of Claude Code's model `value` (its list); nothing chosen or not listed — all of them. */
function claudeLevels(value: string, models: readonly ModelOption[]): { levels: readonly EffortLevel[]; noEffort: boolean } {
  const m = models.find((x) => x.value === (value || 'default'));
  if (m && !m.efforts.length) return { levels: [], noEffort: true };
  return { levels: m?.efforts.length ? m.efforts : EFFORT_LEVELS, noEffort: false };
}

/** Claude's level in the second opinion (T-243): the levels of its model; nothing chosen — Claude Code decides. */
function ClaudeEffortRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const l = claudeLevels(h.model ?? '', props.claudeModels ?? []);
  const chosen = isEffortLevel(h.effort) ? h.effort : null;
  const value = l.noEffort || !chosen ? null : l.levels.includes(chosen) ? chosen : null;
  const unknown = l.noEffort && props.modelErrors?.claude;
  const hint = l.noEffort ? 'У модели нет глубины' : chosen && !value ? `Нет «${EFFORT_LABEL[chosen]}» — Claude Code выберет сам` : undefined;
  return (
    <SliderRow
      label="Глубина размышлений"
      aria={`Глубина размышлений ${HELPER_LABEL[h.id]} для второго мнения`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={(unknown ? EFFORT_LEVELS : l.levels).map((v) => ({ value: v, label: EFFORT_LABEL[v] }))}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

/**
 * The model Codex looks with (T-243): Codex's own list, «Как решит Codex» (its config.toml) first; a model chosen before
 * and gone from the list stays as the selected one.
 */
function CodexModelRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const models = (props.codexModels ?? []).filter((m) => !m.provider);
  const value = h.model ?? '';
  const listed = !value || models.some((m) => m.value === value);
  const wait = !!props.busy?.[h.id];
  return (
    <div className="set-row" data-row={`rev:${h.id}:model`} role="group" aria-labelledby={id}>
      <div className="set-text">
        <span className="set-label" id={id}>
          Модель
        </span>
      </div>
      <div className="set-control">
        <span className={`select${wait ? ' disabled' : ''}`}>
          <select value={value} disabled={wait} aria-label={`Модель ${HELPER_LABEL[h.id]} для второго мнения`} onChange={(e) => props.onModel(h.id, e.currentTarget.value || null)}>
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
    </div>
  );
}

/**
 * Antigravity's level in the second opinion (T-251): the levels of its family (nothing chosen — of the strongest, agy's
 * default family); nothing chosen — the family's own, «высокая» for the strongest; an older whole id — its level.
 */
function AgyEffortRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const families = agyFamilies(h, props);
  const pick = agyChoice(h.model, isAgyEffort(h.effort) ? h.effort : null, families);
  const l = agyLevels(pick.model, families, props.agyDefault ?? (families[0]?.efforts.length ? { model: families[0].id, effort: families[0].default_effort ?? 'high' } : undefined));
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
      aria={`Глубина размышлений ${HELPER_LABEL[h.id]} для второго мнения`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={agyEffortSteps(unknown ? AGY_EFFORTS : l.levels)}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

/** Codex's level in the second opinion (T-243): the levels of its model; nothing chosen — the model's own. */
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
      aria={`Глубина размышлений ${HELPER_LABEL[h.id]} для второго мнения`}
      hint={unknown ? undefined : hint}
      rowKey={`rev:${h.id}:effort`}
      steps={codexEffortSteps(unknown ? CODEX_EFFORTS : l.levels)}
      value={value}
      disabled={!!props.busy?.[h.id] || l.noEffort || !props.onEffort}
      onChange={(v) => props.onEffort?.(h.id, v)}
    />
  );
}

/** «Доступ Codex»: the two choices and what each lets Codex do. */
const ACCESS_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: false, label: 'Только чтение' },
  { value: true, label: 'Полный' },
];
/** Only the full access has words (T-300): what it lets the model do without asking; read-only says it by its name. */
export const ACCESS_FULL_HINT = 'Меняет файлы и запускает команды без вопросов';

/**
 * Codex's access in the second opinion (T-185, ui/design/other-models.md §«Доступ Codex»): read-only by default; full
 * — the person's choice. A row of the settings list as `SettingRow` draws it (not imported: Settings.tsx imports this file).
 */
function AccessRow({ h, props }: { h: HelperInfo; props: HelperRowsProps }) {
  const id = useId();
  const hintId = useId();
  const on = h.full_access === true;
  const wait = !!props.busy?.[h.id];
  return (
    <div className="set-row" data-row="rev:codex:access" role="group" aria-labelledby={id} aria-describedby={on ? hintId : undefined}>
      <div className="set-text">
        <span className="set-label" id={id}>
          Доступ {HELPER_LABEL[h.id]}
        </span>
        {on && (
          <span className="set-hint" id={hintId}>
            {ACCESS_FULL_HINT}
          </span>
        )}
      </div>
      <div className="set-control">
        <div className="seg" role="radiogroup" aria-label={`Доступ ${HELPER_LABEL[h.id]}`}>
          {ACCESS_STEPS.map((p) => (
            <button key={String(p.value)} role="radio" aria-checked={on === p.value} className={on === p.value ? 'on' : ''} disabled={wait || !props.onAccess} onClick={() => props.onAccess?.(p.value)}>
              {p.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The cards themselves, by props: the showcase draws every state with them. */
export function HelperRows(props: HelperRowsProps) {
  return (
    <div className="hl-cards">
      {helperOrder(props.helpers, props.mainAgent).map((h) => (
        <HelperCard key={h.id} h={h} props={props} />
      ))}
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

/** «Второе мнение» of the settings window: the store's models, their actions. */
export function OtherModels() {
  const helpers = useStore((s) => s.helpers);
  const limits = useStore((s) => s.helperLimits);
  const claudeModels = useStore((s) => s.models?.models ?? null);
  const codexModels = useStore((s) => s.codexModels?.models ?? null);
  const agyList = useStore((s) => s.agyModels);
  const claudeError = useStore((s) => !!(s.modelsError || s.models?.problem));
  const codexError = useStore((s) => !!(s.codexModelsError || s.codexModels?.problem));
  const agyError = useStore((s) => !!(s.agyModelsError || s.agyModels?.problem));
  const agyOn = useStore((s) => !!s.helpers?.some((h) => h.id === 'antigravity' && h.state !== 'missing'));
  const mainAgent = useStore((s) => mainAgentOf(s.settings));
  // T-251: Antigravity's families and their levels — the server's list is the same run of `agy models` as the check's
  useEffect(() => {
    if (agyOn) void loadAgyModels();
  }, [agyOn]);
  const device = useAccess(isDevice);
  const now = useMinuteNow();
  const [busy, setBusy] = useState<Partial<Record<HelperId, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<HelperId, string | null>>>({});
  if (!helpers) return null;
  const run = async (id: HelperId, call: () => Promise<string | null>) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setErrors((e) => ({ ...e, [id]: null }));
    const failed = await call();
    setBusy((b) => ({ ...b, [id]: false }));
    setErrors((e) => ({ ...e, [id]: failed }));
  };
  const onAction = (id: HelperId, a: HelperAction) => {
    switch (a) {
      case 'connect':
      case 'recheck':
        return void run(id, () => connectHelper(id));
      case 'disconnect':
        return void run(id, () => disconnectHelper(id));
      // a board on another device has no browser of the PC: a code to type on any device instead (Codex's device login)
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
      now={now}
      busy={busy}
      errors={errors}
      modelErrors={{ claude: claudeError, codex: codexError, antigravity: agyError }}
      onAction={onAction}
      onModel={(id, m) => void run(id, () => setHelperModel(id, m))}
      onAccess={(full) => void run('codex', () => setCodexAccess(full))}
      onEffort={(id, e) => void run(id, () => setHelperEffort(id, e))}
      claudeModels={claudeModels}
      codexModels={codexModels}
      agyModels={agyList?.models.length ? agyList.models : null}
      agyDefault={agyList?.default}
      mainAgent={mainAgent}
    />
  );
}

/** The section is there while the server knows the models (an older one sends none — no section at all). */
export const useOtherModelsShown = (): boolean => useStore((s) => s.helpers !== null);
