/** Settings rows for «Чаты и лимиты» (chat behavior, long paste, header limits and sleep, ui/design/settings.md). */
import { useContext, useState } from 'react';
import {
  AGENT_KINDS,
  ANSWER_STYLES,
  IDLE_SLEEP_PRESETS,
  LONG_PASTE_MODES,
  LONG_PASTE_THRESHOLD_MAX,
  LONG_PASTE_THRESHOLD_MIN,
  isAgentKind,
  type AgentKind,
  type AnswerStyle,
  type LongPasteMode,
} from '@shared/api';
import { AGENT_LABEL, ANSWER_STYLE_LABEL, LONG_PASTE_MODE_LABEL, idleSleepDuration } from '@shared/labels';
import { IcHarness } from '../../icons2';
import { mainAgentOf } from '../../lib/agent';
import { limitsSummary, limitsVisibilityOf } from '../../lib/limits';
import {
  OLD_SERVER,
  noAnswerStyle,
  noChatLoose,
  noClaudeNotify,
  noDraftSync,
  noHeaderLimits,
  noIdleSleep,
  noLimitSleep,
  noLimitsVisibility,
  noLongPaste,
  setAnswerStyle,
  setChatLoose,
  setClaudeNotify,
  setDraftSync,
  setIdleSleep,
  setIdleSleepMinutes,
  setLimitSleep,
  setLimitsAgent,
  setLimitsDynamic,
  setLongPasteFile,
  setLongPasteMode,
  setLongPasteThreshold,
} from '../../settings';
import { useStore } from '../../store';
import { LimitsCustomize } from '../LimitsCustomize';
import { StepSlider, type Step } from '../StepSlider';
import { Switch } from '../Switch';
import { styleTitle } from '../chat/StyleSwitch';
import { SettingsNavContext, useExpandOnJump } from '../settingsNav';
import { SettingRow, saveError } from './primitives';

export function ChatRows() {
  return (
    <>
      <AnswerStyleSetting />
      <ChatLooseSetting />
      <DraftSyncSetting />
      <ClaudeNotifySetting />
    </>
  );
}

export function SleepRows() {
  return (
    <>
      <LimitSleepSetting />
      <IdleSleepSetting />
    </>
  );
}

const HEADER_LIMITS_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: true, label: 'По сессии' },
  { value: false, label: 'Один агент' },
];

/** What «Лимиты в шапке» draws (T-261): the store in the app, local state in the showcase. */
export interface HeaderLimitsRowProps {
  /** null — not known yet (the settings are not read, or a server from before T-261) */
  dynamic: boolean | null;
  /** fixed agent shown when `dynamic` is false */
  agent: AgentKind;
  problem: string | null;
  onDynamic: (on: boolean) => void;
  onAgent: (agent: AgentKind) => void;
}

/** «Чаты и лимиты» → «Лимиты в шапке» (T-261). */
export function HeaderLimitsRow({ dynamic, agent, problem, onDynamic, onAgent }: HeaderLimitsRowProps) {
  return (
    <>
      <SettingRow label="Лимиты в шапке" rowKey="limitsMode" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
        <div className="seg" role="radiogroup" aria-label="Лимиты в шапке">
          {HEADER_LIMITS_STEPS.map((p) => (
            <button key={String(p.value)} role="radio" aria-checked={dynamic === p.value} className={dynamic === p.value ? 'on' : ''} disabled={dynamic === null} onClick={() => onDynamic(p.value)}>
              {p.label}
            </button>
          ))}
        </div>
      </SettingRow>
      {dynamic === false && (
        <SettingRow label="Агент в шапке" rowKey="limitsAgent">
          <div className="seg seg-agents" role="radiogroup" aria-label="Агент в шапке">
            {AGENT_KINDS.map((a) => (
              <button key={a} role="radio" aria-checked={agent === a} className={agent === a ? 'on' : ''} onClick={() => onAgent(a)}>
                <IcHarness agent={a} size={14} />
                <span>{AGENT_LABEL[a]}</span>
              </button>
            ))}
          </div>
        </SettingRow>
      )}
    </>
  );
}

export function HeaderLimitsSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const refused = saveError(saveErr, ['limits_dynamic', 'limits_agent']);
  const visRefused = saveError(saveErr, ['limits_hidden_agents', 'limits_hidden_windows', 'limits_header_windows']);
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState(() => jump?.expand?.kind === 'limits');
  useExpandOnJump(
    (e) => e.kind === 'limits',
    () => setOpen(true),
  );
  const old = !!settings && noHeaderLimits(settings);
  const oldVis = !!settings && noLimitsVisibility(settings);
  const ready = !!settings && !error && !old;
  const fixed = ready && isAgentKind(settings.settings.limits_agent) ? settings.settings.limits_agent : mainAgentOf(settings);
  const visibility = limitsVisibilityOf(settings);
  const visProblem = error ?? (oldVis ? OLD_SERVER : visRefused);
  const summary = visProblem && !open ? <span className="set-err">{visProblem}</span> : open ? undefined : limitsSummary(visibility);
  return (
    <>
      <HeaderLimitsRow
        dynamic={ready ? settings.settings.limits_dynamic : null}
        agent={fixed}
        problem={error ?? (old ? OLD_SERVER : refused)}
        onDynamic={setLimitsDynamic}
        onAgent={setLimitsAgent}
      />
      {!old && (
        <>
          <SettingRow label="Агенты и периоды" rowKey="limitsOpen" hint={summary}>
            <button
              type="button"
              className="btn"
              aria-expanded={open}
              aria-label="Настроить агентов и периоды в лимитах"
              onClick={() => setOpen((v) => !v)}
            >
              {open ? 'Свернуть' : 'Настроить'}
            </button>
          </SettingRow>
          {open && (
            <div className="set-sub">
              <div className="set-row wide lc-sub-row">
                <div className="set-control">
                  <LimitsCustomize showHeaderMode={false} />
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </>
  );
}

/** What «Стиль ответов» draws (T-223): the store in the app, local state in the showcase. */
export interface AnswerStyleRowProps {
  value: AnswerStyle | null;
  problem: string | null;
  onChange: (style: AnswerStyle) => void;
}

export function AnswerStyleRow({ value, problem, onChange }: AnswerStyleRowProps) {
  return (
    <SettingRow label="Стиль ответов" rowKey="answerStyle" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg" role="radiogroup" aria-label="Стиль ответов">
        {ANSWER_STYLES.map((s) => (
          <button key={s} role="radio" aria-checked={value === s} className={value === s ? 'on' : ''} title={styleTitle(s)} disabled={value === null || !!problem} onClick={() => onChange(s)}>
            {ANSWER_STYLE_LABEL[s]}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function AnswerStyleSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['answer_style'],
  );
  const old = !!settings && noAnswerStyle(settings);
  return <AnswerStyleRow value={settings && !old ? settings.settings.answer_style : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setAnswerStyle} />;
}

/** What «Сон у лимита» draws: the store in the app, local state in the showcase. */
export interface LimitSleepRowProps {
  on: boolean | null;
  problem: string | null;
  onChange: (on: boolean) => void;
}

export function LimitSleepRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сон у лимита"
      rowKey="limitSleep"
      hint={problem ? <span className="set-err">{problem}</span> : 'После сброса лимита сессия продолжит работу'}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Сон у лимита" onChange={onChange} />
    </SettingRow>
  );
}

function LimitSleepSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['limit_sleep'],
  );
  const old = !!settings && noLimitSleep(settings);
  return <LimitSleepRow on={settings && !error && !old ? settings.settings.limit_sleep : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setLimitSleep} />;
}

export const IDLE_SLEEP_STEPS: readonly Step<string>[] = IDLE_SLEEP_PRESETS.map((m) => ({ value: String(m), label: idleSleepDuration(m) }));

export interface IdleSleepRowProps {
  on: boolean | null;
  minutes: number | null;
  problem: string | null;
  onToggle: (on: boolean) => void;
  onMinutes: (minutes: number) => void;
}

export function IdleSleepRow({ on, minutes, problem, onToggle, onMinutes }: IdleSleepRowProps) {
  const preset = minutes !== null && IDLE_SLEEP_STEPS.some((s) => s.value === String(minutes)) ? String(minutes) : null;
  const customHint = minutes !== null && !preset ? `Сейчас: ${idleSleepDuration(minutes)}` : undefined;
  return (
    <>
      <SettingRow
        label="Сон при простое"
        rowKey="idleSleep"
        hint={problem ? <span className="set-err">{problem}</span> : 'Только для сессий без работы и расписания'}
        className="has-switch"
        onToggle={on !== null ? () => onToggle(!on) : undefined}
      >
        <Switch checked={on} label="Сон при простое" onChange={onToggle} />
      </SettingRow>
      {on && (
        <SettingRow label="Время бездействия" rowKey="idleHoursIdx" hint={customHint} wide>
          <StepSlider
            steps={IDLE_SLEEP_STEPS}
            value={preset}
            onChange={(v) => onMinutes(Number(v))}
            label="Время бездействия"
            disabled={minutes === null}
          />
        </SettingRow>
      )}
    </>
  );
}

function IdleSleepSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['idle_sleep', 'idle_sleep_minutes'],
  );
  const old = !!settings && noIdleSleep(settings);
  return (
    <IdleSleepRow
      on={settings && !error && !old ? settings.settings.idle_sleep : null}
      minutes={settings && !error && !old ? settings.settings.idle_sleep_minutes : null}
      problem={error ?? (old ? OLD_SERVER : refused)}
      onToggle={setIdleSleep}
      onMinutes={setIdleSleepMinutes}
    />
  );
}

export interface LongPasteRowProps {
  on: boolean | null;
  threshold: number | null;
  mode: LongPasteMode | null;
  problem: string | null;
  thresholdProblem?: string | null;
  modeProblem?: string | null;
  onToggle: (on: boolean) => void;
  onThreshold: (chars: number) => void;
  onMode: (mode: LongPasteMode) => void;
}

export function LongPasteRow({
  on,
  threshold,
  mode,
  problem,
  thresholdProblem = null,
  modeProblem = null,
  onToggle,
  onThreshold,
  onMode,
}: LongPasteRowProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const savedText = threshold !== null ? String(threshold) : '';
  const shown = draft ?? savedText;
  const parsed = /^\d+$/.test(shown.trim()) ? Number(shown.trim()) : NaN;
  const invalid =
    draft !== null &&
    (!Number.isInteger(parsed) || parsed < LONG_PASTE_THRESHOLD_MIN || parsed > LONG_PASTE_THRESHOLD_MAX);
  const rangeErr = invalid
    ? `Укажи целое число от ${LONG_PASTE_THRESHOLD_MIN} до ${LONG_PASTE_THRESHOLD_MAX.toLocaleString('ru-RU')}`
    : null;
  const canSave = draft !== null && !invalid && threshold !== null && parsed !== threshold;
  const modeHint = modeProblem ? (
    <span className="set-err">{modeProblem}</span>
  ) : mode === 'inline' ? (
    'Исходный текст подставляется в сообщение на место заглушки'
  ) : (
    'Путь к сохранённому TXT-файлу подставляется на место заглушки'
  );
  return (
    <>
      <SettingRow
        label="Длинная вставка файлом"
        rowKey="longPasteFile"
        hint={problem ? <span className="set-err">{problem}</span> : 'Длинный текст из буфера становится [Файл 1] и карточкой TXT'}
        className="has-switch"
        onToggle={on !== null ? () => onToggle(!on) : undefined}
      >
        <Switch checked={on} label="Длинная вставка файлом" onChange={onToggle} />
      </SettingRow>
      {on && (
        <>
          <SettingRow
            label="Порог длины"
            rowKey="longPasteThreshold"
            hint={
              rangeErr || thresholdProblem ? (
                <span className="set-err">{rangeErr ?? thresholdProblem}</span>
              ) : (
                'Вставка длиннее этого числа символов превращается в файл'
              )
            }
          >
            <form
              className="set-num"
              onSubmit={(event) => {
                event.preventDefault();
                if (!canSave) return;
                onThreshold(parsed);
                setDraft(null);
              }}
            >
              <input
                type="number"
                inputMode="numeric"
                min={LONG_PASTE_THRESHOLD_MIN}
                max={LONG_PASTE_THRESHOLD_MAX}
                step={1}
                aria-label="Порог длины в символах"
                className="input"
                disabled={threshold === null}
                value={shown}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && draft !== null) {
                    e.stopPropagation();
                    setDraft(null);
                  }
                }}
              />
              <span className="set-num-unit">симв.</span>
              <button className="btn" type="submit" disabled={!canSave}>
                Сохранить
              </button>
            </form>
          </SettingRow>
          <SettingRow label="Отправлять агенту" rowKey="longPasteMode" hint={modeHint}>
            <div className="seg" role="radiogroup" aria-label="Отправлять агенту">
              {LONG_PASTE_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  className={mode === m ? 'on' : ''}
                  disabled={mode === null}
                  onClick={() => onMode(m)}
                >
                  {LONG_PASTE_MODE_LABEL[m]}
                </button>
              ))}
            </div>
          </SettingRow>
        </>
      )}
    </>
  );
}

export function LongPasteSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const toggleRefused = saveError(saveErr, ['long_paste_file']);
  const thresholdRefused = saveError(saveErr, ['long_paste_threshold']);
  const modeRefused = saveError(saveErr, ['long_paste_mode']);
  const old = !!settings && noLongPaste(settings);
  const ready = !!settings && !error && !old;
  return (
    <LongPasteRow
      on={ready ? settings.settings.long_paste_file : null}
      threshold={ready ? settings.settings.long_paste_threshold : null}
      mode={ready ? settings.settings.long_paste_mode : null}
      problem={error ?? (old ? OLD_SERVER : toggleRefused)}
      thresholdProblem={thresholdRefused}
      modeProblem={modeRefused}
      onToggle={setLongPasteFile}
      onThreshold={setLongPasteThreshold}
      onMode={setLongPasteMode}
    />
  );
}

export function DraftSyncRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Черновик на всех устройствах"
      rowKey="draftSync"
      hint={problem ? <span className="set-err">{problem}</span> : undefined}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Черновик на всех устройствах" onChange={onChange} />
    </SettingRow>
  );
}

function DraftSyncSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['draft_sync'],
  );
  const old = !!settings && noDraftSync(settings);
  return <DraftSyncRow on={settings && !error && !old ? settings.settings.draft_sync : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setDraftSync} />;
}

const CHAT_PLACE_STEPS: ReadonlyArray<{ value: boolean; label: string }> = [
  { value: false, label: 'В проекте' },
  { value: true, label: 'Без проекта' },
];

export function ChatLooseRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow label="Новый чат по Ctrl+Q и «+»" rowKey="newChatScope" hint={problem ? <span className="set-err">{problem}</span> : undefined}>
      <div className="seg" role="radiogroup" aria-label="Новый чат по Ctrl+Q и «+»">
        {CHAT_PLACE_STEPS.map((p) => (
          <button key={String(p.value)} role="radio" aria-checked={on === p.value} className={on === p.value ? 'on' : ''} disabled={on === null} onClick={() => onChange(p.value)}>
            {p.label}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

function ChatLooseSetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['chat_loose'],
  );
  const old = !!settings && noChatLoose(settings);
  return <ChatLooseRow on={settings && !error && !old ? settings.settings.chat_loose : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setChatLoose} />;
}

export function ClaudeNotifyRow({ on, problem, onChange }: LimitSleepRowProps) {
  return (
    <SettingRow
      label="Сообщения агента на телефон"
      rowKey="agentNotify"
      hint={problem ? <span className="set-err">{problem}</span> : undefined}
      className="has-switch"
      onToggle={on !== null ? () => onChange(!on) : undefined}
    >
      <Switch checked={on} label="Сообщения агента на телефон" onChange={onChange} />
    </SettingRow>
  );
}

function ClaudeNotifySetting() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const refused = saveError(
    useStore((s) => s.settingsSaveError),
    ['claude_notify'],
  );
  const old = !!settings && noClaudeNotify(settings);
  return <ClaudeNotifyRow on={settings && !error && !old ? settings.settings.claude_notify : null} problem={error ?? (old ? OLD_SERVER : refused)} onChange={setClaudeNotify} />;
}
