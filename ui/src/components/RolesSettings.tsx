/**
 * «Настройки» → «Роли агентов» (T-293, ui/design/roles.md): a subagent on a model of its own for a part of the work —
 * the designer of a big UI task on Opus while the main coding goes on Gemini. The ready-made roles first (switched on
 * and off, re-pointed, edited, put back as they came), then the person's own (from scratch or a template), what the
 * sessions get in their context, and the journal of the calls. A row per role — its name, where and how it runs,
 * «Вкл / Выкл», «Изменить»; «Изменить» and «Добавить» open the form in place.
 */
import { useContext, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { SettingsNavContext, useExpandOnJump } from './settingsNav';
import {
  ROLE_ACCESS,
  ROLE_CALLS,
  ROLE_NAME_MAX,
  ROLE_RULE_MAX,
  ROLE_TRIGGERS,
  profileAgent,
  providerModelProfiles,
  type AgentKind,
  type AgentRole,
  type AgyModel,
  type CodexModel,
  type ModelOption,
  type ModelProfile,
  type ProfileLevel,
  type Provider,
  type RoleAccess,
  type RoleCall,
  type RoleCallEntry,
  type RoleSave,
  type RoleTrigger,
} from '@shared/api';
import { AGENT_LABEL, ROLE_ACCESS_LABEL, ROLE_CALL_LABEL, ROLE_CALL_STATUS_LABEL, ROLE_TRIGGER_LABEL, profileLevelLabel, taskRef } from '@shared/labels';
import { defaultSessionChoice, rolesContext, roleWhere } from '@shared/roles';
import { IcChevronDown } from '../icons2';
import { mainAgentOf } from '../lib/agent';
import { choiceAgent, choiceValue, keepLevel, parseChoice, profileLevels, profileModelGroups, type ModelChoice } from '../lib/providers';
import { durationText } from '../lib/limits';
import { loadProfiles } from '../profiles';
import { loadProviders } from '../providers';
import { generateRules, loadRoleLog, loadRoles, removeRole, saveRole, type RolesError } from '../roles';
import { loadAgyModels, loadCodexModels, loadModels } from '../settings';
import { useStore } from '../store';
import { SettingRow } from './settings/primitives';
import { Switch } from './Switch';

const Err = ({ text }: { text: string }) => <span className="set-err">{text}</span>;
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** What a role runs on in the form: a profile, an agent's default model, or a model of a list. */
export type RoleChoice = { kind: 'profile'; id: string } | { kind: 'default'; agent: AgentKind } | { kind: 'model'; choice: ModelChoice };

/** One <option> value: a profile and an agent's default by a prefix, a model as the profiles' menu encodes it (JSON). */
export function roleChoiceValue(c: RoleChoice): string {
  return c.kind === 'profile' ? `p:${c.id}` : c.kind === 'default' ? `d:${c.agent}` : choiceValue(c.choice);
}

export function parseRoleChoice(v: string): RoleChoice | null {
  if (v.startsWith('p:')) return v.length > 2 ? { kind: 'profile', id: v.slice(2) } : null;
  if (v === 'd:claude' || v === 'd:codex' || v === 'd:antigravity') return { kind: 'default', agent: v.slice(2) as AgentKind };
  const choice = parseChoice(v);
  return choice ? { kind: 'model', choice } : null;
}

/** A role's fields → its choice in the form. */
export function roleChoiceOf(r: Pick<AgentRole, 'agent' | 'profile' | 'model' | 'provider'>): RoleChoice {
  if (r.profile) return { kind: 'profile', id: r.profile };
  if (!r.model) return { kind: 'default', agent: r.agent };
  return { kind: 'model', choice: { ...(r.agent !== 'claude' ? { agent: r.agent } : {}), provider: r.provider, model: r.model } };
}

/** The choice → the role's fields (`agent`, `profile`, `model`, `provider`). */
export function roleFieldsOf(c: RoleChoice, profiles: readonly ModelProfile[]): Pick<RoleSave, 'agent' | 'profile' | 'model' | 'provider'> {
  if (c.kind === 'profile') return { agent: profileAgent(profiles.find((p) => p.id === c.id)), profile: c.id, model: null, provider: null };
  if (c.kind === 'default') return { agent: c.agent, profile: null, model: null, provider: null };
  const agent = choiceAgent(c.choice);
  return { agent, profile: null, model: c.choice.model, provider: c.choice.provider };
}

/** The levels of a choice, as a profile's form gives them. */
function levelsOf(c: RoleChoice, profiles: readonly ModelProfile[], models: readonly ModelOption[], providers: readonly Provider[] | undefined, codexModels: readonly CodexModel[], agyModels: readonly AgyModel[]) {
  if (c.kind === 'profile') {
    const p = profiles.find((x) => x.id === c.id);
    if (!p) return { levels: [] as ProfileLevel[], none: 'профиль удалён', empty: true };
    const agent = profileAgent(p);
    return profileLevels({ ...(agent !== 'claude' ? { agent } : {}), provider: p.provider ?? null, model: p.model }, models, providers, codexModels, agyModels);
  }
  if (c.kind === 'default') return profileLevels({ ...(c.agent !== 'claude' ? { agent: c.agent } : {}), provider: null, model: '' }, models, providers, codexModels, agyModels);
  return profileLevels(c.choice, models, providers, codexModels, agyModels);
}

/** The templates of a new role: a start the person edits. */
const TEMPLATES: ReadonlyArray<{ id: string; label: string; save: Partial<RoleSave> }> = [
  {
    id: 'security',
    label: 'Безопасность',
    save: {
      name: 'Безопасность',
      trigger: 'topic',
      call: 'ask',
      access: 'advice',
      when: 'Правки входа, прав доступа, хранения ключей и паролей, платежей или приёма данных извне (запросы, файлы, сообщения других программ).',
      not: 'Интерфейс, тексты и внутренние утилиты без прав, ключей и чужих данных.',
      handoff: 'Какие точки входа извне затронуты, как текут данные, список изменённых файлов; вернуть — найденные дыры с файл:строка и как закрыть.',
    },
  },
  {
    id: 'sql',
    label: 'SQL и база',
    save: {
      name: 'SQL и база',
      trigger: 'topic',
      call: 'ask',
      access: 'advice',
      when: 'Миграция с риском простоя или потери данных, медленный запрос на большой таблице, блокировки и транзакции.',
      not: 'Простые запросы чтения и записи по готовым таблицам и моделям.',
      handoff: 'Схема таблиц, объём данных, план запроса, что должно откатываться при сбое.',
    },
  },
  {
    id: 'copy',
    label: 'Тексты интерфейса',
    save: {
      name: 'Тексты интерфейса',
      trigger: 'topic',
      call: 'auto',
      access: 'edit',
      when: 'Новые или переписанные надписи, ошибки и подсказки интерфейса: больше пяти строк текста за задачу.',
      not: 'Одна надпись; тексты кода, комментарии и записи решений.',
      handoff: 'Где текст стоит на экране, кто его читает, правила текстов проекта, какие файлы можно править.',
    },
  },
];

const BLANK: RoleSave = {
  enabled: true,
  name: '',
  agent: 'claude',
  profile: null,
  model: null,
  provider: null,
  effort: 'high',
  trigger: 'topic',
  call: 'ask',
  access: 'advice',
  quota: null,
  when: '',
  not: '',
  handoff: '',
};

/** The quota thresholds offered: none, or the share of the agent's limit at which the role steps aside. */
const QUOTAS: ReadonlyArray<number | null> = [null, 70, 80, 90, 95];

function Seg<T extends string>({ label, value, values, words, disabled, onChange }: { label: string; value: T; values: readonly T[]; words: Record<T, string>; disabled?: boolean; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {values.map((v) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} disabled={disabled} onClick={() => value !== v && onChange(v)}>
          {cap(words[v])}
        </button>
      ))}
    </div>
  );
}

/** A labelled field of the form: the words above, the control under them. */
function Field({ label, wide = false, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`role-field${wide ? ' wide' : ''}`}>
      <span className="role-field-label">{label}</span>
      {children}
    </label>
  );
}

function RoleModelSelect({
  value,
  profiles,
  models,
  providers,
  codexModels,
  agyModels,
  disabled,
  onChange,
}: {
  value: RoleChoice;
  profiles: readonly ModelProfile[];
  models: readonly ModelOption[];
  providers: readonly Provider[];
  codexModels: readonly CodexModel[];
  agyModels: readonly AgyModel[];
  disabled: boolean;
  onChange: (c: RoleChoice) => void;
}) {
  const groups = profileModelGroups(models, providers, codexModels, agyModels);
  const current = roleChoiceValue(value);
  const listed =
    value.kind === 'default' ||
    (value.kind === 'profile' && profiles.some((p) => p.id === value.id)) ||
    groups.some((g) => g.options.some((o) => o.value === current));
  return (
    <span className={`select${disabled ? ' disabled' : ''}`}>
      <select value={current} disabled={disabled} aria-label="Модель или профиль роли" onChange={(e) => {
        const c = parseRoleChoice(e.currentTarget.value);
        if (c) onChange(c);
      }}>
        {!listed && (
          <option value={current} disabled>
            {value.kind === 'profile' ? 'Профиль удалён' : value.kind === 'model' ? value.choice.model : ''}
          </option>
        )}
        <optgroup label="По умолчанию">
          {(['claude', 'codex', 'antigravity'] as const).map((a) => (
            <option key={a} value={`d:${a}`}>
              {AGENT_LABEL[a]} · по умолчанию
            </option>
          ))}
        </optgroup>
        {profiles.length > 0 && (
          <optgroup label="Профили">
            {profiles.map((p) => (
              <option key={p.id} value={`p:${p.id}`}>
                {p.name} · {AGENT_LABEL[profileAgent(p)]}
              </option>
            ))}
          </optgroup>
        )}
        {groups.map((g) => (
          <optgroup key={g.label ?? 'Claude Code'} label={g.label ?? 'Claude Code'}>
            {g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <IcChevronDown size={16} />
    </span>
  );
}

interface FormProps {
  /** null — a new role */
  role: AgentRole | null;
  start: RoleSave;
  onDone: () => void;
}

export function RoleForm({ role, start, onDone }: FormProps) {
  const profiles = useStore((s) => s.profiles)?.profiles ?? [];
  const models = useStore((s) => s.models)?.models ?? [];
  const providers = useStore((s) => s.providers)?.providers;
  const codexModels = useStore((s) => s.codexModels)?.models ?? [];
  const agyModels = useStore((s) => s.agyModels)?.models ?? [];
  const [d, setD] = useState<RoleSave>(start);
  const [choice, setChoice] = useState<RoleChoice>(() => roleChoiceOf(start));
  const [about, setAbout] = useState('');
  const [examples, setExamples] = useState('');
  const [busy, setBusy] = useState<'save' | 'reset' | 'drop' | null>(null);
  const [gen, setGen] = useState<{ busy: boolean; note: string; error: boolean }>({ busy: false, note: '', error: false });
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof RoleSave>(k: K, v: RoleSave[K]) => setD((x) => ({ ...x, [k]: v }));
  const levels = levelsOf(choice, profiles, models, providers, codexModels, agyModels);
  const pick = (c: RoleChoice) => {
    setChoice(c);
    const next = levelsOf(c, profiles, models, providers, codexModels, agyModels);
    setD((x) => ({ ...x, effort: keepLevel(x.effort, next.levels) }));
  };
  const long = [d.when, d.not, d.handoff].some((t) => t.length > ROLE_RULE_MAX);
  const ready = !!d.name.trim() && !long && !busy && !gen.busy;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy('save');
    setError(null);
    const why = await saveRole(role?.id ?? null, { ...d, name: d.name.trim(), ...roleFieldsOf(choice, profiles), effort: levels.empty ? null : d.effort });
    setBusy(null);
    if (why) setError(why);
    else onDone();
  };
  const generate = async () => {
    const ex = examples.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 2);
    if (!about.trim() && !ex.length) {
      setGen({ busy: false, note: 'Опиши роль коротко или дай пример задачи.', error: true });
      return;
    }
    setGen({ busy: true, note: '', error: false });
    const r = await generateRules({ name: d.name.trim(), about: about.trim(), examples: ex, trigger: d.trigger });
    if (!r.ok) {
      setGen({ busy: false, note: `Не получилось: ${r.error}`, error: true });
      return;
    }
    setD((x) => ({ ...x, when: r.rules.when, not: r.rules.not, handoff: r.rules.handoff }));
    setGen({ busy: false, note: 'Проверь условия и сохрани', error: false });
  };
  const reset = async () => {
    if (!role?.preset || busy || !window.confirm(`Вернуть роль «${role.name}» как была? Твои правки пропадут, роль выключится.`)) return;
    setBusy('reset');
    const why = await removeRole(role.id);
    setBusy(null);
    if (why) setError(why);
    else onDone();
  };
  const drop = async () => {
    if (!role || role.preset || busy || !window.confirm(`Удалить роль «${role.name}»?`)) return;
    setBusy('drop');
    setError(null);
    const why = await removeRole(role.id);
    setBusy(null);
    if (why) setError(why);
    else onDone();
  };
  const fromTemplate = (t: (typeof TEMPLATES)[number]) => {
    setD({ ...BLANK, ...t.save });
    setGen({ busy: false, note: '', error: false });
  };
  const hint = error ? <Err text={`Не сохранено: ${error}`} /> : long ? <Err text={`Условие длиннее ${ROLE_RULE_MAX} знаков → сократи его.`} /> : undefined;
  return (
    <SettingRow label={role ? `Роль «${role.name}»` : 'Новая роль'} hint={hint} wide>
      <form className="prof-form role-form" onSubmit={save}>
        {!role && (
          <div className="role-templates">
            <span className="set-hint">Из шаблона:</span>
            {TEMPLATES.map((t) => (
              <button key={t.id} type="button" className="btn" disabled={!!busy} onClick={() => fromTemplate(t)}>
                {t.label}
              </button>
            ))}
          </div>
        )}
        <div className="prof-head">
          <Field label="Название">
            <input
              className="input"
              type="text"
              autoFocus
              maxLength={ROLE_NAME_MAX}
              placeholder="Например, «Дизайнер»"
              aria-label="Название роли"
              value={d.name}
              disabled={!!busy}
              onChange={(e) => set('name', e.currentTarget.value)}
            />
          </Field>
          <Field label="Модель или профиль">
            <RoleModelSelect value={choice} profiles={profiles} models={models} providers={providers ?? []} codexModels={codexModels} agyModels={agyModels} disabled={!!busy} onChange={pick} />
          </Field>
          <Field label="Размышления">
            <span className={`select${busy || levels.empty ? ' disabled' : ''}`}>
              <select value={d.effort ?? ''} disabled={!!busy || levels.empty} aria-label="Глубина размышлений роли" onChange={(e) => set('effort', (e.currentTarget.value || null) as ProfileLevel | null)}>
                <option value="">{cap(levels.none)}</option>
                {levels.levels.map((l) => (
                  <option key={l} value={l}>
                    {cap(profileLevelLabel(l))}
                  </option>
                ))}
              </select>
              <IcChevronDown size={16} />
            </span>
          </Field>
        </div>
        <div className="role-grid">
          <Field label="Когда срабатывает" wide>
            <Seg label="Когда срабатывает роль" value={d.trigger} values={ROLE_TRIGGERS} words={ROLE_TRIGGER_LABEL} disabled={!!busy} onChange={(v: RoleTrigger) => set('trigger', v)} />
          </Field>
          <Field label="Как звать">
            <Seg label="Как звать роль" value={d.call} values={ROLE_CALLS} words={ROLE_CALL_LABEL} disabled={!!busy} onChange={(v: RoleCall) => set('call', v)} />
          </Field>
          <Field label="Права">
            <Seg label="Права роли" value={d.access} values={ROLE_ACCESS} words={ROLE_ACCESS_LABEL} disabled={!!busy} onChange={(v: RoleAccess) => set('access', v)} />
          </Field>
          <Field label="Уступить при лимите">
            <span className={`select${busy ? ' disabled' : ''}`}>
              <select value={d.quota ?? ''} disabled={!!busy} aria-label="Уступить при лимите" onChange={(e) => set('quota', e.currentTarget.value ? Number(e.currentTarget.value) : null)}>
                {QUOTAS.map((q) => (
                  <option key={q ?? 'none'} value={q ?? ''}>
                    {q === null ? 'Никогда' : `${q} %`}
                  </option>
                ))}
              </select>
              <IcChevronDown size={16} />
            </span>
          </Field>
        </div>
        <div className="role-gen">
          <div className="role-gen-fields">
            <textarea className="edit-text role-text" rows={2} placeholder="Коротко: для чего роль" aria-label="Для чего роль" value={about} disabled={!!busy || gen.busy} onChange={(e) => setAbout(e.currentTarget.value)} />
            <textarea
              className="edit-text role-text"
              rows={2}
              placeholder="1–2 примера задачи, по строке: где её звать или не звать"
              aria-label="Примеры задач"
              value={examples}
              disabled={!!busy || gen.busy}
              onChange={(e) => setExamples(e.currentTarget.value)}
            />
          </div>
          <div className="role-gen-bar">
            <button type="button" className="btn" disabled={!!busy || gen.busy} onClick={() => void generate()}>
              {gen.busy ? 'Пишу условия…' : 'Сгенерировать условия'}
            </button>
            {gen.note && <span className={gen.error ? 'set-err' : 'set-hint'}>{gen.note}</span>}
          </div>
        </div>
        <Field label="Когда звать">
          <textarea className="edit-text role-text" rows={2} aria-label="Когда звать" value={d.when} disabled={!!busy} onChange={(e) => set('when', e.currentTarget.value)} />
        </Field>
        <Field label="Когда не звать">
          <textarea className="edit-text role-text" rows={2} aria-label="Когда не звать" value={d.not} disabled={!!busy} onChange={(e) => set('not', e.currentTarget.value)} />
        </Field>
        <Field label="Что передать роли">
          <textarea className="edit-text role-text" rows={2} aria-label="Что передать роли" value={d.handoff} disabled={!!busy} onChange={(e) => set('handoff', e.currentTarget.value)} />
        </Field>
        <div className="prof-actions">
          <button className="btn primary" type="submit" disabled={!ready}>
            {busy === 'save' ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn ghost" type="button" disabled={!!busy} onClick={onDone}>
            Отмена
          </button>
          {role?.preset && (
            <button className="btn prof-file" type="button" disabled={!!busy} onClick={() => void reset()}>
              {busy === 'reset' ? 'Возвращаю…' : 'Вернуть как было'}
            </button>
          )}
          {role && !role.preset && (
            <button className="btn danger framed prof-file" type="button" disabled={!!busy} onClick={() => void drop()}>
              {busy === 'drop' ? 'Удаляю…' : 'Удалить'}
            </button>
          )}
        </div>
      </form>
    </SettingRow>
  );
}

/**
 * «Claude Code · opus · высокая» — what a role's row says under its name: where it runs (T-300). How it is called, its
 * rights and its conditions are in its form.
 */
export function roleHint(r: AgentRole, profiles: readonly ModelProfile[], providers?: readonly Provider[]): string {
  const name = (id: string) => providers?.find((p) => p.id === id)?.name ?? id;
  return roleWhere(r, profiles, name);
}

function RoleRow({ r, onEdit }: { r: AgentRole; onEdit: () => void }) {
  const profiles = useStore((s) => s.profiles)?.profiles ?? [];
  const providers = useStore((s) => s.providers)?.providers;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async (on: boolean) => {
    setBusy(true);
    setError(null);
    const { id: _id, preset: _p, ...save } = r;
    const why = await saveRole(r.id, { ...save, enabled: on });
    setBusy(false);
    if (why) setError(why);
  };
  const hint = error ? <Err text={error} /> : roleHint(r, profiles, providers);
  return (
    <SettingRow label={r.name} rowKey={`role:${r.id}`} hint={hint} className={r.enabled ? 'role-row has-switch on' : 'role-row has-switch'}>
      <Switch checked={r.enabled} label={`Роль «${r.name}»`} disabled={busy} onChange={(next) => void toggle(next)} />
      <button type="button" className="btn" disabled={busy} onClick={onEdit}>
        Изменить
      </button>
    </SettingRow>
  );
}

/** Which form is open: a role of the list by its id, a new one, none. */
type Open = { id: string } | { id: null; start: RoleSave } | null;

/** Keep the same sections mounted across a transient failure, including unsaved edits. */
export function RolesAvailability({ children }: { children: ReactNode }) {
  const list = useStore((s) => s.roles);
  const [error, setError] = useState<RolesError | null>(null);
  const unsupported = error === 'unavailable';
  const [busy, setBusy] = useState(false);
  const read = async () => {
    setBusy(true);
    setError(await loadRoles());
    setBusy(false);
  };
  useEffect(() => {
    void read();
    void loadProfiles();
    void loadProviders();
    void loadModels();
    void loadCodexModels();
    void loadAgyModels();
  }, []);
  return (
    <>
      {error && (
        <div className="set-list">
          <SettingRow label={<span className="set-err" role="alert">{unsupported ? 'Роли недоступны на этом сервере' : 'Не удалось загрузить роли'}</span>}>
            <button className="btn" disabled={busy} onClick={() => void read()}>Повторить</button>
          </SettingRow>
        </div>
      )}
      {list ? !unsupported && children : !error && <div className="empty-line">Читаю список…</div>}
    </>
  );
}

function RoleList({ own }: { own: boolean }) {
  const list = useStore((s) => s.roles);
  const [open, setOpen] = useState<Open>(null);
  if (!list) return <SettingRow label="Роли" hint="Читаю список…" />;
  const roles = list.roles.filter((r) => !r.preset === own);
  const done = () => setOpen(null);
  return (
    <>
      {roles.map((r) =>
        open?.id === r.id ? (
          <RoleForm key={r.id} role={r} start={(({ id: _i, preset: _p, ...s }) => s)(r)} onDone={done} />
        ) : (
          <RoleRow key={r.id} r={r} onEdit={() => setOpen({ id: r.id })} />
        ),
      )}
      {own &&
        (open && open.id === null ? (
          <RoleForm role={null} start={open.start} onDone={done} />
        ) : (
          <SettingRow label={roles.length ? 'Новая роль' : 'Своих ролей пока нет'} rowKey="ownRoles">
            <button className="btn" disabled={open !== null} onClick={() => setOpen({ id: null, start: BLANK })}>
              Добавить
            </button>
          </SettingRow>
        ))}
    </>
  );
}

/** «Готовые роли». */
export function PresetRoles() {
  return <RoleList own={false} />;
}

/** «Свои роли». */
export function OwnRoles() {
  return <RoleList own />;
}

/** «Что попадёт в контекст сессии»: the registry a session of the main agent on its configured default model/profile gets now. */
export function RolesContextPreview() {
  const list = useStore((s) => s.roles);
  const profiles = useStore((s) => s.profiles)?.profiles ?? [];
  const providers = useStore((s) => s.providers)?.providers;
  const settings = useStore((s) => s.settings?.settings);
  const main = useStore((s) => mainAgentOf(s.settings));
  const jump = useContext(SettingsNavContext);
  const [shown, setShown] = useState(() => jump?.expand?.kind === 'role-context');
  useExpandOnJump(
    (e) => e.kind === 'role-context',
    () => setShown(true),
  );
  const allProfiles = useMemo(() => [...profiles, ...providerModelProfiles(providers ?? [])], [profiles, providers]);
  const ctx = useMemo(
    () =>
      list
        ? rolesContext(
            list.roles,
            defaultSessionChoice(main, allProfiles, settings),
            allProfiles,
            (id) => providers?.find((p) => p.id === id)?.name ?? id,
            settings,
          )
        : null,
    [list, main, allProfiles, providers, settings],
  );
  if (!ctx) return null;
  const on = list!.roles.filter((r) => r.enabled).length;
  // the count is the row itself (T-300); the roles on the session's own model are skipped — the one line that says why fewer
  const label = !on ? 'Ни одна роль не включена' : `${AGENT_LABEL[main]} получит ${ctx.shown.length} из ${on}`;
  return (
    <SettingRow label={label} rowKey="roleContextOpen" hint={on && ctx.skipped.length ? 'Роли на модели сессии пропускаются' : undefined} wide>
      {ctx.text && (
        <>
          <button className="btn" onClick={() => setShown((v) => !v)}>
            {shown ? 'Скрыть' : 'Показать'}
          </button>
          {shown && <pre className="role-preview">{ctx.text}</pre>}
        </>
      )}
    </SettingRow>
  );
}

/** «Журнал вызовов»: the latest calls of the roles, to check how they trigger on real tasks. */
export function RoleCallLog() {
  const [log, setLog] = useState<{ entries: RoleCallEntry[]; file: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const read = async () => {
    setBusy(true);
    const next = await loadRoleLog();
    setFailed(!next);
    if (next) setLog(next);
    setBusy(false);
  };
  useEffect(() => {
    void read();
  }, []);
  if (!log && !failed) return <SettingRow label="Читаю…" />;
  return (
    <>
      <SettingRow rowKey="roleLog" label={failed ? <span className="set-err" role="alert">Не удалось прочитать журнал</span> : log?.entries.length ? 'Последние вызовы' : 'Вызовов пока нет'} hint={log?.file}>
        <button className="btn" disabled={busy} onClick={() => void read()}>
          {busy ? 'Читаю…' : 'Обновить'}
        </button>
      </SettingRow>
      {log?.entries.slice(0, 10).map((e, i) => (
        <SettingRow
          key={`${e.at}-${i}`}
          label={`«${e.role_name}» · ${ROLE_CALL_STATUS_LABEL[e.status] ?? e.status}`}
          hint={[new Date(e.at).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }), e.task ? taskRef(e.task, e.task_title) : 'чат', e.model, e.duration_ms ? durationText(e.duration_ms) : '', e.reason, e.status === 'skipped' || e.status === 'failed' ? e.result : ''].filter(Boolean).join(' · ')}
          className="role-log"
        />
      ))}
    </>
  );
}
