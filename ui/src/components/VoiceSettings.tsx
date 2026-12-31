/** Voice engines and the shared network route. Secrets are write-only. */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  AGENT_KINDS,
  DEFAULT_VOICE_ARCHIVE_MAX_MB,
  DEFAULT_VOICE_CHUNK_SECONDS,
  NETWORK_AGENT_MODES,
  NETWORK_MODES,
  NETWORK_SCOPES,
  VOICE_ARCHIVE_MAX_MB,
  VOICE_ARCHIVE_MIN_MB,
  VOICE_CHUNK_MAX_SECONDS,
  VOICE_CHUNK_MIN_SECONDS,
  VOICE_ENGINES,
  VOICE_HOTKEY_OFF,
  VOICE_HOTKEY_PRESETS,
  captureVoiceHotkey,
  formatVoiceArchiveBytes,
  formatVoiceArchiveCount,
  formatVoiceHotkey,
  formatVoiceHotkeyModifiers,
  isVoiceHotkeyPreset,
  parseVoiceArchiveMaxMbInput,
  parseVoiceChunkSecondsInput,
  type AgentKind,
  type NetworkAgentMode,
  type NetworkAgents,
  type NetworkMode,
  type NetworkScope,
  type VoiceArchiveUpdate,
  type VoiceCheckResponse,
  type VoiceChunkingUpdate,
  type VoiceEngine,
} from '@shared/api';
import {
  AGENT_LABEL,
  NETWORK_AGENT_MODE_LABEL,
  NETWORK_MODE_LABEL,
  NETWORK_SCOPE_LABEL,
  PROXY_KIND_LABEL,
  VOICE_ENGINE_LABEL,
  proxyLabel,
} from '@shared/labels';
import { IcChevronDown } from '../icons2';
import { MAC } from '../lib/appwindow';
import { planLabel } from '../lib/helpers';
import { loadProviders } from '../providers';
import { OLD_SERVER } from '../settings';
import { useStore } from '../store';
import { setVoiceHotkeyCapturing } from '../voice/hotkey';
import { voiceReady, checkVoice, clearVoiceArchive, loadVoice, loadVoiceArchive, loadVoiceModels, notReadyWords, saveVoice } from '../voice/settings';
import { LocalVoice } from './LocalVoice';
import { SettingRow } from './settings/primitives';
import { Switch } from './Switch';

const sentence = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const Err = ({ text }: { text: string }) => <span className="set-err">{sentence(text)}</span>;

/** The section is there once the server answered GET /api/voice (an older server has no voice input). */
export const useVoiceShown = () => useStore((s) => s.voice !== null);

/** «работает, задержка 340 мс» — or why OpenRouter was not reached. */
function wayWords(c: VoiceCheckResponse): ReactNode {
  if (!c.ok) return <Err text={c.error ?? 'OpenRouter не ответил'} />;
  return (
    <span className="voice-ok">
      <span className="dot8 ok" aria-hidden />
      {c.proxy ? `${proxyLabel(c.proxy)} — работает` : 'OpenRouter отвечает напрямую'}, задержка {c.latency_ms} мс
    </span>
  );
}

function KeyRow() {
  const status = useStore((s) => s.voice);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'save' | 'check' | 'forget' | null>(null);
  const [note, setNote] = useState<ReactNode>(null);
  const has = !!status?.key;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const k = key.trim();
    if (!k || busy) return;
    setBusy('save');
    setNote(null);
    const c = await checkVoice({ engine: 'openrouter', key: k });
    if (c.key?.ok === false || (!c.ok && c.error && !c.key)) {
      setBusy(null);
      setNote(<Err text={c.key?.error ?? c.error ?? 'ключ не принят'} />);
      return;
    }
    const why = await saveVoice({ key: k });
    setBusy(null);
    if (why) {
      setNote(<Err text={why} />);
      return;
    }
    setKey('');
    setEditing(false);
    // OpenRouter not reached: the key is kept, but not checked yet — the proxy may be what is missing
    setNote(c.ok ? <span className="voice-ok">Ключ работает</span> : <Err text={`Ключ сохранён, но не проверен: ${c.error ?? 'OpenRouter не ответил'}`} />);
  };
  const check = async () => {
    setBusy('check');
    setNote(null);
    const c = await checkVoice({ engine: 'openrouter' });
    setBusy(null);
    if (!c.ok) setNote(wayWords(c));
    else if (c.key?.ok === false) setNote(<Err text={c.key.error ?? 'OpenRouter не принял ключ'} />);
    else setNote(<span className="voice-ok">Ключ работает, задержка {c.latency_ms} мс</span>);
  };
  const forget = async () => {
    if (busy || !window.confirm('Убрать ключ OpenRouter с этого ПК? Голосовой ввод перестанет работать.')) return;
    setBusy('forget');
    const why = await saveVoice({ key: null });
    setBusy(null);
    setNote(why ? <Err text={why} /> : null);
  };
  if (has && !editing) {
    return (
      <SettingRow label="Ключ OpenRouter" rowKey="voiceRouterKey" hint={note ?? status?.key}>
        <button className="btn" disabled={!!busy} onClick={() => void check()}>
          {busy === 'check' ? 'Проверяю…' : 'Проверить'}
        </button>
        <button className="btn" disabled={!!busy} onClick={() => setEditing(true)}>
          Заменить
        </button>
        <button className="btn danger framed" disabled={!!busy} onClick={() => void forget()}>
          {busy === 'forget' ? 'Убираю…' : 'Убрать'}
        </button>
      </SettingRow>
    );
  }
  const hint = note ?? (
    <>
      Ключ — на{' '}
      <a className="linklike" href="https://openrouter.ai/keys" target="_blank" rel="noreferrer">
        openrouter.ai/keys
      </a>
    </>
  );
  return (
    <SettingRow label="Ключ OpenRouter" rowKey="voiceRouterKey" hint={hint} wide>
      <form className="remote-key" onSubmit={save}>
        <input
          className="input"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-or-v1-…"
          aria-label="Ключ OpenRouter"
          value={key}
          disabled={busy === 'save'}
          onChange={(e) => setKey(e.target.value)}
        />
        <button className="btn" type="submit" disabled={!key.trim() || !!busy}>
          {busy === 'save' ? 'Проверяю ключ…' : 'Сохранить'}
        </button>
        {has && (
          <button
            className="btn ghost"
            type="button"
            disabled={!!busy}
            onClick={() => {
              setEditing(false);
              setKey('');
              setNote(null);
            }}
          >
            Отмена
          </button>
        )}
      </form>
    </SettingRow>
  );
}

/** Shared or split network routing for QED services, providers and ordinary agents. */
export function ProxyRow() {
  const status = useStore((s) => s.voice);
  const saved = status?.proxy ?? null;
  const mode = status?.network_mode ?? (saved ? 'strict-proxy' : 'direct');
  const scope: NetworkScope = status?.network_scope ?? 'shared';
  const defaultAgent: NetworkAgentMode = mode === 'direct' ? 'direct' : 'proxy';
  const agents: NetworkAgents = status?.network_agents ?? { claude: defaultAgent, codex: defaultAgent, antigravity: defaultAgent };
  const saveMode = mode === 'direct' && !saved ? 'strict-proxy' : mode;
  const anyAgentProxy = scope === 'split' && AGENT_KINDS.some((a) => agents[a] === 'proxy');
  const isSocks = saved?.kind === 'socks4' || saved?.kind === 'socks5';
  const [editing, setEditing] = useState(false);
  const [line, setLine] = useState('');
  const [busy, setBusy] = useState<'check' | 'save' | 'forget' | null>(null);
  /** the last check: of the pasted line (`failed` keeps it for «Сохранить всё равно») or of the saved way */
  const [last, setLast] = useState<{ c: VoiceCheckResponse; failedLine?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** The pasted line: read, its kind found, OpenRouter reached through it — and saved when it works. */
  const tryLine = async (text: string) => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy('check');
    setError(null);
    setLast(null);
    const c = await checkVoice({ proxy: t });
    if (!c.ok) {
      setBusy(null);
      setLast({ c, failedLine: c.proxy ? t : undefined });
      return;
    }
    setBusy('save');
    const why = await saveVoice({ proxy: t, network_mode: saveMode, ...(c.proxy?.kind ? { proxy_kind: c.proxy.kind } : {}) });
    setBusy(null);
    if (why) {
      setError(why);
      return;
    }
    void loadProviders();
    setLine('');
    setEditing(false);
    setLast({ c });
  };
  const saveAnyway = async () => {
    const t = last?.failedLine;
    if (!t || busy) return;
    setBusy('save');
    const why = await saveVoice({ proxy: t, network_mode: saveMode });
    setBusy(null);
    if (why) setError(why);
    else {
      void loadProviders();
      setLine('');
      setEditing(false);
      setLast(null);
    }
  };
  const check = async () => {
    setBusy('check');
    setError(null);
    const c = await checkVoice({});
    setBusy(null);
    setLast({ c });
  };
  const forget = async () => {
    if (busy || ((mode !== 'direct' || anyAgentProxy) && !window.confirm('Убрать прокси и переключить все подключения на прямое?'))) return;
    setBusy('forget');
    const why = await saveVoice({ proxy: null, network_mode: 'direct' });
    setBusy(null);
    setLast(null);
    if (why) setError(why);
    else void loadProviders();
  };

  const choose = async (value: NetworkMode) => {
    if (busy || value === mode) return;
    setBusy('save');
    setLast(null);
    const why = await saveVoice({ network_mode: value });
    setBusy(null);
    setError(why || null);
  };
  const chooseScope = async (value: NetworkScope) => {
    if (busy || value === scope) return;
    setBusy('save');
    setLast(null);
    const why = await saveVoice({ network_scope: value });
    setBusy(null);
    setError(why || null);
  };
  const chooseAgent = async (agent: AgentKind, value: NetworkAgentMode) => {
    if (busy || agents[agent] === value) return;
    setBusy('save');
    setLast(null);
    const why = await saveVoice({ network_agents: { [agent]: value } });
    setBusy(null);
    setError(why || null);
  };

  const result = error ? <Err text={error} /> : busy === 'check' ? 'Проверяю, отвечает ли OpenRouter…' : busy === 'save' ? 'Сохраняю…' : last ? wayWords(last.c) : null;
  const modeHint =
    scope === 'split'
      ? mode === 'strict-proxy'
        ? 'Голос, каталоги и провайдеры. Если прокси недоступен, запросы остановятся'
        : mode === 'prefer-proxy'
          ? 'Голос, каталоги и провайдеры. При сбое прокси — напрямую, кроме провайдеров с «Требовать прокси»'
          : saved
            ? 'Голос и каталоги — напрямую; провайдеры с «Требовать прокси» — через прокси'
            : 'Голос, каталоги и провайдеры идут напрямую'
      : mode === 'strict-proxy'
        ? 'Агенты, провайдеры, голос и квоты. Если прокси недоступен, запросы остановятся'
        : mode === 'prefer-proxy'
          ? 'Агенты, провайдеры, голос и квоты. Если прокси недоступен, QED сможет подключиться напрямую'
          : saved
            ? 'QED подключается без прокси; провайдеры с «Требовать прокси» идут через прокси'
            : undefined;

  const agentHint = (agent: AgentKind): ReactNode => {
    if (agents[agent] !== 'proxy' || agent === 'antigravity' || !isSocks || !saved?.kind) return undefined;
    if (mode === 'prefer-proxy') return `${AGENT_LABEL[agent]} не поддерживает ${PROXY_KIND_LABEL[saved.kind]} — пойдёт напрямую`;
    return <Err text={`${AGENT_LABEL[agent]} поддерживает только HTTP или HTTPS`} />;
  };

  const proxyHint = result ?? (saved ? proxyLabel(saved) : undefined);
  return (
    <>
      <SettingRow label="Маршрут" rowKey="netScope" hint={scope === 'split' ? 'Агенты настраиваются отдельно от сервисов и провайдеров QED' : undefined}>
        <div className="seg" role="radiogroup" aria-label="Маршрут сети">
          {NETWORK_SCOPES.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={scope === s} className={scope === s ? 'on' : ''} disabled={!!busy} onClick={() => void chooseScope(s)}>
              {NETWORK_SCOPE_LABEL[s]}
            </button>
          ))}
        </div>
      </SettingRow>
      <SettingRow label={scope === 'split' ? 'Сервисы и провайдеры' : 'Подключение'} rowKey="netMode" hint={modeHint}>
        <span className="select">
          <select aria-label="Режим подключения" value={mode} disabled={!!busy} onChange={(e) => void choose(e.target.value as NetworkMode)}>
            {NETWORK_MODES.map((m) => (
              <option key={m} value={m} disabled={m !== 'direct' && !saved}>
                {NETWORK_MODE_LABEL[m]}
              </option>
            ))}
          </select>
          <IcChevronDown size={16} />
        </span>
      </SettingRow>
      {scope === 'split' && (
        <div className="set-sub">
          {AGENT_KINDS.map((agent) => (
            <SettingRow key={agent} label={AGENT_LABEL[agent]} rowKey={`net:${agent}`} hint={agentHint(agent)}>
              <div className="seg" role="radiogroup" aria-label={`Маршрут · ${AGENT_LABEL[agent]}`}>
                {NETWORK_AGENT_MODES.map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={agents[agent] === m}
                    className={agents[agent] === m ? 'on' : ''}
                    disabled={!!busy || (m === 'proxy' && !saved)}
                    onClick={() => void chooseAgent(agent, m)}
                  >
                    {NETWORK_AGENT_MODE_LABEL[m]}
                  </button>
                ))}
              </div>
            </SettingRow>
          ))}
        </div>
      )}
      {!editing ? (
        <SettingRow label="Адрес прокси" rowKey="proxy" hint={proxyHint}>
          <button className="btn" disabled={!!busy} onClick={() => void check()}>
            {busy === 'check' ? 'Проверяю…' : 'Проверить'}
          </button>
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => {
              setEditing(true);
              setLast(null);
              setError(null);
            }}
          >
            {saved ? 'Заменить' : 'Добавить'}
          </button>
          {saved && (
            <button className="btn danger framed" disabled={!!busy} onClick={() => void forget()}>
              {busy === 'forget' ? 'Убираю…' : 'Убрать'}
            </button>
          )}
        </SettingRow>
      ) : (
        <SettingRow
          label="Адрес прокси"
          rowKey="proxy"
          hint={result ?? `Проверка через OpenRouter. После сохранения${scope === 'split' ? ' для сервисов' : ''} — «${NETWORK_MODE_LABEL[saveMode]}»`}
          wide
        >
          <form
            className="remote-key"
            onSubmit={(e) => {
              e.preventDefault();
              void tryLine(line);
            }}
          >
            <input
              className="input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              placeholder="proxy.example.org:8080:логин:пароль или socks5://…"
              aria-label="Строка прокси"
              value={line}
              disabled={!!busy}
              onChange={(e) => {
                setLine(e.target.value);
                if (last) setLast(null);
              }}
              // pasted — checked at once: nothing to press
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text');
                if (!pasted.trim()) return;
                e.preventDefault();
                setLine(pasted.trim());
                void tryLine(pasted);
              }}
            />
            <button className="btn" type="submit" disabled={!line.trim() || !!busy}>
              {busy === 'check' ? 'Проверяю…' : 'Проверить'}
            </button>
            {last?.failedLine && (
              <button className="btn ghost" type="button" disabled={!!busy} onClick={() => void saveAnyway()}>
                Сохранить всё равно
              </button>
            )}
            <button
              className="btn ghost"
              type="button"
              disabled={!!busy}
              onClick={() => {
                setEditing(false);
                setLine('');
                setLast(null);
                setError(null);
              }}
            >
              Отмена
            </button>
          </form>
        </SettingRow>
      )}
    </>
  );
}

function ModelRow() {
  const status = useStore((s) => s.voice);
  const list = useStore((s) => s.voiceModels);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!status) return null;
  const models = list?.models ?? [];
  const value = status.model ?? status.default_model;
  const listed = models.some((m) => m.id === value);
  const name = (id: string) => models.find((m) => m.id === id)?.name ?? id;
  const problem = error ?? (list?.error && !models.length ? list.error : null);
  const hint = problem ? <Err text={problem} /> : list ? undefined : 'Читаю список…';
  const choose = async (id: string) => {
    setBusy(true);
    setError(null);
    const why = await saveVoice({ model: id === status.default_model && !status.model ? null : id });
    setBusy(false);
    if (why) setError(why);
  };
  return (
    <SettingRow label="Модель" rowKey="voiceModel" hint={hint}>
      <span className={`select${busy || !models.length ? ' disabled' : ''}`}>
        <select value={value} disabled={busy || !models.length} aria-label="Модель распознавания речи" onChange={(e) => void choose(e.currentTarget.value)}>
          {!listed && (
            <option value={value} disabled>
              {name(value)}
            </option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <IcChevronDown size={16} />
      </span>
    </SettingRow>
  );
}

function EngineRow() {
  const status = useStore((s) => s.voice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status?.engine) return null;
  const engine = status.engine;
  const choose = async (e: VoiceEngine) => {
    if (busy || e === engine) return;
    setBusy(true);
    setError(null);
    const why = await saveVoice({ engine: e });
    if (!why && e === 'openrouter') void loadVoiceModels();
    setBusy(false);
    if (why) setError(why);
  };
  const hint = error ? (
    <Err text={`Не сохранено: ${error}`} />
  ) : engine === 'local' ? (
    'Записи с компьютера и телефона распознаются на ПК с QED.'
  ) : engine === 'codex' ? (
    'Запись отправится в ChatGPT по входу Codex. Это экспериментальная функция, сервис может хранить запись'
  ) : engine === 'openai' ? (
    'Запись отправится только на указанный адрес. Подойдут OpenAI, Groq или свой сервер Whisper'
  ) : (
    'Запись отправится в OpenRouter. Расходы спишутся с его счёта'
  );
  return (
    <SettingRow className={engine === 'local' ? 'vl-engine' : undefined} label="Распознавание речи" rowKey="voiceEngine" hint={hint}>
      <span className="select">
        <select aria-label="Кто распознаёт речь" value={engine} disabled={busy} onChange={(e) => void choose(e.target.value as VoiceEngine)}>
          {VOICE_ENGINES.filter((e) => (e !== 'openai' || status.openai) && (e !== 'local' || status.voice_target)).map((e) => (
            <option key={e} value={e}>{VOICE_ENGINE_LABEL[e]}</option>
          ))}
        </select>
        <IcChevronDown size={16} />
      </span>
    </SettingRow>
  );
}

/** «Вход Codex» (T-169): the ChatGPT login of Codex the recordings go by, and a check of the whole way. */
function CodexRow() {
  const status = useStore((s) => s.voice);
  const helper = useStore((s) => s.helpers?.find((h) => h.id === 'codex'));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<ReactNode>(null);
  // a login made meanwhile in «Второе мнение» (its row changes): auth.json is read again
  useEffect(() => {
    void loadVoice();
  }, [helper?.state, helper?.account]);
  const c = status?.codex;
  if (!c) return null;
  const check = async () => {
    setBusy(true);
    setNote(null);
    const r = await checkVoice({ engine: 'codex' });
    setBusy(false);
    setNote(
      r.ok ? (
        <span className="voice-ok">
          <span className="dot8 ok" aria-hidden />
          Распознавание отвечает, задержка {r.latency_ms} мс
        </span>
      ) : (
        <Err text={r.error ?? 'ChatGPT не ответил'} />
      ),
    );
  };
  const who = [c.plan ? `ChatGPT ${planLabel(c.plan)}` : 'ChatGPT', c.email].filter(Boolean).join(' · ');
  const hint = note ?? (c.login === 'ready' ? who : <Err text={notReadyWords(status)} />);
  return (
    <SettingRow label="Вход Codex" rowKey="voiceLogin" hint={hint}>
      <button className="btn" disabled={busy || c.login !== 'ready'} onClick={() => void check()}>
        {busy ? 'Проверяю…' : 'Проверить'}
      </button>
    </SettingRow>
  );
}

/** Keep the three fields in one patch so an old key cannot follow a new destination. */
function SpeechRows() {
  const status = useStore((s) => s.voice);
  const saved = status?.openai;
  const [url, setUrl] = useState(saved?.url ?? '');
  const [model, setModel] = useState(saved?.model || 'whisper-1');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<ReactNode>(null);
  if (!status || !saved) return null;
  const changed = url.trim() !== saved.url || model.trim() !== saved.model || !!key;
  const submit = async (forget = false) => {
    if (busy) return;
    setBusy(true);
    const why = await saveVoice({ openai: { url: url.trim(), model: model.trim(), ...(forget ? { key: null } : key.trim() ? { key: key.trim() } : {}) } });
    setBusy(false);
    if (why) return setNote(<Err text={why} />);
    setUrl(new URL(url.trim()).href);
    setKey('');
    setNote(<span className="voice-ok">{forget ? 'Ключ убран' : 'Настройки сохранены'}</span>);
  };
  const check = async () => {
    setBusy(true);
    const c = await checkVoice({ engine: 'openai' });
    setBusy(false);
    setNote(c.ok ? <span className="voice-ok">Сервис отвечает, задержка {c.latency_ms} мс</span> : <Err text={c.error ?? 'Сервис не ответил'} />);
  };
  const address = (value: string, name?: string) => {
    setNote(null);
    setKey('');
    setUrl(value);
    if (name) setModel(name);
  };
  const hint = saved.has_key && url.trim() !== saved.url ? 'При смене адреса старый ключ удалится' :
    saved.has_key ? 'Ключ сохранён на ПК. Оставь поле пустым, чтобы сохранить его' : 'Можно оставить пустым, если сервер не требует ключа';
  return (
    <>
      <SettingRow label="Адрес распознавания" rowKey="voiceOpenAiUrl" hint="Выбери пример или впиши полный адрес. Для сервиса на этом ПК можно использовать HTTP" wide>
        <div className="remote-key">
          <input className="input" type="url" aria-label="Адрес распознавания" autoComplete="off" spellCheck={false} disabled={busy}
            placeholder="https://api.openai.com/v1/audio/transcriptions" value={url} onChange={(e) => address(e.target.value)} />
        </div>
      </SettingRow>
      <SettingRow label="Сервис" rowKey="voicePreset">
        <button className="btn" disabled={busy} onClick={() => address('https://api.openai.com/v1/audio/transcriptions', 'whisper-1')}>OpenAI</button>
        <button className="btn" disabled={busy} onClick={() => address('https://api.groq.com/openai/v1/audio/transcriptions', 'whisper-large-v3-turbo')}>Groq</button>
        <button className="btn" disabled={busy} onClick={() => address('http://127.0.0.1:8000/v1/audio/transcriptions', 'whisper-1')}>На этом ПК</button>
      </SettingRow>
      <SettingRow label="Модель" rowKey="voiceOpenAiModel" wide>
        <div className="remote-key">
          <input className="input" aria-label="Модель распознавания речи" spellCheck={false} disabled={busy}
            value={model} placeholder="whisper-1" onChange={(e) => { setModel(e.target.value); setNote(null); }} />
        </div>
      </SettingRow>
      <SettingRow label="Ключ сервиса" rowKey="voiceServiceKey" hint={hint} wide>
        <div className="remote-key">
          <input className="input" type="password" autoComplete="off" aria-label="Ключ сервиса" disabled={busy}
            placeholder={saved.has_key && saved.url === url ? 'Вставь новый ключ для замены' : 'Ключ'} value={key} onChange={(e) => { setKey(e.target.value); setNote(null); }} />
          {saved.has_key && !changed && <button className="btn danger framed" disabled={busy} onClick={() => void submit(true)}>Убрать</button>}
        </div>
      </SettingRow>
      <SettingRow label="Распознавание" rowKey="voiceSpeechCheck" hint={note ?? 'Для проверки отправится короткая запись тишины'}>
        <button className="btn" disabled={busy || changed || !voiceReady(status)} onClick={() => void check()}>Проверить</button>
        <button className="btn" disabled={busy || !changed || !url.trim() || !model.trim()} onClick={() => void submit()}>Сохранить</button>
      </SettingRow>
    </>
  );
}

/** Chat voice recording shortcut (T-346): left-hand presets, off, or custom key capture independent of layout. */
export function HotkeyRow() {
  const status = useStore((s) => s.voice);
  const [capturing, setCapturing] = useState(false);
  const [pressedMods, setPressedMods] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ctlRef = useRef<HTMLDivElement>(null);
  const captureRef = useRef<HTMLDivElement>(null);
  const customBtnRef = useRef<HTMLButtonElement>(null);

  const old = !!status && status.hotkey === undefined;
  const saved = status && !old ? (status.hotkey ?? null) : null;
  const savedRef = useRef<string | null>(saved);
  savedRef.current = saved;

  const commit = async (next: string | null) => {
    setBusy(true);
    setError(null);
    const why = await saveVoice({ hotkey: next });
    setBusy(false);
    if (why) setError(why);
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  useEffect(() => {
    if (!capturing) {
      setVoiceHotkeyCapturing(false);
      return;
    }
    setVoiceHotkeyCapturing(true);
    captureRef.current?.focus();
    const stopCapture = (restoreFocus: boolean) => {
      setCapturing(false);
      setPressedMods('');
      if (restoreFocus) requestAnimationFrame(() => customBtnRef.current?.focus());
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        e.stopPropagation();
        setError(null);
        stopCapture(true);
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const res = captureVoiceHotkey(
        {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
          isComposing: e.isComposing,
          keyCode: e.keyCode,
        },
        MAC,
      );
      if (res.kind === 'modifier') {
        setPressedMods(formatVoiceHotkeyModifiers(e, MAC));
        return;
      }
      if (res.kind === 'invalid') {
        setPressedMods('');
        setError(res.reason);
        return;
      }
      setPressedMods('');
      setError(null);
      setCapturing(false);
      if (res.parsed.canonical !== savedRef.current) void commitRef.current(res.parsed.canonical);
      requestAnimationFrame(() => customBtnRef.current?.focus());
    };
    const onKeyUp = (e: KeyboardEvent) => {
      setPressedMods(formatVoiceHotkeyModifiers(e, MAC));
    };
    const onBlur = () => {
      stopCapture(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (ctlRef.current && !ctlRef.current.contains(e.target as Node)) {
        setError(null);
        stopCapture(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      setVoiceHotkeyCapturing(false);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [capturing]);

  if (!status) return null;
  const custom = !!saved && !isVoiceHotkeyPreset(saved);
  const selectValue = old || !saved ? VOICE_HOTKEY_OFF : saved;
  const hint = old ? (
    <Err text={OLD_SERVER} />
  ) : error ? (
    <Err text={error} />
  ) : capturing ? (
    'Нажми сочетание клавиш (Esc — отмена)'
  ) : saved ? (
    'Старт и остановка в открытом чате, в любой раскладке'
  ) : undefined;

  return (
    <SettingRow label="Клавиши записи" rowKey="voiceHotkey" hint={hint}>
      <div ref={ctlRef} className="voice-hotkey-ctl">
        {capturing ? (
          <>
            <div ref={captureRef} className="voice-hotkey-capture" tabIndex={0} role="status" aria-label="Нажми сочетание клавиш для записи голоса">
              {pressedMods || 'Нажми сочетание…'}
            </div>
            <button
              className="btn ghost"
              type="button"
              onClick={() => {
                setCapturing(false);
                setPressedMods('');
                setError(null);
              }}
            >
              Отмена
            </button>
          </>
        ) : (
          <>
            <span className={`select${busy || old ? ' disabled' : ''}`}>
              <select
                aria-label="Клавиши записи голоса"
                value={selectValue}
                disabled={busy || old}
                onChange={(e) => {
                  const v = e.target.value;
                  void commit(v === VOICE_HOTKEY_OFF ? null : v);
                }}
              >
                <option value={VOICE_HOTKEY_OFF}>Выключено</option>
                {VOICE_HOTKEY_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {formatVoiceHotkey(preset, MAC)}
                  </option>
                ))}
                {custom && <option value={saved}>{`Своё · ${formatVoiceHotkey(saved, MAC)}`}</option>}
              </select>
              <IcChevronDown size={16} />
            </span>
            <button
              ref={customBtnRef}
              className="btn"
              type="button"
              disabled={busy || old}
              onClick={() => {
                setError(null);
                setPressedMods('');
                setCapturing(true);
              }}
            >
              Задать своё
            </button>
          </>
        )}
      </div>
    </SettingRow>
  );
}

/** Optional chunked dictation settings for chat across all voice engines (T-359, T-413, D-2026-12-23-T356). */
export function ChunkingRows() {
  const status = useStore((s) => s.voice);
  const old = !!status && status.chunking === undefined;
  const chunking = status?.chunking ?? { enabled: false, seconds: DEFAULT_VOICE_CHUNK_SECONDS, pause_split: true };
  const [secondsText, setSecondsText] = useState(String(chunking.seconds));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secondsError, setSecondsError] = useState<string | null>(null);
  const [pauseError, setPauseError] = useState<string | null>(null);

  useEffect(() => {
    setSecondsText(String(chunking.seconds));
  }, [chunking.seconds]);

  if (!status) return null;

  const commit = async (patch: VoiceChunkingUpdate, setTargetError: (msg: string | null) => void) => {
    setBusy(true);
    setTargetError(null);
    const why = await saveVoice({ chunking: patch });
    setBusy(false);
    if (why) setTargetError(why);
    return !why;
  };

  const submitSeconds = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || old) return;
    const checked = parseVoiceChunkSecondsInput(secondsText);
    if (!checked.ok) {
      setSecondsError(checked.error);
      return;
    }
    if (checked.value === chunking.seconds) {
      setSecondsError(null);
      setSecondsText(String(checked.value));
      return;
    }
    const ok = await commit({ seconds: checked.value }, setSecondsError);
    if (ok) setSecondsText(String(checked.value));
  };

  const dirty = secondsText.trim() !== String(chunking.seconds);
  const isLocal = status.engine === 'local';
  const mainHint = old ? (
    <Err text={OLD_SERVER} />
  ) : error ? (
    <Err text={error} />
  ) : isLocal ? (
    'Только чат и основной способ записи. Части распознаются на ПК с QED во время записи. Отмена остановит текущую обработку'
  ) : (
    'Только чат и основной способ записи. Звук уходит на распознавание во время записи. Отмена не вернёт переданные части'
  );
  const secondsHint = secondsError ? (
    <Err text={secondsError} />
  ) : (
    `Целое число от ${VOICE_CHUNK_MIN_SECONDS} до ${VOICE_CHUNK_MAX_SECONDS} с. По умолчанию — ${DEFAULT_VOICE_CHUNK_SECONDS} с`
  );
  const pauseHint = pauseError ? (
    <Err text={pauseError} />
  ) : chunking.pause_split ? (
    'После интервала ждёт паузу. При слитной речи копит до паузы или остановки'
  ) : (
    'Строго по времени — может разорвать слово на стыке'
  );

  return (
    <>
      <SettingRow
        label="Распознавать по частям"
        rowKey="voiceChunking"
        hint={mainHint}
        className="has-switch"
        onToggle={!busy && !old ? () => void commit({ enabled: !chunking.enabled }, setError) : undefined}
      >
        <Switch
          checked={old ? null : chunking.enabled}
          label="Распознавать по частям"
          disabled={busy || old}
          onChange={(next) => void commit({ enabled: next }, setError)}
        />
      </SettingRow>
      {!old && chunking.enabled && (
        <div className="set-sub">
          <SettingRow label="Длина части, с" rowKey="voiceChunkSec" hint={secondsHint}>
            <form className="voice-chunk-len" onSubmit={(e) => void submitSeconds(e)}>
              <input
                className="input voice-chunk-input"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                aria-label="Длина части, с"
                value={secondsText}
                disabled={busy}
                onChange={(e) => {
                  setSecondsText(e.target.value);
                  if (secondsError) setSecondsError(null);
                }}
              />
              <button className="btn" type="submit" disabled={busy || (!dirty && !secondsError)}>
                Сохранить
              </button>
            </form>
          </SettingRow>
          <SettingRow
            label="Разделять на паузах"
            rowKey="voicePauseSplit"
            hint={pauseHint}
            className="has-switch"
            onToggle={!busy ? () => void commit({ pause_split: !chunking.pause_split }, setPauseError) : undefined}
          >
            <Switch
              checked={chunking.pause_split}
              label="Разделять на паузах"
              disabled={busy}
              onChange={(next) => void commit({ pause_split: next }, setPauseError)}
            />
          </SettingRow>
        </div>
      )}
    </>
  );
}

/** Optional local WAV + JSONL dictation archive for recognition quality metrics and ASR fine-tuning (T-421). */
export function ArchiveRows() {
  const status = useStore((s) => s.voice);
  const old = !!status && status.archive === undefined;
  const archive = status?.archive ?? { enabled: false, max_mb: DEFAULT_VOICE_ARCHIVE_MAX_MB, count: 0, bytes: 0 };
  const [limitText, setLimitText] = useState(String(archive.max_mb));
  const [dir, setDir] = useState<string | null>(null);
  const [busy, setBusy] = useState<'toggle' | 'limit' | 'clear' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);

  useEffect(() => {
    setLimitText(String(archive.max_mb));
  }, [archive.max_mb]);

  useEffect(() => {
    if (!status || old) return;
    let alive = true;
    void loadVoiceArchive().then((info) => {
      if (alive && info?.dir) setDir(info.dir);
    });
    return () => {
      alive = false;
    };
  }, [old, Boolean(status)]);

  if (!status) return null;

  const commit = async (patch: VoiceArchiveUpdate, kind: 'toggle' | 'limit', setTargetError: (msg: string | null) => void) => {
    setBusy(kind);
    setTargetError(null);
    const why = await saveVoice({ archive: patch });
    setBusy(null);
    if (why) setTargetError(why);
    return !why;
  };

  const submitLimit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || old) return;
    const checked = parseVoiceArchiveMaxMbInput(limitText);
    if (!checked.ok) {
      setLimitError(checked.error);
      return;
    }
    if (checked.value === archive.max_mb) {
      setLimitError(null);
      setLimitText(String(checked.value));
      return;
    }
    const ok = await commit({ max_mb: checked.value }, 'limit', setLimitError);
    if (ok) setLimitText(String(checked.value));
  };

  const onClear = async () => {
    if (busy || old || archive.count === 0) return;
    if (!window.confirm('Удалить все сохранённые записи диктовки и файл с текстами?')) return;
    setBusy('clear');
    setClearError(null);
    const res = await clearVoiceArchive();
    setBusy(null);
    if (!res.ok) {
      setClearError(res.error);
      return;
    }
    if (res.info.dir) setDir(res.info.dir);
  };

  const dirty = limitText.trim() !== String(archive.max_mb);
  const showDetails = !old && (archive.enabled || archive.count > 0);
  const mainHint = old ? (
    <Err text={OLD_SERVER} />
  ) : error ? (
    <Err text={error} />
  ) : (
    'Сохраняет звук WAV 16 кГц и распознанный текст в папку на ПК для оценки качества'
  );
  const statsSummary =
    archive.count > 0
      ? `${formatVoiceArchiveCount(archive.count)} · ${formatVoiceArchiveBytes(archive.bytes)}`
      : 'Пока нет записей';
  const statsHint = clearError ? (
    <Err text={clearError} />
  ) : dir ? (
    <>
      {statsSummary}
      <span className="voice-archive-dir">{dir}</span>
    </>
  ) : (
    statsSummary
  );
  const limitHint = limitError ? (
    <Err text={limitError} />
  ) : (
    `Целое число от ${VOICE_ARCHIVE_MIN_MB} до ${VOICE_ARCHIVE_MAX_MB} МБ. Старые записи удаляются автоматически. По умолчанию — ${DEFAULT_VOICE_ARCHIVE_MAX_MB} МБ`
  );

  return (
    <>
      <SettingRow
        label="Сохранять записи диктовки"
        rowKey="voiceArchive"
        hint={mainHint}
        className="has-switch"
        onToggle={!busy && !old ? () => void commit({ enabled: !archive.enabled }, 'toggle', setError) : undefined}
      >
        <Switch
          checked={old ? null : archive.enabled}
          label="Сохранять записи диктовки"
          disabled={!!busy || old}
          onChange={(next) => void commit({ enabled: next }, 'toggle', setError)}
        />
      </SettingRow>
      {showDetails && (
        <div className="set-sub">
          <SettingRow label="Архив записей" rowKey="voiceArchiveStats" hint={statsHint}>
            <button
              className="btn danger framed"
              type="button"
              disabled={!!busy || archive.count === 0}
              onClick={() => void onClear()}
            >
              {busy === 'clear' ? 'Очищаю…' : 'Очистить'}
            </button>
          </SettingRow>
          {archive.enabled && (
            <SettingRow label="Ограничение объёма, МБ" rowKey="voiceArchiveLimit" hint={limitHint}>
              <form className="voice-chunk-len" onSubmit={(e) => void submitLimit(e)}>
                <input
                  className="input voice-archive-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Ограничение объёма, МБ"
                  value={limitText}
                  disabled={!!busy}
                  onChange={(e) => {
                    setLimitText(e.target.value);
                    if (limitError) setLimitError(null);
                  }}
                />
                <button className="btn" type="submit" disabled={!!busy || (!dirty && !limitError)}>
                  Сохранить
                </button>
              </form>
            </SettingRow>
          )}
        </div>
      )}
    </>
  );
}

/** Speech recognition provider & engine-specific rows (first card of «Голосовой ввод»). */
export function VoiceRecognitionRows() {
  const engine = useStore((s) => s.voice?.engine);
  if (engine === 'local') return <LocalVoice engine={<EngineRow />} />;
  return (
    <section className="set-list">
      <EngineRow />
      {engine === 'codex' ? (
        <CodexRow />
      ) : engine === 'openai' ? (
        <SpeechRows />
      ) : (
        <>
          <KeyRow />
          <ModelRow />
        </>
      )}
    </section>
  );
}

export function VoiceSettings() {
  return (
    <>
      <VoiceRecognitionRows />
      <section className="set-list">
        <ChunkingRows />
      </section>
      <section className="set-list">
        <ArchiveRows />
      </section>
      <HotkeyRow />
    </>
  );
}
