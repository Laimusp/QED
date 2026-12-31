/**
 * «Настройки» → «Статус в Discord» (T-316): opt-in work activity tracker & local Discord Rich Presence.
 *
 * Off by default: when off, the server opens no Discord IPC pipes and runs no Windows OS window/idle polling.
 * Shows live status from `GET /api/presence` while open, Application ID input, optional project allowlist
 * (all project/task/chat names stay hidden by default), and custom game / exclusion executable lists.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  DISCORD_APP_ID_RE,
  normalizeDiscordGameEntry,
  normalizeDiscordProjectEntry,
  type DiscordIconStatus,
  type WorkPresenceSnapshot,
} from '@shared/api';
import { DISCORD_RPC_STATUS_LABEL, PRESENCE_CLIENT_LABEL, WORK_MODE_LABEL, formatWorkDuration } from '@shared/labels';
import { rest } from '../api';
import { projectKey, projectName } from '../lib/projects';
import {
  OLD_SERVER,
  noDiscordPresence,
  setDiscordAppId,
  setDiscordGamesExtra,
  setDiscordGamesIgnore,
  setDiscordPresence,
  setDiscordProjectWhitelist,
} from '../settings';
import { useStore, type UiState } from '../store';
import { SettingRow } from './settings/primitives';
import { Switch } from './Switch';

const POLL_MS = 5_000;

function saveError(e: UiState['settingsSaveError'], keys: string[]): string | null {
  return e && e.keys.some((k) => keys.includes(k)) ? `Не сохранено: ${e.message}` : null;
}

function statusDotClass(snap: WorkPresenceSnapshot): string {
  if (snap.mode === 'game' || snap.discord_status === 'connecting' || snap.discord_status === 'no-app-id') return 'dot8 warn';
  if (snap.discord_status === 'connected') return 'dot8 ok';
  return 'dot8';
}

function liveStatusHint(snap: WorkPresenceSnapshot | null): ReactNode {
  if (!snap) return 'Читаю состояние…';
  if (snap.discord_status === 'no-app-id') {
    return (
      <span className="voice-ok">
        <span className="dot8 warn" aria-hidden />
        Укажи Application ID ниже
      </span>
    );
  }
  const parts: string[] = [];
  if (snap.mode === 'game') {
    parts.push(snap.game_name ? `В игре (${snap.game_name}) — статус скрыт` : 'В игре — статус скрыт');
  } else if (snap.discord_status === 'connected') {
    const mode = WORK_MODE_LABEL[snap.mode];
    const dev = snap.device ? ` · ${PRESENCE_CLIENT_LABEL[snap.device]}` : '';
    parts.push(`Подключён · ${mode}${dev}`);
  } else {
    parts.push(DISCORD_RPC_STATUS_LABEL[snap.discord_status]);
  }
  if (snap.today_active_ms > 0) parts.push(`за день ${formatWorkDuration(snap.today_active_ms)}`);
  if (snap.discord_error) parts.push(snap.discord_error);
  return (
    <span className="voice-ok">
      <span className={statusDotClass(snap)} aria-hidden />
      {parts.join(' · ')}
    </span>
  );
}

function AppIdRow({ value, disabled, error }: { value: string | null; disabled: boolean; error: string | null }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const save = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!DISCORD_APP_ID_RE.test(trimmed)) {
      setLocalError('Нужно число из 17–22 цифр из Discord Developer Portal');
      return;
    }
    setLocalError(null);
    setDiscordAppId(trimmed);
    setDraft('');
    setEditing(false);
  };

  const problem = localError ?? error;

  if (value && !editing) {
    return (
      <SettingRow label="ID приложения" rowKey="discordAppId" hint={problem ? <span className="set-err">{problem}</span> : value}>
        <button
          className="btn"
          disabled={disabled}
          onClick={() => {
            setDraft(value);
            setLocalError(null);
            setEditing(true);
          }}
        >
          Заменить
        </button>
        <button
          className="btn danger framed"
          disabled={disabled}
          onClick={() => {
            setLocalError(null);
            setDiscordAppId(null);
          }}
        >
          Убрать
        </button>
      </SettingRow>
    );
  }

  const hint = problem ? (
    <span className="set-err">{problem}</span>
  ) : (
    <>
      Идентификатор приложения с{' '}
      <a className="linklike" href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">
        discord.com/developers/applications
      </a>
    </>
  );

  return (
    <SettingRow label="ID приложения" rowKey="discordAppId" hint={hint} wide>
      <form className="remote-key" onSubmit={save}>
        <input
          className="input"
          type="text"
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          placeholder="123456789012345678"
          aria-label="ID приложения Discord"
          value={draft}
          disabled={disabled}
          onChange={(e) => {
            setDraft(e.target.value);
            if (localError) setLocalError(null);
          }}
        />
        <button className="btn" type="submit" disabled={disabled || !draft.trim()}>
          Сохранить
        </button>
        {value && (
          <button
            className="btn ghost"
            type="button"
            disabled={disabled}
            onClick={() => {
              setEditing(false);
              setDraft('');
              setLocalError(null);
            }}
          >
            Отмена
          </button>
        )}
      </form>
    </SettingRow>
  );
}

export function DiscordIconRow({
  appId,
  status,
  checking,
  onCheck,
}: {
  appId: string;
  status: DiscordIconStatus;
  checking: boolean;
  onCheck: () => void;
}) {
  const portalUrl = `https://discord.com/developers/applications/${encodeURIComponent(appId)}/information`;
  const hint =
    status === 'ok' ? (
      <span className="voice-ok">
        <span className="dot8 ok" aria-hidden />
        Значок загружен и передаётся в статус
      </span>
    ) : status === 'missing' ? (
      <span className="voice-ok">
        <span className="dot8 warn" aria-hidden />
        В приложении Discord не загружен значок — в профиле будет «?»
      </span>
    ) : (
      'Загрузи значок QED в настройках приложения Discord (App Icon или Art Assets)'
    );

  return (
    <SettingRow label="Значок" rowKey="discordIcon" hint={hint}>
      <div className="discord-actions">
        <a className="btn" href="/icon-maskable-512.png?v=50f2f225c663" download="qed-icon.png">
          Скачать
        </a>
        {status !== 'ok' && (
          <a className="btn" href={portalUrl} target="_blank" rel="noreferrer">
            Открыть в Discord
          </a>
        )}
        <button className="btn" type="button" disabled={checking} onClick={onCheck}>
          {checking ? 'Проверяю…' : 'Проверить'}
        </button>
      </div>
    </SettingRow>
  );
}

function ProjectWhitelistRow({ list, disabled, error }: { list: readonly string[]; disabled: boolean; error: string | null }) {
  const repo = useStore((s) => s.repo);
  const recent = useStore((s) => s.recent);
  const prefs = useStore((s) => s.projects);
  const [input, setInput] = useState('');

  // Collect deduplicated known project roots (open + pinned + recent)
  const knownRoots: string[] = [];
  const seenKeys = new Set<string>();
  for (const root of [repo?.root, ...prefs.pinned, ...recent]) {
    if (!root) continue;
    const k = projectKey(root);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    knownRoots.push(root);
  }

  const hasEntry = (entry: string): boolean => {
    const k = projectKey(entry);
    const low = entry.toLowerCase();
    return list.some((item) => projectKey(item) === k || item.toLowerCase() === low);
  };

  const toggleRoot = (root: string) => {
    const k = projectKey(root);
    const exists = list.some((item) => projectKey(item) === k);
    const next = exists ? list.filter((item) => projectKey(item) !== k) : [...list, root];
    setDiscordProjectWhitelist(next);
  };

  const removeCustom = (entry: string) => {
    const low = entry.toLowerCase();
    setDiscordProjectWhitelist(list.filter((item) => item.toLowerCase() !== low));
  };

  const addCustom = (e: FormEvent) => {
    e.preventDefault();
    const norm = normalizeDiscordProjectEntry(input);
    if (!norm) return;
    if (!hasEntry(norm)) setDiscordProjectWhitelist([...list, norm]);
    setInput('');
  };

  // Whitelisted entries that are not in the known project roots list (e.g. typed manually)
  const customOnly = list.filter((entry) => !knownRoots.some((r) => projectKey(r) === projectKey(entry)));

  return (
    <SettingRow
      label="Показывать названия проектов"
      rowKey="discordProjects"
      hint={error ? <span className="set-err">{error}</span> : 'Названия задач и чатов останутся скрыты'}
      wide
    >
      <div className="discord-block">
        {knownRoots.length > 0 && (
          <div className="discord-chips" role="group" aria-label="Известные проекты">
            {knownRoots.map((root) => {
              const on = hasEntry(root);
              const name = projectName(prefs, root);
              return (
                <button
                  key={root}
                  type="button"
                  className={`btn sm discord-chip${on ? ' on' : ''}`}
                  aria-pressed={on}
                  disabled={disabled}
                  title={root}
                  onClick={() => toggleRoot(root)}
                >
                  {name}
                </button>
              );
            })}
          </div>
        )}
        {customOnly.length > 0 && (
          <div className="discord-chips">
            {customOnly.map((entry) => (
              <button
                key={entry}
                type="button"
                className="btn sm discord-chip on"
                disabled={disabled}
                title={`Убрать «${entry}»`}
                onClick={() => removeCustom(entry)}
              >
                {entry} ×
              </button>
            ))}
          </div>
        )}
        <form className="remote-key" onSubmit={addCustom}>
          <input
            className="input"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="Имя проекта или путь к папке"
            aria-label="Добавить проект в белый список"
            value={input}
            disabled={disabled}
            onChange={(e) => setInput(e.target.value)}
          />
          <button className="btn" type="submit" disabled={disabled || !input.trim()}>
            Добавить
          </button>
        </form>
      </div>
    </SettingRow>
  );
}

function ExeListRow({
  label,
  rowKey,
  hint,
  placeholder,
  ariaAdd,
  list,
  disabled,
  error,
  onChange,
}: {
  label: string;
  rowKey: string;
  hint: string;
  placeholder: string;
  ariaAdd: string;
  list: readonly string[];
  disabled: boolean;
  error: string | null;
  onChange: (next: string[]) => void;
}) {
  const [input, setInput] = useState('');

  const add = (e: FormEvent) => {
    e.preventDefault();
    const norm = normalizeDiscordGameEntry(input);
    if (!norm) return;
    if (!list.some((x) => x.toLowerCase() === norm)) onChange([...list, norm]);
    setInput('');
  };

  const remove = (exe: string) => {
    onChange(list.filter((x) => x.toLowerCase() !== exe.toLowerCase()));
  };

  return (
    <SettingRow label={label} rowKey={rowKey} hint={error ? <span className="set-err">{error}</span> : hint} wide>
      <div className="discord-block">
        {list.length > 0 && (
          <div className="discord-chips">
            {list.map((exe) => (
              <button key={exe} type="button" className="btn sm discord-chip on" disabled={disabled} title={`Убрать ${exe}`} onClick={() => remove(exe)}>
                {exe} ×
              </button>
            ))}
          </div>
        )}
        <form className="remote-key" onSubmit={add}>
          <input
            className="input"
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            aria-label={ariaAdd}
            value={input}
            disabled={disabled}
            onChange={(e) => setInput(e.target.value)}
          />
          <button className="btn" type="submit" disabled={disabled || !input.trim()}>
            Добавить
          </button>
        </form>
      </div>
    </SettingRow>
  );
}

export function DiscordSettings() {
  const settings = useStore((s) => s.settings);
  const error = useStore((s) => s.settingsError);
  const saveErr = useStore((s) => s.settingsSaveError);
  const [presence, setPresence] = useState<WorkPresenceSnapshot | null>(null);
  const [checkingIcon, setCheckingIcon] = useState(false);
  const genRef = useRef(0);

  const old = !!settings && noDiscordPresence(settings);
  const ready = !!settings && !error && !old;
  const on = ready ? settings.settings.discord_presence : null;

  useEffect(() => {
    const gen = ++genRef.current;
    if (!on) {
      setPresence(null);
      setCheckingIcon(false);
      return;
    }
    const poll = () => {
      void rest
        .presence()
        .then((snap) => {
          if (genRef.current === gen) setPresence(snap);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      genRef.current++;
      clearInterval(timer);
    };
  }, [on, settings?.settings.discord_app_id]);

  const checkIcon = () => {
    if (checkingIcon || !on) return;
    const gen = genRef.current;
    setCheckingIcon(true);
    void rest
      .presence(true)
      .then((snap) => {
        if (genRef.current === gen) setPresence(snap);
      })
      .catch(() => undefined)
      .finally(() => {
        if (genRef.current === gen) setCheckingIcon(false);
      });
  };

  const toggleProblem = error ?? (old ? OLD_SERVER : saveError(saveErr, ['discord_presence']));
  const toggleHint = toggleProblem ? (
    <span className="set-err">{toggleProblem}</span>
  ) : on ? (
    liveStatusHint(presence)
  ) : (
    'К Discord не подключается и окна ОС не опрашивает'
  );

  return (
    <>
      <section className="set-section">
        <div className="set-list">
          <SettingRow
            label="Показывать статус работы"
            rowKey="discordOn"
            hint={toggleHint}
            className="has-switch"
            onToggle={on !== null && !error && !old ? () => setDiscordPresence(!on) : undefined}
          >
            <Switch
              checked={on}
              label="Показывать статус работы"
              disabled={!!error || old}
              onChange={setDiscordPresence}
            />
          </SettingRow>
          {on && settings && (
            <>
              <AppIdRow value={settings.settings.discord_app_id} disabled={!ready} error={saveError(saveErr, ['discord_app_id'])} />
              {settings.settings.discord_app_id && (
                <DiscordIconRow
                  appId={settings.settings.discord_app_id}
                  status={presence?.discord_icon ?? 'unknown'}
                  checking={checkingIcon}
                  onCheck={checkIcon}
                />
              )}
            </>
          )}
        </div>
      </section>
      {on && settings && (
        <section className="set-section">
          <div className="set-list">
            <ProjectWhitelistRow list={settings.settings.discord_project_whitelist} disabled={!ready} error={saveError(saveErr, ['discord_project_whitelist'])} />
            <ExeListRow
              label="Скрывать статус в играх"
              rowKey="discordGamesExtra"
              hint="Имена .exe, при которых статус скрывается"
              placeholder="mygame.exe"
              ariaAdd="Добавить игру по имени .exe"
              list={settings.settings.discord_games_extra}
              disabled={!ready}
              error={saveError(saveErr, ['discord_games_extra'])}
              onChange={setDiscordGamesExtra}
            />
            <ExeListRow
              label="Не считать играми"
              rowKey="discordGamesIgnore"
              hint="Имена .exe, которые никогда не считать игрой"
              placeholder="blender.exe"
              ariaAdd="Добавить исключение игры по имени .exe"
              list={settings.settings.discord_games_ignore}
              disabled={!ready}
              error={saveError(saveErr, ['discord_games_ignore'])}
              onChange={setDiscordGamesIgnore}
            />
          </div>
        </section>
      )}
    </>
  );
}
