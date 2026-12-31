import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LOCAL_IDLE_MINUTES, type LocalSelection, type LocalVoiceAction, type LocalVoiceStatus } from '@shared/api';
import { rest } from '../api';
import { IcCheck, IcChevronDown, IcChevronRight, IcClose, IcDownload, IcLink, IcMic, IcModels, IcPlay, IcPlus, IcRetry, IcWarning } from '../icons2';
import { usePcBoard } from '../remote/RemoteSection';
import { fetchFreshVoiceStatus } from '../voice/settings';
import { SettingRow } from './settings/primitives';

const relations = {
  shared: ['Одна копия модели для QED и Вербы', 'Пока Верба использует модель, таймер QED не выгрузит её из памяти.'],
  alone: ['QED работает без Вербы', 'Если запустить Вербу с той же моделью на той же видеокарте, она подключится к общей копии.'],
  different: ['У QED и Вербы разные модели', 'Движок загружает модели по очереди. При смене модели диктовка может занять чуть больше времени.'],
  hardware: ['Выбраны разные видеокарты', 'При смене видеокарты модель загружается заново. Для общей загрузки выбери ту же видеокарту, что в Вербе.'],
  legacy: ['Верба работает отдельно', 'Верба запущена без общего подключения. Обнови или закрой её, чтобы избежать второй загрузки.'],
  empty: ['Как QED работает с Вербой', 'Установи модель на ПК с QED. Если в Вербе выбраны та же модель и видеокарта, копия в памяти будет общей.'],
  connected: ['Верба подключена', 'При одинаковом выборе приложения используют одну копию модели по мере необходимости.'],
};

function relation(s?: LocalVoiceStatus) {
  if (s?.legacy) return 'legacy';
  if (!s?.selection.model) return 'empty';
  if (!s.verbaConnected) return 'alone';
  if (s.shared && s.loaded) return 'shared';
  if (s.verbaModel && s.verbaModel !== s.selection.model) return 'different';
  if (s.verbaDevice && s.device && s.verbaDevice !== s.device) return 'hardware';
  return 'connected';
}

function Wave() {
  const ref = useRef<SVGSVGElement>(null);
  const [count, setCount] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setCount(Math.floor(entry.contentRect.width / 4)));
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return <svg ref={ref} className="vl-wave" aria-hidden="true">
    {Array.from({ length: count }, (_, i) => {
      const t = i / count;
      const peak = (x: number, k: number) => Math.exp(-(((t-x)/k)**2));
      const envelope = .56*peak(.17,.065)+peak(.33,.083)+.41*peak(.48,.043)+.82*peak(.66,.068)+.58*peak(.79,.058);
      const h = Math.round(1 + 13*envelope*(.36 + .64*Math.abs(Math.sin(2.4*i + .2))));
      return <path key={i} d={`M${i*4+2} ${16-h}v${2*h}`} />;
    })}
  </svg>;
}

type Sheet = 'models' | 'share' | 'import';
function Dialog({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="voice-local vl-dialog" aria-label={title} onCancel={(e) => { e.preventDefault(); close(); }}>
    <header className="vl-head"><h2>{title}</h2>
      <button className="btn ghost icon" aria-label="Закрыть" onClick={close}><IcClose /></button>
    </header>
    <div className="vl-body">{children}</div>
  </dialog>;
}

export function LocalVoice({ engine }: { engine: ReactNode }) {
  const pc = usePcBoard();
  const [state, setState] = useState<LocalVoiceStatus>();
  const [sheet, setSheet] = useState<Sheet>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [retry, setRetry] = useState<LocalVoiceAction>();
  const picker = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);
  const active = useRef(false);
  const generation = useRef(0);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const g = generation.current;
      if (!active.current && !document.hidden) {
        try {
          const s = await rest.localVoice();
          if (!closed && g === generation.current) {
            setState(s);
            if (!g) setError('');
          }
        } catch (e) {
          if (!closed && g === generation.current) {
            setError((e as Error).message);
            void fetchFreshVoiceStatus();
          }
        }
      }
      if (!closed) timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { closed = true; clearTimeout(timer); };
  }, []);

  const run = async (action?: LocalVoiceAction, file?: File) => {
    if (active.current) return;
    generation.current++;
    active.current = true;
    setBusy(action?.op === 'install' ? 'Установка' : 'Проверка');
    setError('');
    setNote('');
    setRetry(undefined);
    try {
      const s = file ? await rest.importVoice(file, (upload.current = new AbortController()).signal) : await rest.localVoice(action);
      setState(s);
      if (s.checkMs != null) setNote(`Распознавание проверено за ${s.checkMs} мс без микрофона.`);
      setSheet(undefined);
    } catch (e) {
      if (!upload.current?.signal.aborted) {
        setError((e as Error).message);
        setRetry(action);
        if (!file) setSheet(undefined);
      }
    } finally {
      upload.current = null;
      active.current = false;
      setBusy('');
      void fetchFreshVoiceStatus();
    }
  };

  const choice = state?.selection;
  const models = state?.models ?? [];
  const devices = state?.devices ?? [];
  const model = models.find(m => m.id === choice?.model);
  const name = (id?: string) => devices.find(d => d.id === id)?.name;
  const card = name(state?.device ?? choice?.device ?? undefined);
  const shortCard = card?.replace(/^(?:NVIDIA (?:GeForce )?|AMD )/i, '');
  const paused = state?.paused;
  const empty = !model;
  const recommended = models.find(m => m.id === state?.recommended);
  const missingDevice = !!state?.installed && (!devices.length || (!!choice?.device && !name(choice.device)));
  const how = relation(state);
  const [summary, description] = relations[how];
  const status = busy || (error ? 'Ошибка' : !state ? 'Поиск…' : paused ? 'Пауза' : missingDevice ? 'Нет карты' : empty ? 'Нет модели' : 'Готово');
  const action = paused ? 'continue' : empty ? 'install' : 'check';
  const hint = error || (paused ? 'Обнови Вербу для совместной работы. Если продолжить сейчас, QED может загрузить вторую копию модели.' :
    missingDevice ? 'Выбери доступную видеокарту или проверь драйвер Vulkan.' :
    empty && recommended ? 'GigaAM уже установлена. Её можно подключить без скачивания.' :
    note || (empty ? state?.installed && models.length ? 'Выбери установленную модель или установи GigaAM.' :
      'Установка скачает недостающие файлы с GitHub и Hugging Face. Нужна видеокарта с Vulkan.' :
      state?.loaded ? 'Модель в памяти видеокарты.' : 'Модель загрузится при диктовке.'));
  const button = busy ? busy + '…' : error ? 'Повторить' : paused ? 'Продолжить' : empty ? (recommended ? 'Подключить' : 'Установить') : 'Проверить';
  const select = (patch: Partial<LocalSelection>) => {
    if (choice) void run({ op: 'select', selection: { ...choice, ...patch } });
  };
  const pair = (key: string, label: string, value: string, change: (v: string) => void, children: ReactNode) =>
    <SettingRow label={label} rowKey={key} className="vl-pair">
      <span className="select">
        <select aria-label={label} value={value} disabled={!!busy || !choice || paused} onChange={(e) => change(e.target.value)}>{children}</select>
        <IcChevronDown size={16} />
      </span>
    </SettingRow>;
  const add = () => setSheet('import');
  const close = () => { upload.current?.abort(); setSheet(undefined); };
  const app = (title: string, value: string, icon: ReactNode) => <div className="vl-app">{icon}
    <span className="set-text"><span className="set-label">{title}</span><span className="set-hint">{value}</span></span>
  </div>;
  return <>
    <section className="set-list voice-local" aria-label="Распознавание речи">
      {engine}
      <div className="set-row vl-check" data-state={busy ? 'busy' : error ? 'error' : note ? 'ok' : 'ready'}>
        <span className="voice-ok" role="status"><span className={'dot8 ' + (error ? 'err' : busy || paused || empty || missingDevice ? 'warn' : 'ok')} />{status}</span>
        <Wave />
        <button className={'btn' + (empty && !paused ? ' primary' : '')} disabled={!!busy || (!state && !error)}
          onClick={() => void run(error ? retry : { op: action })}>
          {error ? <IcRetry size={16} /> : action === 'install' && !recommended ? <IcDownload size={16} /> : <IcPlay size={16} />}{button}
        </button>
        {hint && <span className={'set-hint' + (error ? ' set-err' : '')} role="status">{hint}</span>}
      </div>
      <button className="set-row vl-share" aria-haspopup="dialog" data-shared={how === 'shared'} onClick={() => setSheet('share')}>
        {how === 'legacy' ? <IcWarning size={16} /> : <IcLink size={16} />}<span>{summary}</span><IcChevronRight size={16} />
      </button>
    </section>
    <section className="set-list voice-local" aria-label="Локальная модель на ПК с QED">
      <div className="set-row vl-model" data-row="voiceLocalModel">
        <div className="set-text">
          <span className="set-label">Модель</span>
          <button className="vl-add" disabled={!!busy || paused} onClick={add} aria-haspopup="dialog"><IcPlus size={16} />Добавить с ПК</button>
        </div>
        <div className="set-control">
          <button className="btn vl-picker" disabled={!state || !!busy || paused} aria-haspopup="dialog" onClick={() => setSheet('models')}>
            <IcModels size={16} /><span>{model?.name ?? 'Выбрать модель'}</span><IcChevronDown size={16} />
          </button>
        </div>
      </div>
      {!!model?.languages.length && pair('voiceLanguage', 'Язык', choice?.language ?? '', language => select({ language: language || null }), <>
        <option value="">По умолчанию</option>
        {model.languages.map(l => <option key={l}>{l}</option>)}
      </>)}
      {pair('voiceDevice', 'Видеокарта', choice?.device ?? '', device => select({ device: device || null }), <>
        <option value="">Авто{!choice?.device && shortCard ? ' · ' + shortCard : ''}</option>
        {choice?.device && !name(choice.device) && <option value={choice.device}>Недоступна</option>}
        {devices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
      </>)}
      {pair('voiceIdle', 'Выгрузка', String(choice?.idle ?? 15), v => select({ idle: Number(v) as LocalSelection['idle'] }),
        LOCAL_IDLE_MINUTES.map(m => <option key={m} value={m}>{m === 0 ? 'После записи' : m < 0 ? 'Не выгружать' : m + ' мин простоя'}</option>))}
    </section>
    {sheet && <Dialog title={sheet === 'share' ? 'QED и Верба' : sheet === 'models' ? 'Модель на ПК с QED' : 'Добавить модель с ПК'} close={close}>
      {sheet === 'share' ? <>
        {app('QED', [model?.name ?? 'Нет модели', card].filter(Boolean).join(' · '), <IcMic size={16} />)}
        {app('Верба', state?.legacy ? 'Обнови для совместной работы' : state?.verbaConnected ?
          [models.find(m => m.id === state.verbaModel)?.name ?? 'Подключена', name(state.verbaDevice)].filter(Boolean).join(' · ') :
          'Не подключена', <IcLink size={16} />)}
        <hr className="vl-divider" /><p className="vl-copy">{state?.loaded ? 'Модель в памяти видеокарты.' : 'Модель не загружена в память.'}</p><p className="vl-copy">{description}</p><p className="vl-copy">Оба приложения можно запускать по отдельности.</p>
      </> : sheet === 'models' ? <>
        {models.map(m => <button key={m.id} className="vl-choice" disabled={!!busy} aria-pressed={model?.id === m.id}
          onClick={() => select({ model: m.id, language: null })}>
          <IcModels size={16} /><span className="set-text"><span className="set-label">{m.name}</span>
            <span className="set-hint">Установлена · {m.id.slice(0, 8)}</span></span>
          {model?.id === m.id && <IcCheck size={16} className="vl-tick" />}
        </button>)}
        {!recommended && <button className="vl-choice" disabled={!!busy} onClick={() => void run({ op: 'install' })}>
          <IcDownload size={16} />Установить GigaAM{state?.installed ? ' с Hugging Face' : ' и движок с GitHub и Hugging Face'}
        </button>}
        <hr className="vl-divider" /><button className="vl-choice vl-link" disabled={!!busy} onClick={add}><IcPlus size={16} />Добавить .gguf с ПК</button>
      </> : <>
        <p className="vl-copy">{pc ? 'Выбери голосовую модель GGUF из доверенного источника. QED проверит её до смены модели.' :
          'Открой голосовой ввод на ПК с QED и выбери там файл GGUF. Здесь можно выбрать установленную модель.'}</p>
        {pc && <>
          {!state?.installed && <p className="vl-copy">При выборе файла QED скачает движок с GitHub.</p>}
          <button className="btn vl-choice" disabled={!!busy} onClick={() => picker.current?.click()}><IcPlus size={16} />{busy || 'Выбрать файл GGUF'}</button>
          <input ref={picker} hidden disabled={!!busy} type="file" accept=".gguf" onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void run(undefined, file);
            }} />
          {error && <div className="vl-feedback"><span className="set-err">{error}</span></div>}
          {busy && <button className="btn" onClick={close}>Отменить</button>}
        </>}
      </>}
    </Dialog>}
  </>;
}
