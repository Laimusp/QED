/**
 * «Настройки» → «Провайдеры моделей» (T-134, ui/design/providers.md): other services' models for the board's sessions —
 * through a profile («Модели со своими инструкциями»). The person gives the address and the key; the server finds the
 * rest in three levels (a known service, the requests of the check, the documentation parsed by Claude). A row per
 * provider — its name, address, format, key and models; «Открыть» lays out under it: the connection, what could not be
 * found and «Разобрать документацию», its models (each: window, prices, levels, the last check; a field by hand —
 * «вернуть найденное»), «Добавить модель» from the service's list, and the request settings — one provider, one
 * supplier, the strict mode, the proxy, «Свои параметры запроса», the currency, the name, the key. Every change is a
 * PATCH answered with the provider; the row shows the server's words when it refuses.
 * «Пояснить нейронке» (T-143): the person's words — typed or dictated as in the chat — go to the network at once, by the
 * «Новый провайдер» row or inside a provider; the run goes on the server (its row: how it goes, «Остановить»), its end
 * comes as a notification, and the provider it set shows «Настроила нейросеть» with «Сохранить» / «Вернуть как было».
 */
import { useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SettingsNavContext, useExpandOnJump } from './settingsNav';
import {
  AI_SETUP_TEXT_MAX,
  PRICE_CURRENCIES,
  PROVIDER_MODELS_MAX,
  PROVIDER_ROUTE_MAX,
  hasEndpoints,
  hasRequiredSticky,
  PROVIDER_NAME_MAX,
  PROVIDERS_MAX,
  foundLevels,
  type AiSetup,
  type CatalogModel,
  type DocsJob,
  type ModelField,
  type PriceCurrency,
  type Provider,
  type ProviderCatalogResponse,
  type ProviderEndpointsResponse,
  type ProviderModel,
  type ProviderPatch,
  type ProviderReport,
  type ThinkLevel,
} from '@shared/api';
import { CURRENCY_SIGN, FIELD_SOURCE_LABEL, MODEL_FIELD_LABEL, PROVIDER_BRIDGE_UNFIT, THINK_LEVEL_LABEL, plural } from '@shared/labels';
import { IcCheck, IcChevronDown } from '../icons2';
import { agentWho, mainAgentOf } from '../lib/agent';
import { TOUCH_QUERY, matches } from '../lib/mobile';
import {
  aiTitle,
  catalogFacts,
  checkWords,
  draftChanges,
  endpointFacts,
  endpointVariant,
  endpointWarning,
  extraLine,
  extraText,
  fieldMark,
  filterCatalog,
  formLevels,
  levelWords,
  manualModelId,
  modelDraft,
  modelsCount,
  parseExtra,
  priceWords,
  providerFacts,
  routeOrder,
  routeWords,
  sentence,
  sessionReady,
  sortLevels,
  windowWords,
  type ModelDraft,
} from '../lib/providers';
import { clock } from '../lib/time';
import {
  checkProvider,
  connectProvider,
  deleteProvider,
  dropAiSetup,
  editModel,
  loadAiSetups,
  loadCatalog,
  loadEndpoints,
  patchProvider,
  readDocs,
  removeModel,
  settlePending,
  startAiSetup,
  startDocs,
  stopDocs,
} from '../providers';
import { useStore } from '../store';
import { joinWords } from '../voice/audio';
import { loadVoice } from '../voice/settings';
import { MicButton, VoiceBar, VoiceWhy, useVoice } from './chat/Voice';
import { SettingRow } from './Settings';
import { Switch, canTriggerRowToggle } from './Switch';

const Err = ({ text }: { text: string }) => <span className="set-err">{sentence(text)}</span>;
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

const CURRENCY_WORD: Record<PriceCurrency, string> = { USD: 'доллары', RUB: 'рубли', CNY: 'юани' };

/** Quiet switch for a provider row or form: value stays controlled by the parent or draft. */
function OnOff({ label, on, disabled, onChange }: { label: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <Switch checked={on} label={label} disabled={disabled} onChange={onChange} />;
}

/** A PATCH of one row: its own wait and its own refusal (shown in that row until the next change). */
function usePatch(id: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (patch: ProviderPatch): Promise<boolean> => {
    setBusy(true);
    setError(null);
    const r = await patchProvider(id, patch);
    setBusy(false);
    if (!r.ok) setError(r.error);
    return r.ok;
  };
  return { busy, error, run };
}

// ---------- a provider's rows ---------------------------------------------------------------------------------------

/** The caption of a group of an open provider's rows: «Модели · 4», «Запросы сессии». */
const Caption = ({ children }: { children: ReactNode }) => <div className="prov-cap">{children}</div>;

/** The last connect or check of a provider: its lines, shown in «Подключение» until the next one. */
type Reports = Record<string, string[]>;

/** The notes of a service shown before «ещё N» (T-182): the first are the ones that matter most. */
const NOTES_SHOWN = 3;

/** A line of a report as a list item: a capital, no full stop — the stops of a column of short facts are noise. */
const item = (l: string) => {
  const s = sentence(l);
  return s.endsWith('.') && !s.endsWith('..') ? s.slice(0, -1) : s;
};

/**
 * Several facts under a row (T-182): 14 like the base text, a line per fact with a marker, an optional caption above —
 * read at a glance, unlike a column of 13 px hints. `tone` «todo» — what the person must do, in the main text colour.
 */
function Report({ caption, lines, tone = 'fact', err = false }: { caption?: string; lines: readonly string[]; tone?: 'todo' | 'fact'; err?: boolean }) {
  if (!lines.length) return null;
  return (
    <>
      {caption && <span className="prov-report-cap">{caption}</span>}
      <ul className={`prov-report ${tone}${err ? ' set-err' : ''}`}>
        {lines.map((l, i) => (
          <li key={i}>{item(l)}</li>
        ))}
      </ul>
    </>
  );
}

function HeadRow({ p, open, onToggle }: { p: Provider; open: boolean; onToggle: () => void }) {
  const id = useId();
  const facts = providerFacts(p);
  const going = useStore((s) => s.aiSetups.some((j) => j.state === 'running' && j.provider === p.id));
  return (
    <div className={`set-row prov-head${open ? ' open' : ''}`} data-row={`provider:${p.id}`} role="group" aria-labelledby={id}>
      <div className="set-text">
        <span className="set-label" id={id}>
          {p.name}
        </span>
        <span className="set-hint prov-address">{facts}</span>
        {p.format && !sessionReady(p) && <span className="set-hint">Сессии на нём не запустятся: {PROVIDER_BRIDGE_UNFIT}.</span>}
        {!p.format && <span className="set-hint">Формат не определён → открой и проверь подключение.</span>}
        {p.error && <span className="set-hint set-err">{sentence(p.error)}</span>}
        {going && <span className="set-hint">Нейросеть его настраивает…</span>}
        {p.pending && !going && <span className="set-hint prov-pending-line">Настроила нейросеть → открой, проверь и сохрани.</span>}
      </div>
      <div className="set-control">
        <button type="button" className="btn" aria-expanded={open} onClick={onToggle}>
          {open ? 'Свернуть' : 'Открыть'}
        </button>
      </div>
    </div>
  );
}

/** Delete action placed inside the open provider block (T-370) so collapsed list rows stay uncluttered. */
function DeleteProviderRow({ p }: { p: Provider }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drop = async () => {
    if (busy || !window.confirm(`Удалить провайдера «${p.name}»? Его ключ сотрётся с этого ПК, модели уйдут из списка.`)) return;
    setBusy(true);
    setError(null);
    const r = await deleteProvider(p.id);
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  return (
    <ProvRow
      label="Удалить провайдера"
      rowKey={`provider:${p.id}:delete`}
      hint={error ? <span className="set-hint set-err">Не удалён: {error}</span> : <span className="set-hint">Ключ сотрётся с этого ПК, модели уйдут из списка</span>}
    >
      <button type="button" className="btn danger framed" disabled={busy} onClick={() => void drop()}>
        {busy ? 'Удаляю…' : 'Удалить'}
      </button>
    </ProvRow>
  );
}

function ConnectionRow({ p, report, onReport }: { p: Provider; report: string[] | undefined; onReport: (lines: string[]) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async () => {
    setBusy(true);
    setError(null);
    const r = await checkProvider(p.id);
    setBusy(false);
    if (r.ok) onReport(r.value.lines);
    else setError(r.error);
  };
  const [allNotes, setAllNotes] = useState(false);
  const when = p.checked_at ? clock(p.checked_at) : '';
  const notes = allNotes ? p.notes : p.notes.slice(0, NOTES_SHOWN);
  const hidden = p.notes.length - NOTES_SHOWN;
  const hint = (
    <>
      {busy ? (
        <span className="set-hint">Проверяю адрес и ключ…</span>
      ) : error ? (
        <span className="set-hint set-err">Не проверено: {error}</span>
      ) : report?.length ? (
        <Report lines={report} />
      ) : (
        <span className="set-hint">{when ? `Проверено ${when}` : 'Не проверялось'}</span>
      )}
      <span className="prov-actions">
        <button className="btn" disabled={busy} onClick={() => void check()}>
          {busy ? 'Проверяю…' : 'Проверить подключение'}
        </button>
      </span>
      <Report caption="Важно знать" lines={notes} />
      {hidden > 0 && (
        <button type="button" className="linklike prov-more" aria-expanded={allNotes} onClick={() => setAllNotes((v) => !v)}>
          {allNotes ? 'Свернуть' : `Ещё ${hidden}`}
        </button>
      )}
    </>
  );
  // the buttons under the text (T-182): the report keeps the row's whole width, not a column beside them
  return <ProvRow label="Подключение" hint={hint} />;
}

/** A row of an open provider: as SettingRow, the hint may be several lines (each its own `.set-hint`). */
function ProvRow({ label, hint, wide = false, className = '', rowKey, onToggle, children }: { label: ReactNode; hint?: ReactNode; wide?: boolean; className?: string; rowKey?: string; onToggle?: () => void; children?: ReactNode }) {
  const id = useId();
  return (
    <div
      className={`set-row prov-sub${wide ? ' wide' : ''}${onToggle ? ' clickable' : ''}${className ? ` ${className}` : ''}`}
      data-row={rowKey}
      role="group"
      aria-labelledby={id}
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
        {hint}
      </div>
      {children && <div className="set-control">{children}</div>}
    </div>
  );
}

const DOCS_STATE_WORDS = (who: string): Record<DocsJob['state'], string> => ({
  running: `${who} читает документацию сервиса…`,
  done: 'Разбор закончен.',
  failed: 'Разбор не удался.',
  stopped: 'Разбор остановлен.',
});

/** «Не получилось достать: …» and «Разобрать документацию» (level 3); the job's lines while it runs and after. */
function DocsRow({ p }: { p: Provider }) {
  const job = useStore((s) => s.docsJobs[p.id]);
  const who = useStore((s) => agentWho(mainAgentOf(s.settings)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!p.missing.length && !job) return null;
  const running = job?.state === 'running';
  const start = async () => {
    setBusy(true);
    setError(null);
    const r = await startDocs(p.id);
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  const stop = async () => {
    setBusy(true);
    const r = await stopDocs(p.id);
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  const label = p.missing.length ? `Не получилось достать: ${p.missing.join(', ')}` : 'Разбор документации';
  const hint = (
    <>
      {error && <span className="set-hint set-err">{sentence(error)}</span>}
      {job ? (
        <>
          <span className={`set-hint${job.state === 'failed' ? ' set-err' : ''}`}>{DOCS_STATE_WORDS(who)[job.state]}</span>
          <Report lines={job.state === 'failed' ? job.lines.slice(0, -1) : job.lines} />
          {job.state === 'failed' && job.lines.length > 0 && <Report lines={job.lines.slice(-1)} err />}
          {job.state === 'done' && <span className="set-hint">Поля «{FIELD_SOURCE_LABEL.docs}» → проверь кнопкой «Проверить» у модели.</span>}
        </>
      ) : null}
    </>
  );
  return (
    <ProvRow label={label} hint={hint} className="prov-docs">
      {running ? (
        <button className="btn" disabled={busy} onClick={() => void stop()}>
          {busy ? 'Останавливаю…' : 'Остановить'}
        </button>
      ) : (
        <button className="btn" disabled={busy} onClick={() => void start()}>
          {busy ? 'Запускаю…' : job ? 'Разобрать снова' : 'Разобрать документацию'}
        </button>
      )}
    </ProvRow>
  );
}

// ---------- models ------------------------------------------------------------------------------------------------

/** The marks of a line's fields: by hand — «вписано вручную, вернуть найденное»; from the documentation — «не проверено». */
function Marks({ m, fields, busy, onReset }: { m: ProviderModel; fields: readonly ModelField[]; busy: boolean; onReset: (fields: ModelField[]) => void }) {
  const manual = fields.filter((f) => fieldMark(m, f) === 'manual');
  const docs = fields.some((f) => fieldMark(m, f) === 'docs');
  return (
    <>
      {docs && (
        <span className="prov-mark docs">
          <span className="dot8 warn" aria-hidden />
          {FIELD_SOURCE_LABEL.docs}
        </span>
      )}
      {manual.length > 0 && (
        <span className="prov-mark">
          {FIELD_SOURCE_LABEL.manual} ·{' '}
          <button type="button" className="linklike prov-reset" disabled={busy} title={`Вернуть найденное: ${manual.map((f) => MODEL_FIELD_LABEL[f]).join(', ')}`} onClick={() => onReset(manual)}>
            вернуть найденное
          </button>
        </span>
      )}
    </>
  );
}

function ModelRow({ p, m }: { p: Provider; m: ProviderModel }) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [routing, setRouting] = useState(false);
  const [busy, setBusy] = useState<'check' | 'remove' | 'reset' | null>(null);
  const [note, setNote] = useState<{ lines: string[]; err: boolean } | null>(null);
  if (editing) return <ModelForm p={p} m={m} onDone={() => setEditing(false)} />;
  if (routing) return <RoutePicker p={p} m={m} onDone={() => setRouting(false)} />;
  const suppliers = hasEndpoints(p);
  const check = async () => {
    setBusy('check');
    setNote(null);
    const r = await checkProvider(p.id, m.id);
    setBusy(null);
    setNote(r.ok ? { lines: r.value.lines, err: false } : { lines: [r.error], err: true });
  };
  const remove = async () => {
    if (busy || !window.confirm(`Убрать модель «${m.name}» из провайдера «${p.name}»?`)) return;
    setBusy('remove');
    setNote(null);
    const r = await removeModel(p.id, m.id);
    setBusy(null);
    if (!r.ok) setNote({ lines: [`Не убрана: ${r.error}`], err: true });
  };
  const reset = async (fields: ModelField[]) => {
    setBusy('reset');
    setNote(null);
    const r = await editModel(p.id, 'edit', { model: m.id, reset: fields });
    setBusy(null);
    if (!r.ok) setNote({ lines: [`Не вернул: ${r.error}`], err: true });
  };
  const c = checkWords(m.check);
  const marks = (fields: readonly ModelField[]) => <Marks m={m} fields={fields} busy={!!busy} onReset={(f) => void reset(f)} />;
  return (
    <div className="set-row prov-sub prov-model" data-row={`provider:${p.id}:model:${m.id}`} role="group" aria-labelledby={id}>
      <div className="set-text">
        <span className="prov-model-head">
          <span className="set-label" id={id}>
            {m.name}
          </span>
          {marks(['name'])}
        </span>
        {m.name !== m.id && <span className="set-hint prov-id">{m.id}</span>}
        <span className="set-hint">
          {windowWords(m)}
          {marks(['context', 'output'])}
        </span>
        <span className="set-hint">
          {priceWords(m.price, p.currency)}
          {marks(['price'])}
        </span>
        <span className="set-hint">
          {levelWords(m)}
          {marks(['levels', 'default_level'])}
        </span>
        {suppliers && <span className="set-hint">{routeWords(m.route, p.name)}</span>}
        <span className={`set-hint prov-check ${busy === 'check' ? 'none' : c.tone}`}>
          {busy === 'check' ? (
            'Проверяю…'
          ) : (
            <>
              {c.tone !== 'none' && <span className={`dot8 ${c.tone === 'ok' ? 'ok' : c.tone === 'warn' ? 'warn' : 'err'}`} aria-hidden />}
              {c.tone === 'none' ? 'Не проверялась' : `Проверка: ${c.text}`}
            </>
          )}
        </span>
        {note?.lines.map((l, i) => (
          <span key={i} className={`set-hint prov-line${note.err ? ' set-err' : ''}`}>
            {sentence(l)}
          </span>
        ))}
        <span className="prov-actions">
          <button className="btn" disabled={!!busy} onClick={() => setEditing(true)}>
            Изменить
          </button>
          {suppliers && (
            <button className="btn" disabled={!!busy} onClick={() => setRouting(true)}>
              Поставщики
            </button>
          )}
          <button className="btn" disabled={!!busy} onClick={() => void check()}>
            {busy === 'check' ? 'Проверяю…' : 'Проверить'}
          </button>
          <button className="btn danger framed" disabled={!!busy} onClick={() => void remove()}>
            {busy === 'remove' ? 'Убираю…' : 'Убрать'}
          </button>
        </span>
      </div>
    </div>
  );
}

/**
 * «Поставщики» of a model (T-141, ui/design/providers.md §«Поставщики модели»): the service's endpoints of the model,
 * cheapest first, each a row to tick — its price, window, quantization and uptime; ticked ones go first in the order of
 * the list; «если отмеченные не ответят — любой другой» lets the service go past them. None ticked — the service chooses.
 */
function RoutePicker({ p, m, onDone }: { p: Provider; m: ProviderModel; onDone: () => void }) {
  const [list, setList] = useState<ProviderEndpointsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(m.route?.order ?? []));
  const [fallbacks, setFallbacks] = useState(m.route?.fallbacks ?? false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const read = (fresh: boolean) => {
    setError(null);
    if (fresh) setList(null);
    let live = true;
    void loadEndpoints(p.id, m.id, fresh).then((r) => {
      if (!live) return;
      if (r.ok) setList(r.value);
      else setError(`Поставщики не прочитаны: ${r.error}`);
    });
    return () => {
      live = false;
    };
  };
  useEffect(() => read(false), [p.id, m.id]);
  const toggle = (tag: string) => {
    setFailed(null);
    setChosen((cur) => {
      const next = new Set(cur);
      if (next.has(tag)) next.delete(tag);
      else next.add(tag);
      return next;
    });
  };
  const save = async (route: { order: string[]; fallbacks: boolean } | null) => {
    setBusy(true);
    setFailed(null);
    const r = await editModel(p.id, 'edit', { model: m.id, route });
    setBusy(false);
    if (r.ok) onDone();
    else setFailed(`Не сохранено: ${r.error}`);
  };
  const order = list ? routeOrder(list.endpoints, chosen) : [...chosen];
  const many = order.length > PROVIDER_ROUTE_MAX;
  const own = p.body.provider !== undefined;
  const status = (
    <>
      {failed && <span className="set-hint set-err">{sentence(failed)}</span>}
      {error ? (
        <span className="set-hint set-err">{sentence(error)}</span>
      ) : list ? (
        <span className="set-hint">
          {list.endpoints.length} {plural(list.endpoints.length, ['поставщик', 'поставщика', 'поставщиков'])} · дешёвые сверху
        </span>
      ) : (
        <span className="set-hint">Читаю поставщиков…</span>
      )}
      <span className="set-hint">Первым пробуется верхний из отмеченных</span>
      {own && <span className="set-hint">Поставщик задан и в «Своих параметрах запроса» — главнее выбор здесь</span>}
      {many && <span className="set-hint set-err">Отмечено больше {PROVIDER_ROUTE_MAX} → сними лишние или включи «любой другой».</span>}
    </>
  );
  return (
    <ProvRow label={`Поставщики · ${m.name}`} hint={status} wide className="prov-route">
      <div className="prov-pick">
        {list && (
          <div className="prov-pick-list" role="group" aria-label={`Поставщики модели ${m.name}`}>
            {list.endpoints.length === 0 && <div className="empty-line">У модели нет поставщиков — {p.name} сейчас её не продаёт</div>}
            {list.endpoints.map((e) => {
              const on = chosen.has(e.tag);
              const warn = endpointWarning(e);
              const variant = endpointVariant(e.tag);
              return (
                <button
                  key={e.tag}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  className={`prov-pick-row prov-ep${on ? ' on' : ''}`}
                  disabled={busy || (!e.tools && !on)}
                  onClick={() => toggle(e.tag)}
                >
                  <span className="prov-ep-box" aria-hidden>
                    {on && <IcCheck size={14} />}
                  </span>
                  <span className="main">
                    <span className="n">
                      {e.name}
                      {variant && <span className="prov-ep-tag"> {variant}</span>}
                    </span>
                    <span className="hint">{endpointFacts(e)}</span>
                    {warn && <span className={`hint${e.tools ? ' warn' : ''}`}>{sentence(warn)}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        <div
          className={`prov-inline has-switch${!busy && order.length ? ' clickable' : ''}`}
          onClick={(e) => {
            if (!busy && order.length && canTriggerRowToggle(e)) setFallbacks((v) => !v);
          }}
        >
          <span className="prov-inline-text">
            <span className="set-label">Если отмеченные не ответят — любой другой</span>
            {fallbacks !== (m.route?.fallbacks ?? false) && <span className="set-hint form-dirty">Изменится после сохранения</span>}
          </span>
          <OnOff label="Если отмеченные не ответят — любой другой" on={fallbacks} disabled={busy || !order.length} onChange={setFallbacks} />
        </div>
        <div className="prof-actions">
          <button className="btn primary" type="button" disabled={busy || many || (!order.length && !m.route)} onClick={() => void save(order.length ? { order, fallbacks } : null)}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          {m.route && (
            <button className="btn" type="button" disabled={busy} onClick={() => void save(null)}>
              Любой поставщик
            </button>
          )}
          <button className="btn ghost" type="button" disabled={busy || (!list && !error)} onClick={() => read(true)}>
            Обновить
          </button>
          <button className="btn ghost" type="button" disabled={busy} onClick={onDone}>
            Отмена
          </button>
          {(JSON.stringify(order) !== JSON.stringify(m.route?.order ?? []) || fallbacks !== (m.route?.fallbacks ?? false)) && (
            <span className="form-dirty">Есть несохранённые изменения</span>
          )}
        </div>
      </div>
    </ProvRow>
  );
}

/** A text field of the model form with its label above. */
function Field({ label, value, onChange, placeholder, disabled, mode = 'text' }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; disabled: boolean; mode?: 'text' | 'numeric' | 'decimal' }) {
  return (
    <label className="prov-field">
      <span>{label}</span>
      <input className="input sm" type="text" inputMode={mode} spellCheck={false} value={value} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value)} />
    </label>
  );
}

/**
 * «Изменить» of a model: the form in its row. Only the fields changed go (an untouched one does not turn «вписано
 * вручную»). The levels — only the service's (T-146); levels set by hand before the service's were kept — those of the
 * service's list (`loadCatalog`, kept by the server), not read — the whole scale.
 */
function ModelForm({ p, m, onDone }: { p: Provider; m: ProviderModel; onDone: () => void }) {
  const [d, setD] = useState<ModelDraft>(() => modelDraft(m));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const known = foundLevels(m);
  const [listed, setListed] = useState<ThinkLevel[] | null | 'reading'>('reading');
  useEffect(() => {
    if (known) return undefined;
    let live = true;
    void loadCatalog(p.id).then((r) => {
      if (live) setListed(r.ok ? (r.value.models.find((x) => x.id === m.id)?.levels ?? []) : null);
    });
    return () => {
      live = false;
    };
  }, [p.id, m.id, !known]);
  const sign = CURRENCY_SIGN[p.currency];
  const set = <K extends keyof ModelDraft>(k: K, v: ModelDraft[K]) => {
    setD((x) => ({ ...x, [k]: v }));
    setError(null);
  };
  const setPrice = (k: keyof ModelDraft['price'], v: string) => {
    setD((x) => ({ ...x, price: { ...x.price, [k]: v } }));
    setError(null);
  };
  const toggle = (l: ThinkLevel) => {
    setD((x) => {
      const levels = x.levels.includes(l) ? x.levels.filter((y) => y !== l) : sortLevels([...x.levels, l]);
      return { ...x, levels, default_level: x.default_level && levels.includes(x.default_level) ? x.default_level : null };
    });
    setError(null);
  };
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const r = draftChanges(m, d);
    if (r.error !== undefined) return setError(r.error);
    if (!Object.keys(r.value).length) return onDone();
    setBusy(true);
    const out = await editModel(p.id, 'edit', { model: m.id, set: r.value });
    setBusy(false);
    if (out.ok) onDone();
    else setError(`Не сохранено: ${out.error}`);
  };
  const levels = sortLevels(d.levels);
  const steps = formLevels(known ?? listed, m.levels, d.levels);
  const hint = error ? <Err text={error} /> : <span className="set-hint">Цены за 1M токенов, {CURRENCY_WORD[p.currency]}</span>;
  return (
    <ProvRow label={`Модель «${m.name}»`} hint={hint} wide className="prov-model">
      <form className="prov-form" onSubmit={save}>
        <Field label="Название" value={d.name} onChange={(v) => set('name', v)} disabled={busy} />
        <div className="prov-grid">
          <Field label="Окно, токенов" mode="numeric" value={d.context} placeholder="например 200K" onChange={(v) => set('context', v)} disabled={busy} />
          <Field label="Выход, токенов" mode="numeric" value={d.output} placeholder="например 32K" onChange={(v) => set('output', v)} disabled={busy} />
        </div>
        <div className="prov-grid four">
          <Field label={`Вход, ${sign}`} mode="decimal" value={d.price.input} placeholder="неизвестна" onChange={(v) => setPrice('input', v)} disabled={busy} />
          <Field label={`Выход, ${sign}`} mode="decimal" value={d.price.output} placeholder="неизвестна" onChange={(v) => setPrice('output', v)} disabled={busy} />
          <Field label={`Из кэша, ${sign}`} mode="decimal" value={d.price.cache_read} placeholder="как вход" onChange={(v) => setPrice('cache_read', v)} disabled={busy} />
          <Field label={`Запись в кэш, ${sign}`} mode="decimal" value={d.price.cache_write} placeholder="как вход" onChange={(v) => setPrice('cache_write', v)} disabled={busy} />
        </div>
        <div className="prov-field">
          <span>Уровни размышлений</span>
          <div className="prov-levels" role="group" aria-label="Уровни размышлений модели">
            {steps.steps.map((s) => (
              <button key={s.value} type="button" className={`prov-toggle${s.on ? ' on' : ''}`} aria-pressed={s.on} disabled={busy || s.disabled} onClick={() => toggle(s.value)}>
                {s.on && <IcCheck size={16} />}
                {cap(s.label)}
              </button>
            ))}
          </div>
          <span className="set-hint">{steps.hint}</span>
        </div>
        <label className="prov-field">
          <span>По умолчанию</span>
          <span className={`select${busy || !levels.length ? ' disabled' : ''}`}>
            <select value={d.default_level ?? ''} disabled={busy || !levels.length} onChange={(e) => set('default_level', (e.currentTarget.value || null) as ModelDraft['default_level'])}>
              <option value="">{levels.length ? 'Без уровня — как решит сервис' : 'Уровней нет'}</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {cap(THINK_LEVEL_LABEL[l])}
                </option>
              ))}
            </select>
            <IcChevronDown size={16} />
          </span>
        </label>
        <div className="prof-actions">
          <button className="btn primary" type="submit" disabled={busy}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn ghost" type="button" disabled={busy} onClick={onDone}>
            Отмена
          </button>
        </div>
      </form>
    </ProvRow>
  );
}

/**
 * «Добавить модель»: the service's list with a search; a row — its name, id, window and prices; a click adds it. An id
 * the list does not have (or no list at all — the service did not give it) is added by hand: its fields come empty, the
 * catalog, the documentation or the person fill them.
 */
function AddModelRow({ p }: { p: Provider }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ProviderCatalogResponse | null>(null);
  /** the list could not be read (the service did not give it): only an id by hand then */
  const [error, setError] = useState<string | null>(null);
  /** the server refused the model chosen */
  const [failed, setFailed] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState<string | null>(null);
  const full = p.models.length >= PROVIDER_MODELS_MAX;
  const read = (fresh: boolean) => {
    setError(null);
    if (fresh) setList(null);
    let live = true;
    void loadCatalog(p.id, fresh).then((r) => {
      if (!live) return;
      if (r.ok) setList(r.value);
      else setError(`Список не прочитан: ${r.error}`);
    });
    return () => {
      live = false;
    };
  };
  useEffect(() => (open ? read(false) : undefined), [open, p.id]);
  if (!open) {
    const hint = full ? `У провайдера уже ${PROVIDER_MODELS_MAX} моделей → убери ненужную, чтобы добавить другую.` : null;
    return (
      <ProvRow label="Добавить модель" hint={hint ? <span className="set-hint">{hint}</span> : undefined}>
        <button className="btn" disabled={full} onClick={() => setOpen(true)}>
          Выбрать из списка
        </button>
      </ProvRow>
    );
  }
  const have = p.models.map((m) => m.id);
  const { shown, more } = list ? filterCatalog(list.models, query) : { shown: [] as CatalogModel[], more: 0 };
  const manual = manualModelId(query, list?.models ?? null, have);
  const add = async (id: string) => {
    setAdding(id);
    setFailed(null);
    const r = await editModel(p.id, 'add', { model: id });
    setAdding(null);
    if (r.ok) {
      setOpen(false);
      setQuery('');
    } else setFailed(`Не добавлена: ${r.error}`);
  };
  const status = (
    <>
      {failed && <span className="set-hint set-err">{sentence(failed)}</span>}
      {error ? (
        <span className="set-hint set-err">{sentence(error)}</span>
      ) : list ? (
        <span className="set-hint">
          {modelsCount(list.models.length)} в списке · {list.source}
          {list.fetched_at ? ` · прочитан ${clock(list.fetched_at)}` : ''}
        </span>
      ) : (
        <span className="set-hint">Читаю список моделей…</span>
      )}
      {error && <span className="set-hint">Можно вписать id модели вручную</span>}
    </>
  );
  const manualRow = manual && (
    <button key="manual" type="button" role="listitem" className="prov-pick-row manual" disabled={adding !== null} onClick={() => void add(manual)}>
      <span className="main">
        <span className="n">Добавить «{manual}» вручную</span>
        <span className="hint">нет в списке сервиса</span>
      </span>
      {adding === manual && <span className="facts">Добавляю…</span>}
    </button>
  );
  return (
    <ProvRow label="Добавить модель" hint={status} wide>
      <div className="prov-pick">
        <div className="prov-pick-head">
          <input
            className="input sm"
            type="search"
            autoFocus
            spellCheck={false}
            placeholder={list ? 'Поиск по названию или id' : 'id модели, как его пишет сервис'}
            aria-label="Поиск модели в списке сервиса или её id"
            value={query}
            onChange={(e) => {
              setQuery(e.currentTarget.value);
              setFailed(null);
            }}
          />
          <button className="btn ghost" type="button" disabled={!list && !error} onClick={() => read(true)}>
            Обновить
          </button>
          <button className="btn ghost" type="button" onClick={() => setOpen(false)}>
            Закрыть
          </button>
        </div>
        {!list && manualRow && (
          <div className="prov-pick-list" role="list">
            {manualRow}
          </div>
        )}
        {list && (
          <div className="prov-pick-list" role="list">
            {shown.length === 0 && (manualRow || <div className="empty-line">Ничего не нашлось — уточни поиск или впиши id модели целиком</div>)}
            {shown.map((m) => {
              const added = have.includes(m.id);
              return (
                <button key={m.id} type="button" role="listitem" className="prov-pick-row" disabled={added || adding !== null} onClick={() => void add(m.id)}>
                  <span className="main">
                    <span className="n">{m.name}</span>
                    {m.name !== m.id && <span className="id">{m.id}</span>}
                  </span>
                  <span className="facts">{adding === m.id ? 'Добавляю…' : added ? 'уже добавлена' : catalogFacts(m, p.currency)}</span>
                </button>
              );
            })}
            {more > 0 && <div className="prov-pick-more">Ещё {modelsCount(more)} — уточни поиск</div>}
            {shown.length > 0 && manualRow}
          </div>
        )}
      </div>
    </ProvRow>
  );
}

// ---------- request settings --------------------------------------------------------------------------------------

function SwitchRow({
  p,
  field,
  label,
  hint,
  disabled = false,
  forcedOn = false,
}: {
  p: Provider;
  field: 'sticky' | 'strict' | 'proxy';
  label: string;
  hint?: string;
  disabled?: boolean;
  forcedOn?: boolean;
}) {
  const { busy, error, run } = usePatch(p.id);
  const off = busy || disabled;
  const on = forcedOn || p[field];
  return (
    <ProvRow
      label={label}
      rowKey={`provider:${p.id}:${field}`}
      hint={error || hint ? <span className={`set-hint${error ? ' set-err' : ''}`}>{error ? `Не сохранено: ${error}` : hint}</span> : undefined}
      className="has-switch"
      onToggle={!off ? () => void run({ [field]: !on }) : undefined}
    >
      <OnOff label={label} on={on} disabled={off} onChange={(v) => void run({ [field]: v })} />
    </ProvRow>
  );
}

/** «Свои параметры запроса»: JSON merged into the body of every request of a session, and headers. */
function ExtraRow({ p }: { p: Provider }) {
  const [editing, setEditing] = useState(false);
  const [body, setBody] = useState('');
  const [headers, setHeaders] = useState('');
  const { busy, error, run } = usePatch(p.id);
  const example = '{"provider":{"order":["wafer"],"allow_fallbacks":false}}';
  if (!editing) {
    const b = extraLine(p.body);
    const h = extraLine(p.headers);
    const hint = (b || h) && (
      <>
        {b && <span className="set-hint prov-json">тело: <code>{b}</code></span>}
        {h && <span className="set-hint prov-json">заголовки: <code>{h}</code></span>}
      </>
    );
    return (
      <ProvRow label="Свои параметры запроса" rowKey={`provider:${p.id}:extra`} hint={hint} className="prov-extra">
        <button
          className="btn"
          onClick={() => {
            setBody(extraText(p.body));
            setHeaders(extraText(p.headers));
            setEditing(true);
          }}
        >
          {b || h ? 'Изменить' : 'Добавить'}
        </button>
      </ProvRow>
    );
  }
  const pb = parseExtra(body, 'body');
  const ph = parseExtra(headers, 'headers');
  const bad = pb.error !== undefined || ph.error !== undefined;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (pb.error !== undefined || ph.error !== undefined) return;
    const patch: ProviderPatch = {};
    if (JSON.stringify(pb.value) !== JSON.stringify(p.body)) patch.body = pb.value;
    if (JSON.stringify(ph.value) !== JSON.stringify(p.headers)) patch.headers = ph.value as Record<string, string>;
    if (!Object.keys(patch).length || (await run(patch))) setEditing(false);
  };
  const hint = error ? (
    <span className="set-hint set-err">Не сохранено: {error}</span>
  ) : (
    <span className="set-hint">
      Например: <code>{example}</code>
    </span>
  );
  return (
    <ProvRow label="Свои параметры запроса" hint={hint} wide className="prov-extra">
      <form className="prov-form" onSubmit={save}>
        <label className="prov-field">
          <span>Тело запроса — объект JSON</span>
          <textarea className={`edit-text prov-json-text${pb.error !== undefined ? ' invalid' : ''}`} spellCheck={false} placeholder={example} value={body} readOnly={busy} onChange={(e) => setBody(e.currentTarget.value)} />
          {pb.error !== undefined && <span className="set-err prov-field-err">{pb.error}</span>}
        </label>
        <label className="prov-field">
          <span>Заголовки — объект JSON со строками</span>
          <textarea className={`edit-text prov-json-text short${ph.error !== undefined ? ' invalid' : ''}`} spellCheck={false} placeholder='{"X-Title": "QED"}' value={headers} readOnly={busy} onChange={(e) => setHeaders(e.currentTarget.value)} />
          {ph.error !== undefined && <span className="set-err prov-field-err">{ph.error}</span>}
        </label>
        <div className="prof-actions">
          <button className="btn primary" type="submit" disabled={busy || bad}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn ghost" type="button" disabled={busy} onClick={() => setEditing(false)}>
            Отмена
          </button>
        </div>
      </form>
    </ProvRow>
  );
}

function CurrencyRow({ p }: { p: Provider }) {
  const { busy, error, run } = usePatch(p.id);
  const hint = error ? `Не сохранено: ${error}` : 'Цены не пересчитываются';
  return (
    <ProvRow label="Валюта цен" rowKey={`provider:${p.id}:currency`} hint={<span className={`set-hint${error ? ' set-err' : ''}`}>{hint}</span>}>
      <div className="seg" role="radiogroup" aria-label="Валюта цен">
        {PRICE_CURRENCIES.map((c) => (
          <button key={c} type="button" role="radio" aria-checked={p.currency === c} className={p.currency === c ? 'on' : ''} disabled={busy} title={CURRENCY_WORD[c]} onClick={() => p.currency !== c && void run({ currency: c })}>
            {CURRENCY_SIGN[c]}
          </button>
        ))}
      </div>
    </ProvRow>
  );
}

/** «Название» and «Ключ»: a line with «Переименовать» / «Новый ключ», the field in its place while editing. */
function TextRow({ p, kind }: { p: Provider; kind: 'name' | 'key' }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [done, setDone] = useState(false);
  const { busy, error, run } = usePatch(p.id);
  const isKey = kind === 'key';
  const label = isKey ? 'Ключ' : 'Название';
  if (!editing) {
    const hint = error
      ? `Не сохранено: ${error}`
      : isKey
        ? `${p.key_hint ?? 'Не задан'}${done ? ' · заменён → проверь подключение' : ''}`
        : '';
    return (
      <ProvRow label={label} rowKey={`provider:${p.id}:${kind}`} hint={hint ? <span className={`set-hint${error ? ' set-err' : ''}`}>{hint}</span> : undefined}>
        <button
          className="btn"
          onClick={() => {
            setText(isKey ? '' : p.name);
            setDone(false);
            setEditing(true);
          }}
        >
          {isKey ? 'Новый ключ' : 'Переименовать'}
        </button>
      </ProvRow>
    );
  }
  const value = text.trim();
  const ok = !!value && (isKey || (value.length <= PROVIDER_NAME_MAX && value !== p.name));
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok || busy) return;
    if (await run(isKey ? { key: value } : { name: value })) {
      setEditing(false);
      setText('');
      setDone(isKey);
    }
  };
  return (
    <ProvRow label={label} hint={error ? <span className="set-hint set-err">Не сохранено: {error}</span> : undefined} wide>
      <form className="remote-key" onSubmit={save}>
        <input
          className="input"
          type={isKey ? 'password' : 'text'}
          autoComplete="off"
          spellCheck={false}
          autoFocus
          maxLength={isKey ? undefined : PROVIDER_NAME_MAX}
          placeholder={isKey ? 'Новый ключ из кабинета сервиса' : 'Название провайдера'}
          aria-label={isKey ? `Новый ключ провайдера «${p.name}»` : 'Название провайдера'}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <button className="btn" type="submit" disabled={!ok || busy}>
          {busy ? 'Сохраняю…' : 'Сохранить'}
        </button>
        <button className="btn ghost" type="button" disabled={busy} onClick={() => setEditing(false)}>
          Отмена
        </button>
      </form>
    </ProvRow>
  );
}

/** An open provider: its rows under its head row, in the same list. */
function ProviderBody({ p, proxy, report, onReport }: { p: Provider; proxy: string | null; report: string[] | undefined; onReport: (lines: string[]) => void }) {
  // a job another board started, or one that ran while the window was closed
  useEffect(() => {
    void readDocs(p.id);
  }, [p.id]);
  const proxyHint = proxy ?? 'Прокси не задан → задай его в «Сервер и сеть».';
  return (
    <>
      <PendingRow p={p} />
      <ConnectionRow p={p} report={report} onReport={onReport} />
      <AiRow p={p} proxy={proxy} />
      <DocsRow p={p} />
      <Caption>Модели</Caption>
      {p.models.map((m) => (
        <ModelRow key={m.id} p={p} m={m} />
      ))}
      <AddModelRow p={p} />
      <Caption>Запросы сессии</Caption>
      <SwitchRow
        p={p}
        field="sticky"
        label="Держать сессию у одного поставщика"
        hint={hasRequiredSticky(p) ? 'Сервис требует метку сессии на каждом запросе — всегда включено' : undefined}
        disabled={hasRequiredSticky(p)}
        forcedOn={hasRequiredSticky(p)}
      />
      <SwitchRow p={p} field="strict" label="Строгий режим" hint="Для сервисов, которые отвергают незнакомые поля" />
      {(proxy !== null || p.proxy) && <SwitchRow p={p} field="proxy" label="Требовать прокси" hint={proxyHint} disabled={proxy === null && !p.proxy} />}
      <ExtraRow p={p} />
      <Caption>Провайдер</Caption>
      <CurrencyRow p={p} />
      <TextRow p={p} kind="name" />
      <TextRow p={p} kind="key" />
      <DeleteProviderRow p={p} />
    </>
  );
}

// ---------- «Добавить» --------------------------------------------------------------------------------------------

function AddProvider({ count, proxy, onAdded }: { count: number; proxy: string | null; onAdded: (r: ProviderReport) => void }) {
  const [open, setOpen] = useState(false);
  const [ai, setAi] = useState(false);
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [viaProxy, setViaProxy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const full = count >= PROVIDERS_MAX;
  if (ai) return <AiForm p={null} proxy={proxy} onClose={() => setAi(false)} />;
  if (!open) {
    const hint = full ? `Уже ${PROVIDERS_MAX} провайдеров → удали ненужного, чтобы добавить другого.` : undefined;
    return (
      <SettingRow label="Новый провайдер" rowKey="newProvider" hint={hint}>
        <button className="btn" disabled={full} onClick={() => setAi(true)}>
          Пояснить нейронке
        </button>
        <button className="btn" disabled={full} onClick={() => setOpen(true)}>
          Добавить
        </button>
      </SettingRow>
    );
  }
  const ready = !!url.trim() && !!key.trim() && !busy;
  const connect = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    const r = await connectProvider({ base_url: url.trim(), key: key.trim(), ...(proxy !== null && viaProxy ? { proxy: true } : {}) });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setOpen(false);
    setUrl('');
    setKey('');
    setViaProxy(false);
    onAdded(r.value);
  };
  const hint = error ? <Err text={error} /> : busy ? 'Проверяю адрес и ключ…' : 'Адрес — корень API, без /v1/messages';
  return (
    <SettingRow label="Новый провайдер" hint={hint} wide>
      <form className="prov-form" onSubmit={connect}>
        <label className="prov-field">
          <span>Адрес API</span>
          <input
            className="input"
            type="url"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="Например, https://openrouter.ai/api"
            aria-label="Адрес API провайдера"
            value={url}
            disabled={busy}
            onChange={(e) => setUrl(e.currentTarget.value)}
          />
        </label>
        <label className="prov-field">
          <span>Ключ</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Ключ из кабинета сервиса"
            aria-label="Ключ провайдера"
            value={key}
            disabled={busy}
            onChange={(e) => setKey(e.currentTarget.value)}
          />
        </label>
        {proxy !== null && (
          <div
            className={`prov-inline has-switch${!busy ? ' clickable' : ''}`}
            onClick={(e) => {
              if (!busy && canTriggerRowToggle(e)) setViaProxy((v) => !v);
            }}
          >
            <span className="prov-inline-text">
              <span className="set-label">Требовать прокси</span>
              <span className="set-hint">{proxy}{viaProxy ? ' · применится при подключении' : ''}</span>
            </span>
            <OnOff label="Требовать прокси" on={viaProxy} disabled={busy} onChange={setViaProxy} />
          </div>
        )}
        <div className="prof-actions">
          <button className="btn primary" type="submit" disabled={!ready}>
            {busy ? 'Подключаю…' : 'Подключить'}
          </button>
          <button
            className="btn ghost"
            type="button"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              setError(null);
            }}
          >
            Отмена
          </button>
          {(url.trim() || key.trim() || viaProxy) && <span className="form-dirty">Применится после нажатия «Подключить»</span>}
        </div>
      </form>
    </SettingRow>
  );
}

// ---------- «Пояснить нейронке» (T-143) ---------------------------------------------------------------------------

const AI_STATE_WORDS: Record<AiSetup['state'], string> = {
  running: 'Подставляет параметры, окно можно закрыть',
  done: 'Настроила провайдера.',
  failed: 'Не настроила провайдера.',
  stopped: 'Настройка остановлена.',
};

const AI_EXAMPLE = 'Например: хочу OpenRouter, модель DeepSeek V4.1 Flash, поставщик Wafer, без запасных, размышления по умолчанию высокие.';
/** The example inside a provider: a change of it, not a new service. */
const AI_EXAMPLE_CHANGE = 'Например: добавь Kimi K2.5 с поставщиком Groq без запасных; у DeepSeek размышления по умолчанию — высокие.';

/**
 * The words for the network, typed or dictated as in the chat; a new provider — its key and the proxy too. «Готово»
 * starts the run on the server and closes the form; the run's row says how it goes.
 */
function AiForm({ p, proxy, onClose }: { p: Provider | null; proxy: string | null; onClose: () => void }) {
  const [text, setText] = useState('');
  const [key, setKey] = useState('');
  const [viaProxy, setViaProxy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const voiceSet = useStore((s) => s.voice);
  useEffect(() => {
    if (!voiceSet) void loadVoice();
  }, []);
  const textNow = useRef(text);
  textNow.current = text;
  const touch = matches(TOUCH_QUERY);
  // the words after the text typed; a finger's keyboard stays closed — «Готово» is in sight
  const voice = useVoice({ key: 'provider-ai' }, (words) => {
    setText(joinWords(textNow.current, words));
    setError(null);
    if (touch) return;
    requestAnimationFrame(() => {
      const el = area.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  });
  const recording = voice.phase.kind !== 'idle';
  const long = text.length > AI_SETUP_TEXT_MAX;
  const ready = !!text.trim() && !long && !busy && !recording;
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    const r = await startAiSetup({
      text: text.trim(),
      ...(p ? { provider: p.id } : {}),
      ...(!p && key.trim() ? { key: key.trim() } : {}),
      ...(!p && proxy !== null && viaProxy ? { proxy: true } : {}),
    });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onClose();
  };
  const hint = error ? (
    <Err text={error} />
  ) : long ? (
    <Err text={`пояснение длиннее ${AI_SETUP_TEXT_MAX} знаков → сократи его`} />
  ) : undefined;
  const form = (
    <form className="prov-form" onSubmit={(e) => void send(e)}>
      <div className="prov-field">
        <span>Что настроить</span>
        <div className={`prov-ai-text${voiceSet ? ' has-mic' : ''}`}>
          {recording && <VoiceBar v={voice} touch={touch} send={false} className="prov-ai-voice" />}
          <textarea
            ref={area}
            className="edit-text prov-ai-field"
            autoFocus
            placeholder={p ? AI_EXAMPLE_CHANGE : AI_EXAMPLE}
            aria-label="Пояснение для нейросети"
            value={text}
            readOnly={busy}
            autoCapitalize="sentences"
            onChange={(e) => {
              setText(e.currentTarget.value);
              if (error) setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
              e.preventDefault();
              void send();
            }}
          />
          {voiceSet && !recording && <MicButton onStart={voice.start} disabled={busy} className="prov-ai-mic" />}
        </div>
      </div>
      <VoiceWhy v={voice} />
      {!p && (
        <label className="prov-field">
          <span>Ключ</span>
          <input
            className="input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="Можно вписать потом"
            aria-label="Ключ провайдера"
            value={key}
            disabled={busy}
            onChange={(e) => setKey(e.currentTarget.value)}
          />
        </label>
      )}
      {!p && proxy !== null && (
        <div
          className={`prov-inline has-switch${!busy ? ' clickable' : ''}`}
          onClick={(e) => {
            if (!busy && canTriggerRowToggle(e)) setViaProxy((v) => !v);
          }}
        >
          <span className="prov-inline-text">
            <span className="set-label">Требовать прокси</span>
            <span className="set-hint">{proxy}{viaProxy ? ' · применится при отправке' : ''}</span>
          </span>
          <OnOff label="Требовать прокси" on={viaProxy} disabled={busy} onChange={setViaProxy} />
        </div>
      )}
      <div className="prof-actions">
        <button className="btn primary" type="submit" disabled={!ready}>
          {busy ? 'Отправляю…' : 'Готово'}
        </button>
        <button className="btn ghost" type="button" disabled={busy} onClick={onClose}>
          Отмена
        </button>
      </div>
    </form>
  );
  return p ? (
    <ProvRow label="Пояснить нейронке" hint={hint && <span className="set-hint">{hint}</span>} wide>
      {form}
    </ProvRow>
  ) : (
    <SettingRow label="Пояснить нейронке" hint={hint} wide>
      {form}
    </SettingRow>
  );
}

/** «Пояснить нейронке» inside an open provider: what to change in it. */
function AiRow({ p, proxy }: { p: Provider; proxy: string | null }) {
  const [open, setOpen] = useState(false);
  const going = useStore((s) => s.aiSetups.some((j) => j.state === 'running' && j.provider === p.id));
  if (open) return <AiForm p={p} proxy={proxy} onClose={() => setOpen(false)} />;
  return (
    <div className="set-row prov-sub">
      {going && <span className="set-hint">Нейросеть его настраивает…</span>}
      <button className="btn" disabled={going} onClick={() => setOpen(true)}>
        Пояснить нейронке
      </button>
    </div>
  );
}

/** A run of the network not set on a provider yet: going — «Остановить»; failed or stopped — why, and «Убрать». */
function AiSetupRow({ job, provider }: { job: AiSetup; provider: Provider | null }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = job.state === 'running';
  const drop = async () => {
    setBusy(true);
    setError(null);
    const r = await dropAiSetup(job.id);
    setBusy(false);
    if (!r.ok) setError(r.error);
  };
  const hint = (
    <>
      {provider && <span className="set-hint">Провайдер «{provider.name}».</span>}
      <span className={`set-hint${job.state === 'failed' ? ' set-err' : ''}`}>{AI_STATE_WORDS[job.state]}</span>
      {!running &&
        job.lines.map((l, i) => (
          <span key={i} className={`set-hint prov-line${job.state === 'failed' ? ' set-err' : ''}`}>
            {sentence(l)}
          </span>
        ))}
      {error && <span className="set-hint set-err">{sentence(error)}</span>}
    </>
  );
  return (
    <SettingRow label={`Нейросеть: «${aiTitle(job.text)}»`} hint={hint}>
      <button className="btn" disabled={busy} onClick={() => void drop()}>
        {running ? (busy ? 'Останавливаю…' : 'Остановить') : busy ? 'Убираю…' : 'Убрать'}
      </button>
    </SettingRow>
  );
}

/** What the network set and the person has not kept: its lines, «Сохранить» and «Вернуть как было». */
function PendingRow({ p }: { p: Provider }) {
  const [busy, setBusy] = useState<'keep' | 'back' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pend = p.pending;
  if (!pend) return null;
  const settle = async (keep: boolean) => {
    if (!keep && !pend.before && !window.confirm(`Убрать «${p.name}»? Его подключила нейросеть — провайдер уйдёт вместе с ключом.`)) return;
    setBusy(keep ? 'keep' : 'back');
    setError(null);
    const r = await settlePending(p.id, keep);
    setBusy(null);
    if (!r.ok) setError(r.error);
  };
  const hint = (
    <>
      <Report caption="Тебе" tone="todo" lines={[...(pend.todo ?? []), `проверь поля с пометкой «${FIELD_SOURCE_LABEL.docs}» и сохрани`]} />
      <Report caption="Итог" lines={pend.lines} />
      {error && <span className="set-hint set-err">Не вышло: {error}</span>}
      <span className="prov-actions">
        <button className="btn primary" disabled={!!busy} onClick={() => void settle(true)}>
          {busy === 'keep' ? 'Сохраняю…' : 'Сохранить'}
        </button>
        <button className="btn" disabled={!!busy} onClick={() => void settle(false)}>
          {busy === 'back' ? 'Возвращаю…' : pend.before ? 'Вернуть как было' : 'Убрать провайдера'}
        </button>
      </span>
    </>
  );
  // the buttons under the text (T-182): «Тебе» and «Итог» keep the row's whole width, not a column beside them
  return <ProvRow label={`Настроила нейросеть · ${clock(pend.at)}`} hint={hint} className="prov-pending" />;
}

// ---------- the section -------------------------------------------------------------------------------------------

/** The rows of «Провайдеры моделей»; `open` — a provider open from the start (the showcase). */
export function ProvidersSettings({ open: first = null }: { open?: string | null }) {
  const list = useStore((s) => s.providers);
  const error = useStore((s) => s.providersError);
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState<string | null>(() => (jump?.expand?.kind === 'provider' ? jump.expand.id : first));
  useExpandOnJump(
    (e) => e.kind === 'provider',
    (e) => {
      if (e.kind === 'provider') setOpen(e.id);
    },
  );
  const [reports, setReports] = useState<Reports>({});
  const setups = useStore((s) => s.aiSetups);
  // a run another board started, or one that went while the window was closed
  useEffect(() => {
    void loadAiSetups();
  }, []);
  if (!list) return <SettingRow label="Провайдеры" hint={error ? <Err text={error} /> : 'Читаю список…'} />;
  const providers = list.providers;
  return (
    <>
      {error && <SettingRow label="Список не обновлён" hint={<Err text={error} />} />}
      {providers.map((p) => (
        <ProviderBlock
          key={p.id}
          p={p}
          proxy={list.proxy}
          open={open === p.id}
          onToggle={() => setOpen((o) => (o === p.id ? null : p.id))}
          report={reports[p.id]}
          onReport={(lines) => setReports((r) => ({ ...r, [p.id]: lines }))}
        />
      ))}
      {setups
        .filter((j) => j.state !== 'done')
        .map((j) => (
          <AiSetupRow key={j.id} job={j} provider={providers.find((p) => p.id === j.provider) ?? null} />
        ))}
      <AddProvider
        count={providers.length}
        proxy={list.proxy}
        onAdded={(r) => {
          setReports((x) => ({ ...x, [r.provider.id]: r.lines }));
          setOpen(r.provider.id);
        }}
      />
    </>
  );
}

function ProviderBlock({ p, proxy, open, onToggle, report, onReport }: { p: Provider; proxy: string | null; open: boolean; onToggle: () => void; report: string[] | undefined; onReport: (lines: string[]) => void }) {
  return (
    <>
      <HeadRow p={p} open={open} onToggle={onToggle} />
      {open && <ProviderBody p={p} proxy={proxy} report={report} onReport={onReport} />}
    </>
  );
}
