/**
 * «Настройки» → «Модели со своими инструкциями» (T-081, ui/design/settings.md §«Модели со своими инструкциями»): a model with a prompt of its own, which every
 * launch of a session on it appends to Claude Code's system prompt — a model of Claude Code's list or, since T-134, a
 * model of a provider of the Anthropic format (ui/design/providers.md §«Профили»). A row per profile — its name, its model
 * (and provider), its thinking level and how long its prompt is, «Изменить» and «Удалить»; «Изменить» and «Добавить»
 * open the form in place: the name, the model, the level, the prompt. The chat lists the profiles first in its model menu.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent } from 'react';
import type { AgyModel, CodexModel, ModelOption, ModelProfile, ProfileLevel, ProfilePromptMode, ProfileSendMode, Provider } from '@shared/api';
import {
  DEFAULT_PROFILE_PROMPT_MODE,
  DEFAULT_PROFILE_SEND_MODE,
  PROFILE_NAME_MAX,
  PROFILE_PROMPT_MAX,
  PROFILE_PROMPT_MODES,
  PROFILE_SEND_MODES,
  profileAgent,
  profileLayoutSwitch,
  profilePromptMode,
  profileSendMode,
} from '@shared/api';
import { AGENT_LABEL, PROFILE_PROMPT_MODE_LABEL, PROFILE_SEND_MODE_LABEL, plural, profileLevelLabel } from '@shared/labels';
import { IcChevronDown, IcHarness } from '../icons2';
import { countInvisible } from '../lib/invisible';
import { carriesFiles, readPromptFile, type PromptFileWay } from '../lib/promptfile';
import { choiceAgent, choiceValue, keepLevel, parseChoice, profileHintWords, profileLevels, profileModel, profileModelGroups, type ModelChoice } from '../lib/providers';
import { removeProfile, saveProfile } from '../profiles';
import { loadAgyModels, loadCodexModels } from '../settings';
import { useStore } from '../store';
import { InvisibleMarks } from './InvisibleMarks';
import { SettingRow } from './settings/primitives';
import { Switch, canTriggerRowToggle } from './Switch';

const Err = ({ text }: { text: string }) => <span className="set-err">{text}</span>;
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

/** «DeepSeek V4.1 Flash · OpenRouter · высокая» — what a profile row says under its name. */
export function profileHint(
  p: ModelProfile,
  models: readonly ModelOption[],
  providers?: readonly Provider[],
  codexModels?: readonly CodexModel[],
  agyModels?: readonly AgyModel[],
): string {
  return profileHintWords(p, models, providers, codexModels, agyModels);
}

/** What the form edits: a new profile (`id` null) or one of the list. */
export interface ProfileDraft {
  id: string | null;
  name: string;
  /** null — not chosen yet */
  choice: ModelChoice | null;
  level: ProfileLevel | null;
  prompt: string;
  prompt_mode: ProfilePromptMode;
  layout_switch: boolean;
  send_mode: ProfileSendMode;
}

/**
 * The model of a profile: Claude Code, Codex, Antigravity, and QED providers.
 * A native <select> drawn like `ModelSelect`; a value no longer offered stays as its own disabled entry.
 */
function ProfileModelSelect({
  value,
  models,
  providers,
  codexModels,
  agyModels,
  onChange,
  disabled,
}: {
  value: ModelChoice | null;
  models: readonly ModelOption[];
  providers: readonly Provider[];
  codexModels: readonly CodexModel[];
  agyModels: readonly AgyModel[];
  onChange: (c: ModelChoice) => void;
  disabled: boolean;
}) {
  const groups = profileModelGroups(models, providers, codexModels, agyModels);
  const current = value ? choiceValue(value) : '';
  const listed = !!value && groups.some((g) => g.options.some((o) => o.value === current));
  const lost = value && !listed ? profileModel(value, models, providers, codexModels, agyModels) : null;
  const lostAgent = value ? choiceAgent(value) : 'claude';
  const isDisabled = disabled || !groups.length;
  return (
    <span className={`select${isDisabled ? ' disabled' : ''}`}>
      <select
        value={current}
        disabled={isDisabled}
        aria-label="Модель профиля"
        onChange={(e) => {
          const c = parseChoice(e.currentTarget.value);
          if (c) onChange(c);
        }}
      >
        {!value && <option value="" disabled />}
        {lost && (
          <option value={current} disabled>
            {[lost.model, lostAgent !== 'claude' ? AGENT_LABEL[lostAgent] : null, lost.provider].filter(Boolean).join(' · ')}
          </option>
        )}
        {groups.map((g) =>
          g.label === null ? (
            g.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))
          ) : (
            <optgroup key={g.label} label={g.label}>
              {g.options.map((o) => (
                <option key={o.value} value={o.value}>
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

export function ProfileForm({
  draft,
  models,
  providers,
  codexModels,
  agyModels,
  dir,
  onDone,
}: {
  draft: ProfileDraft;
  models: readonly ModelOption[];
  providers: readonly Provider[] | undefined;
  codexModels: readonly CodexModel[];
  agyModels: readonly AgyModel[];
  dir: string;
  onDone: () => void;
}) {
  const [name, setName] = useState(draft.name);
  const [choice, setChoice] = useState<ModelChoice | null>(draft.choice);
  const [level, setLevel] = useState<ProfileLevel | null>(draft.level);
  const [prompt, setPrompt] = useState(draft.prompt);
  const [promptMode, setPromptMode] = useState<ProfilePromptMode>(draft.prompt_mode);
  const [layoutSwitch, setLayoutSwitch] = useState(draft.layout_switch);
  const [sendMode, setSendMode] = useState<ProfileSendMode>(draft.send_mode);
  const [busy, setBusy] = useState<'save' | 'drop' | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** T-145: the instructions are a dropped file's text, not edited since — the hint names the file */
  const [fromFile, setFromFile] = useState<{ name: string; chars: number } | null>(null);
  /** why the last dropped file was not taken */
  const [fileWhy, setFileWhy] = useState<string | null>(null);
  /** a file is dragged over the form: enters minus leaves, as the form's own fields fire them too */
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  /** the last drop, pick or keystroke: a read that ends after a newer one does not overwrite it */
  const turn = useRef(0);
  /** T-147: the hidden file input «Выбрать файл…» opens */
  const fileInput = useRef<HTMLInputElement>(null);
  /** T-151: the instructions' field — its invisible characters are marked over it */
  const promptField = useRef<HTMLTextAreaElement>(null);
  const hidden = useMemo(() => countInvisible(prompt), [prompt]);
  const long = prompt.length > PROFILE_PROMPT_MAX;
  const ready = !!name.trim() && !!choice && !long && !busy;
  const dirty =
    name !== draft.name ||
    (choice ? choiceValue(choice) : '') !== (draft.choice ? choiceValue(draft.choice) : '') ||
    level !== draft.level ||
    prompt !== draft.prompt ||
    promptMode !== draft.prompt_mode ||
    layoutSwitch !== draft.layout_switch ||
    sendMode !== draft.send_mode;
  // A file dropped past the form would make the browser open it in place of the board, the form unsaved: while the
  // form is open such a drop does nothing (the form's own handlers take theirs first and mark the event).
  useEffect(() => {
    const guard = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer || !carriesFiles(e.dataTransfer.types)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'none';
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);
  const dragEnter = (e: DragEvent<HTMLFormElement>) => {
    if (!carriesFiles(e.dataTransfer.types)) return;
    depth.current += 1;
    setOver(true);
  };
  const dragLeave = (e: DragEvent<HTMLFormElement>) => {
    if (!carriesFiles(e.dataTransfer.types)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (!depth.current) setOver(false);
  };
  const dragOver = (e: DragEvent<HTMLFormElement>) => {
    if (!carriesFiles(e.dataTransfer.types)) return; // a text selection drops into a field as usual
    e.preventDefault();
    e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
  };
  /** a dropped or picked file → the instructions, or the refusal under the form */
  const take = async (files: File[], way: PromptFileWay) => {
    const mine = ++turn.current;
    const read = await readPromptFile(files, way);
    if (mine !== turn.current) return;
    if (!read.ok) {
      setFileWhy(read.why);
      return;
    }
    setPrompt(read.text);
    setFromFile({ name: files[0]!.name, chars: read.text.length });
    setFileWhy(null);
    setError(null);
  };
  const drop = async (e: DragEvent<HTMLFormElement>) => {
    if (!carriesFiles(e.dataTransfer.types)) return;
    e.preventDefault();
    depth.current = 0;
    setOver(false);
    if (busy) return;
    // the list lives only while the event does: taken before the read waits
    await take(Array.from(e.dataTransfer.files), 'drop');
  };
  /** T-147: the file of the system's dialog («Выбрать файл…») — the way a phone has, where nothing is dropped */
  const picked = async (input: HTMLInputElement) => {
    const files = Array.from(input.files ?? []);
    try {
      // none — the dialog was closed without a file: the instructions stay, no words
      if (files.length && !busy) await take(files, 'pick');
    } finally {
      // the same file picked again fires `change` only on an emptied input
      input.value = '';
    }
  };
  const type = (text: string) => {
    turn.current += 1;
    setPrompt(text);
    setFromFile(null);
    setFileWhy(null);
  };
  const levels = choice ? profileLevels(choice, models, providers, codexModels, agyModels) : null;
  const pick = (c: ModelChoice) => {
    setChoice(c);
    // a level the new model does not have goes back to «как у модели» / «как в настройках»
    setLevel((l) => keepLevel(l, profileLevels(c, models, providers, codexModels, agyModels).levels));
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || !choice) return;
    setBusy('save');
    setError(null);
    const agent = choiceAgent(choice);
    const why = await saveProfile(draft.id, {
      name: name.trim(),
      model: choice.model,
      prompt,
      prompt_mode: promptMode === DEFAULT_PROFILE_PROMPT_MODE ? null : promptMode,
      layout_switch: layoutSwitch ? true : null,
      send_mode: sendMode === DEFAULT_PROFILE_SEND_MODE ? null : sendMode,
      agent: agent === 'claude' ? null : agent,
      provider: choice.provider,
      level: levels && !levels.empty ? level : null,
    });
    setBusy(null);
    if (why) setError(why);
    else onDone();
  };
  const remove = async () => {
    if (!draft.id || busy || !window.confirm(`Удалить профиль «${draft.name}» вместе с инструкциями?`)) return;
    setBusy('drop');
    setError(null);
    const why = await removeProfile(draft.id);
    setBusy(null);
    if (why) setError(why);
    else onDone();
  };
  // the file of a saved profile — it can be edited in an editor too; the only words a plain form keeps (T-300)
  const where = draft.id && dir ? `Файл: ${dir}\\${draft.id}.md` : undefined;
  const hint = error ? (
    <Err text={`Не сохранено: ${error}`} />
  ) : fileWhy ? (
    <Err text={fileWhy} />
  ) : long ? (
    <Err text={`Инструкции длиннее ${PROFILE_PROMPT_MAX.toLocaleString('ru-RU')} знаков → сократи их.`} />
  ) : fromFile ? (
    `Из файла «${fromFile.name}»: ${fromFile.chars.toLocaleString('ru-RU')} ${plural(fromFile.chars, ['знак', 'знака', 'знаков'])}${hidden ? `, невидимых ${hidden.toLocaleString('ru-RU')} — отмечены чертой` : ''}`
  ) : hidden ? (
    // T-151: a field draws invisible characters with no width — the words say they are there and stay
    `Невидимых знаков: ${hidden.toLocaleString('ru-RU')} — отмечены чертой, сохранятся как есть`
  ) : (
    where
  );
  return (
    <SettingRow label={draft.id ? `Профиль «${draft.name}»` : 'Новый профиль'} hint={hint} wide>
      <form className="prof-form" onSubmit={save} onDragEnter={dragEnter} onDragLeave={dragLeave} onDragOver={dragOver} onDrop={(e) => void drop(e)}>
        <div className="prof-head">
          <label className="role-field">
            <span className="role-field-label">Название</span>
            <input
              className="input"
              type="text"
              autoFocus
              maxLength={PROFILE_NAME_MAX}
              placeholder="Например, «Аудит кода»"
              aria-label="Название профиля"
              value={name}
              disabled={!!busy}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </label>
          <label className="role-field">
            <span className="role-field-label">Модель</span>
            <ProfileModelSelect value={choice} models={models} providers={providers ?? []} codexModels={codexModels} agyModels={agyModels} onChange={pick} disabled={!!busy} />
          </label>
          <label className="role-field">
            <span className="role-field-label">Размышления</span>
            <span className={`select${busy || !levels || levels.empty ? ' disabled' : ''}`}>
              <select
                value={level ?? ''}
                disabled={!!busy || !levels || levels.empty}
                aria-label="Уровень размышлений профиля"
                onChange={(e) => setLevel((e.currentTarget.value || null) as ProfileLevel | null)}
              >
                <option value="">{cap(levels?.none ?? 'Сначала модель')}</option>
                {levels?.levels.map((l) => (
                  <option key={l} value={l}>
                    {cap(profileLevelLabel(l))}
                  </option>
                ))}
              </select>
              <IcChevronDown size={16} />
            </span>
          </label>
        </div>
        <div className="role-grid">
          <div className="role-field wide">
            <span className="role-field-label">Передача инструкций</span>
            <div className="seg" role="radiogroup" aria-label="Передача инструкций профиля">
              {PROFILE_PROMPT_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={promptMode === m}
                  className={promptMode === m ? 'on' : ''}
                  disabled={!!busy}
                  onClick={() => setPromptMode(m)}
                >
                  {PROFILE_PROMPT_MODE_LABEL[m]}
                </button>
              ))}
            </div>
          </div>
          <div className="role-field">
            <span className="role-field-label">Отправка сообщений</span>
            <div className="seg" role="radiogroup" aria-label="Отправка сообщений профиля">
              {PROFILE_SEND_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={sendMode === m}
                  className={sendMode === m ? 'on' : ''}
                  disabled={!!busy}
                  onClick={() => setSendMode(m)}
                >
                  {PROFILE_SEND_MODE_LABEL[m]}
                </button>
              ))}
            </div>
          </div>
        </div>
        <div
          className={`prov-inline has-switch${!busy ? ' clickable' : ''}`}
          onClick={(e) => {
            if (!busy && canTriggerRowToggle(e)) setLayoutSwitch((v) => !v);
          }}
        >
          <span className="prov-inline-text">
            <span className="set-label">Смена раскладки</span>
            {layoutSwitch !== draft.layout_switch && <span className="set-hint form-dirty">Изменится после сохранения</span>}
          </span>
          <Switch checked={layoutSwitch} label="Смена раскладки профиля" disabled={!!busy} onChange={setLayoutSwitch} />
        </div>
        <div className="role-field">
          <span className="role-field-label">Инструкции</span>
          <div className="prof-prompt-wrap">
            <textarea
              ref={promptField}
              className={`edit-text prof-prompt${over ? ' drop-over' : ''}`}
              spellCheck={false}
              placeholder="Инструкции. Файл можно перетащить сюда."
              aria-label="Инструкции профиля"
              value={prompt}
              readOnly={!!busy}
              onChange={(e) => type(e.currentTarget.value)}
            />
            <InvisibleMarks field={promptField} text={prompt} />
          </div>
        </div>
        {/* no `accept`: a phone's dialog greys out a .md it knows no type of; what is not text the read refuses in words */}
        <input ref={fileInput} type="file" hidden tabIndex={-1} aria-hidden="true" onChange={(e) => void picked(e.currentTarget)} />
        {dirty && <div className="form-dirty">Есть несохранённые изменения</div>}
        <div className="prof-actions">
          <button className="btn primary" type="submit" disabled={!ready}>
            {busy === 'save' ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn ghost" type="button" disabled={!!busy} onClick={onDone}>
            Отмена
          </button>
          <button className="btn prof-file" type="button" disabled={!!busy} onClick={() => fileInput.current?.click()}>
            Выбрать файл…
          </button>
          {draft.id && (
            <button className="btn danger framed" type="button" disabled={!!busy} onClick={() => void remove()}>
              {busy === 'drop' ? 'Удаляю…' : 'Удалить'}
            </button>
          )}
        </div>
      </form>
    </SettingRow>
  );
}

function ProfileRow({
  p,
  models,
  providers,
  codexModels,
  agyModels,
  onEdit,
}: {
  p: ModelProfile;
  models: readonly ModelOption[];
  providers: readonly Provider[] | undefined;
  codexModels: readonly CodexModel[];
  agyModels: readonly AgyModel[];
  onEdit: () => void;
}) {
  const agent = profileAgent(p);
  return (
    <SettingRow
      label={
        <span className="prof-label">
          <IcHarness agent={agent} size={16} />
          <span>{p.name}</span>
        </span>
      }
      rowKey={`profile:${p.id}`}
      hint={profileHint(p, models, providers, codexModels, agyModels)}
    >
      <button type="button" className="btn" onClick={onEdit}>
        Изменить
      </button>
    </SettingRow>
  );
}

/** The rows of «Модели со своими инструкциями». */
export function ProfilesSettings() {
  const list = useStore((s) => s.profiles);
  const models = useStore((s) => s.models)?.models ?? [];
  const providers = useStore((s) => s.providers)?.providers;
  const codexModels = useStore((s) => s.codexModels)?.models ?? [];
  const agyModels = useStore((s) => s.agyModels)?.models ?? [];
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  useEffect(() => {
    void loadCodexModels();
    void loadAgyModels();
  }, []);
  const profiles = list?.profiles ?? [];
  const done = () => setDraft(null);
  if (!list) return <SettingRow label="Профили" hint="Читаю список…" />;
  return (
    <>
      {profiles.map((p) =>
        draft?.id === p.id ? (
          <ProfileForm key={p.id} draft={draft} models={models} providers={providers} codexModels={codexModels} agyModels={agyModels} dir={list.dir} onDone={done} />
        ) : (
          <ProfileRow
            key={p.id}
            p={p}
            models={models}
            providers={providers}
            codexModels={codexModels}
            agyModels={agyModels}
            onEdit={() =>
              setDraft({
                id: p.id,
                name: p.name,
                choice: { ...(p.agent && p.agent !== 'claude' ? { agent: p.agent } : {}), provider: p.provider ?? null, model: p.model },
                level: p.level ?? null,
                prompt: p.prompt,
                prompt_mode: profilePromptMode(p),
                layout_switch: profileLayoutSwitch(p),
                send_mode: profileSendMode(p),
              })
            }
          />
        ),
      )}
      {draft?.id === null ? (
        <ProfileForm draft={draft} models={models} providers={providers} codexModels={codexModels} agyModels={agyModels} dir={list.dir} onDone={done} />
      ) : (
        <SettingRow label="Новый профиль" rowKey="newProfile">
          <button
            className="btn"
            disabled={draft !== null}
            onClick={() =>
              setDraft({
                id: null,
                name: '',
                choice: null,
                level: null,
                prompt: '',
                prompt_mode: DEFAULT_PROFILE_PROMPT_MODE,
                layout_switch: false,
                send_mode: DEFAULT_PROFILE_SEND_MODE,
              })
            }
          >
            Добавить
          </button>
        </SettingRow>
      )}
    </>
  );
}
