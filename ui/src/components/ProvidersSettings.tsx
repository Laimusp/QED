/**
 * «Настройки» → «Провайдеры» (T-134, T-417, ui/design/providers.md):
 * Expandable provider rows matching «Ревью» (`.rv-list`, `.rv-agent`, `.rv-top`, `.rv-fold`) without visual prose clutter:
 * - Collapsed row: status dot, provider name (+ short problem line only when needed), key count, model count, chevron.
 * - Open provider:
 *   1. Pending AI confirmation banner (only when `p.pending` is present)
 *   2. «Ключи» partition (open by default): key pool, single/bulk add, live statuses, 3-mode rotation
 *   3. «Модели» partition (collapsed by default): compact scrollable model list + inline details/edit/suppliers/add
 *   4. «Дополнительно» partition (collapsed by default): connection/URL/format/check, collapsible «Важно знать»,
 *      AI setup, docs parsing, sticky (hidden when required), strict, proxy, JSON body/headers, currency, rename,
 *      switch event log, and delete.
 */
import { useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { SettingsNavContext, useExpandOnJump } from './settingsNav';
import {
  AI_SETUP_TEXT_MAX,
  PRICE_CURRENCIES,
  PROVIDER_FORMATS,
  PROVIDER_MODELS_MAX,
  PROVIDER_NAME_MAX,
  PROVIDER_ROUTE_MAX,
  PROVIDERS_MAX,
  foundLevels,
  hasEndpoints,
  hasRequiredSticky,
  type AiSetup,
  type CatalogModel,
  type DocsJob,
  type ModelField,
  type PriceCurrency,
  type Provider,
  type ProviderCatalogResponse,
  type ProviderEndpointsResponse,
  type ProviderFormat,
  type ProviderModel,
  type ProviderPatch,
  type ProviderPoolSnapshot,
  type ProviderReport,
  type ThinkLevel,
} from '@shared/api';
import {
  CURRENCY_SIGN,
  FIELD_SOURCE_LABEL,
  MODEL_FIELD_LABEL,
  PROVIDER_FORMAT_LABEL,
  PROVIDER_POOL_EVENT_LABEL,
  THINK_LEVEL_LABEL,
  plural,
} from '@shared/labels';
import { IcCheck, IcChevronDown, IcChevronRight, IcPlus } from '../icons2';
import { agentWho, mainAgentOf } from '../lib/agent';
import { TOUCH_QUERY, matches } from '../lib/mobile';
import {
  aiTitle,
  availableKeysCount,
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
  keysCount,
  levelWords,
  manualModelId,
  modelDraft,
  modelsCount,
  parseExtra,
  priceWords,
  providerRowStatus,
  routeOrder,
  routeWords,
  sentence,
  shortAddress,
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
  loadProviderKeysStatus,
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
import { ProviderKeyPool } from './ProviderKeyPool';
import { SettingRow } from './settings/primitives';
import { Switch, canTriggerRowToggle } from './Switch';

const POOL_STATUS_POLL_MS = 4_000;

const Err = ({ text }: { text: string }) => <span className="set-err">{sentence(text)}</span>;
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

const CURRENCY_WORD: Record<PriceCurrency, string> = { USD: 'доллары', RUB: 'рубли', CNY: 'юани' };

function OnOff({ label, on, disabled, onChange }: { label: string; on: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <Switch checked={on} label={label} disabled={disabled} onChange={onChange} />;
}

/** A PATCH of one row: its own wait and its own refusal. */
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

type Reports = Record<string, string[]>;

const item = (l: string) => {
  const s = sentence(l);
  return s.endsWith('.') && !s.endsWith('..') ? s.slice(0, -1) : s;
};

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

/** A row inside an expanded provider partition. */
function ProvRow({
  label,
  hint,
  wide = false,
  className = '',
  rowKey,
  onToggle,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  wide?: boolean;
  className?: string;
  rowKey?: string;
  onToggle?: () => void;
  children?: ReactNode;
}) {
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

/** Collapsible subsection inside an open provider card («Модели», «Дополнительно»). */
function Partition({
  label,
  sub,
  open,
  onToggle,
  children,
}: {
  label: string;
  sub?: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const foldId = useId();
  return (
    <div className="prov-part">
      <div className="prov-subhead">
        <button
          type="button"
          className="prov-subtoggle"
          aria-expanded={open}
          aria-controls={foldId}
          onClick={onToggle}
        >
          <span>{label}</span>
          {sub && <span className="prov-detail prov-subvalue prov-clip">{sub}</span>}
          <span className="prov-chev" aria-hidden>
            <IcChevronRight size={15} />
          </span>
        </button>
      </div>
      <div className="prov-inside" id={foldId} hidden={!open}>
        {children}
      </div>
    </div>
  );
}

// ---------- connection, docs, events, delete (inside «Дополнительно») ---------------------------------------------

function ConnectionRow({ p, report, onReport }: { p: Provider; report: string[] | undefined; onReport: (lines: string[]) => void }) {
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(p.base_url);
  const [format, setFormat] = useState<ProviderFormat>(p.format ?? 'anthropic');
  const [notesOpen, setNotesOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const { busy: saving, error: saveErr, run } = usePatch(p.id);

  const check = async () => {
    setChecking(true);
    setCheckErr(null);
    const r = await checkProvider(p.id);
    setChecking(false);
    if (r.ok) onReport(r.value.lines);
    else setCheckErr(r.error);
  };

  const saveConn = async (e: FormEvent) => {
    e.preventDefault();
    const nextUrl = url.trim();
    if (!nextUrl) return;
    const patch: ProviderPatch = {};
    if (nextUrl !== p.base_url) patch.base_url = nextUrl;
    if (format !== p.format) patch.format = format;
    if (!Object.keys(patch).length || (await run(patch))) setEditing(false);
  };

  const when = p.checked_at ? clock(p.checked_at) : '';
  const fmtText = p.format ? PROVIDER_FORMAT_LABEL[p.format] : 'Формат не определён';

  if (editing) {
    return (
      <ProvRow
        label="Подключение"
        hint={saveErr ? <span className="set-hint set-err">Не сохранено: {saveErr}</span> : undefined}
        wide
      >
        <form className="prov-form" onSubmit={(e) => void saveConn(e)}>
          <label className="prov-field">
            <span>Адрес API</span>
            <input
              className="input sm"
              type="url"
              autoFocus
              spellCheck={false}
              value={url}
              disabled={saving}
              onChange={(e) => setUrl(e.currentTarget.value)}
            />
          </label>
          <label className="prov-field">
            <span>Формат API</span>
            <span className={`select${saving ? ' disabled' : ''}`}>
              <select
                value={format}
                disabled={saving}
                aria-label="Формат API провайдера"
                onChange={(e) => setFormat(e.currentTarget.value as ProviderFormat)}
              >
                {PROVIDER_FORMATS.map((f) => (
                  <option key={f} value={f}>
                    {PROVIDER_FORMAT_LABEL[f]}
                  </option>
                ))}
              </select>
              <IcChevronDown size={16} />
            </span>
          </label>
          <div className="prof-actions">
            <button type="submit" className="btn sm primary" disabled={saving || !url.trim()}>
              {saving ? 'Сохраняю…' : 'Сохранить'}
            </button>
            <button type="button" className="btn sm ghost" disabled={saving} onClick={() => setEditing(false)}>
              Отмена
            </button>
          </div>
        </form>
      </ProvRow>
    );
  }

  const hint = (
    <>
      <span className="set-hint prov-address">
        {shortAddress(p.base_url)} · {fmtText}
        {when ? ` · ${when}` : ''}
      </span>
      {checking ? (
        <span className="set-hint">Проверяю адрес и ключ…</span>
      ) : checkErr ? (
        <span className="set-hint set-err">Не проверено: {checkErr}</span>
      ) : report?.length ? (
        <Report lines={report} />
      ) : null}
      <span className="prov-actions">
        <button type="button" className="btn sm" disabled={checking} onClick={() => void check()}>
          {checking ? 'Проверяю…' : 'Проверить подключение'}
        </button>
        <button
          type="button"
          className="btn sm ghost"
          disabled={checking}
          onClick={() => {
            setUrl(p.base_url);
            setFormat(p.format ?? 'anthropic');
            setEditing(true);
          }}
        >
          Изменить
        </button>
        {p.notes.length > 0 && (
          <button
            type="button"
            className="btn sm ghost"
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen((v) => !v)}
          >
            {notesOpen ? 'Скрыть заметки' : `Важно знать (${p.notes.length})`}
          </button>
        )}
      </span>
      {notesOpen && <Report lines={p.notes} />}
    </>
  );

  return <ProvRow label="Подключение" hint={hint} />;
}

const DOCS_STATE_WORDS = (who: string): Record<DocsJob['state'], string> => ({
  running: `${who} читает документацию сервиса…`,
  done: 'Разбор закончен.',
  failed: 'Разбор не удался.',
  stopped: 'Разбор остановлен.',
});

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
  const label = p.missing.length ? `Не нашлось: ${p.missing.join(', ')}` : 'Разбор документации';
  const hint = (
    <>
      {error && <span className="set-hint set-err">{sentence(error)}</span>}
      {job ? (
        <>
          <span className={`set-hint${job.state === 'failed' ? ' set-err' : ''}`}>{DOCS_STATE_WORDS(who)[job.state]}</span>
          <Report lines={job.state === 'failed' ? job.lines.slice(0, -1) : job.lines} />
          {job.state === 'failed' && job.lines.length > 0 && <Report lines={job.lines.slice(-1)} err />}
        </>
      ) : null}
    </>
  );
  return (
    <ProvRow label={label} hint={hint} className="prov-docs">
      {running ? (
        <button type="button" className="btn sm" disabled={busy} onClick={() => void stop()}>
          {busy ? 'Останавливаю…' : 'Остановить'}
        </button>
      ) : (
        <button type="button" className="btn sm" disabled={busy} onClick={() => void start()}>
          {busy ? 'Запускаю…' : job ? 'Разобрать снова' : 'Разобрать документацию'}
        </button>
      )}
    </ProvRow>
  );
}

function PoolEventsRow({ runtime }: { runtime: ProviderPoolSnapshot | undefined }) {
  const [open, setOpen] = useState(false);
  const events = runtime?.events ?? [];
  if (!events.length) return null;
  const recent = [...events].reverse().slice(0, 12);
  return (
    <ProvRow
      label="Журнал переключений"
      hint={
        open ? (
          <ul className="prov-events-list">
            {recent.map((ev, i) => (
              <li key={`${ev.at}-${i}`}>
                <span className="prov-ev-time">{clock(ev.at)}</span>
                <span className="prov-ev-kind">{PROVIDER_POOL_EVENT_LABEL[ev.kind]}</span>
                <span className="prov-ev-reason">{ev.reason}</span>
              </li>
            ))}
          </ul>
        ) : (
          <span className="set-hint">
            {events.length} {plural(events.length, ['событие', 'события', 'событий'])} · последнее {clock(recent[0]!.at)}
          </span>
        )
      }
      wide={open}
    >
      <button type="button" className="btn sm ghost" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? 'Скрыть' : 'Показать'}
      </button>
    </ProvRow>
  );
}

function DeleteProviderRow({ p }: { p: Provider }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const drop = async () => {
    if (busy || !window.confirm(`Удалить провайдера «${p.name}»? Все его ключи сотрутся с этого ПК, модели уйдут из списка.`)) return;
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
      hint={error ? <span className="set-hint set-err">Не удалён: {error}</span> : undefined}
    >
      <button type="button" className="btn sm danger framed" disabled={busy} onClick={() => void drop()}>
        {busy ? 'Удаляю…' : 'Удалить'}
      </button>
    </ProvRow>
  );
}

// ---------- models ------------------------------------------------------------------------------------------------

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
          <button
            type="button"
            className="linklike prov-reset"
            disabled={busy}
            title={`Вернуть найденное: ${manual.map((f) => MODEL_FIELD_LABEL[f]).join(', ')}`}
            onClick={() => onReset(manual)}
          >
            вернуть найденное
          </button>
        </span>
      )}
    </>
  );
}

function CompactModelRow({ p, m, forceOpen }: { p: Provider; m: ProviderModel; forceOpen: boolean }) {
  const [expanded, setExpanded] = useState(forceOpen);
  const [editing, setEditing] = useState(false);
  const [routing, setRouting] = useState(false);
  const [busy, setBusy] = useState<'check' | 'remove' | 'reset' | null>(null);
  const [note, setNote] = useState<{ lines: string[]; err: boolean } | null>(null);

  useEffect(() => {
    if (forceOpen) setExpanded(true);
  }, [forceOpen]);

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
  const compactMeta = windowWords(m) || (m.name !== m.id ? m.id : '');
  const marks = (fields: readonly ModelField[]) => <Marks m={m} fields={fields} busy={!!busy} onReset={(f) => void reset(f)} />;

  return (
    <div className={`prov-model-item${expanded ? ' open' : ''}`} data-row={`provider:${p.id}:model:${m.id}`}>
      <button
        type="button"
        className="prov-model-row"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="prov-model-name prov-clip">
          {c.tone !== 'none' && <span className={`dot8 ${c.tone === 'ok' ? 'ok' : c.tone === 'warn' ? 'warn' : 'err'}`} aria-hidden />}
          <span className="prov-clip">{m.name}</span>
        </span>
        {compactMeta && <span className="prov-detail prov-clip">{compactMeta}</span>}
        <span className="prov-chev" aria-hidden>
          <IcChevronRight size={14} />
        </span>
      </button>

      {expanded && (
        <div className="prov-model-body">
          {m.name !== m.id && <span className="set-hint prov-id">{m.id}</span>}
          {windowWords(m) && (
            <span className="set-hint">
              {windowWords(m)}
              {marks(['context', 'output'])}
            </span>
          )}
          <span className="set-hint">
            {priceWords(m.price, p.currency)}
            {marks(['price'])}
          </span>
          {levelWords(m) && (
            <span className="set-hint">
              {levelWords(m)}
              {marks(['levels', 'default_level'])}
            </span>
          )}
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
            <button type="button" className="btn sm" disabled={!!busy} onClick={() => setEditing(true)}>
              Изменить
            </button>
            {suppliers && (
              <button type="button" className="btn sm" disabled={!!busy} onClick={() => setRouting(true)}>
                Поставщики
              </button>
            )}
            <button type="button" className="btn sm" disabled={!!busy} onClick={() => void check()}>
              {busy === 'check' ? 'Проверяю…' : 'Проверить'}
            </button>
            <button type="button" className="btn sm danger framed" disabled={!!busy} onClick={() => void remove()}>
              {busy === 'remove' ? 'Убираю…' : 'Убрать'}
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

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
      {own && <span className="set-hint">Поставщик задан и в «Своих параметрах запроса» — главнее выбор здесь</span>}
      {many && <span className="set-hint set-err">Отмечено больше {PROVIDER_ROUTE_MAX} → сними лишние.</span>}
    </>
  );
  return (
    <ProvRow label={`Поставщики · ${m.name}`} hint={status} wide className="prov-route">
      <div className="prov-pick">
        {list && (
          <div className="prov-pick-list" role="group" aria-label={`Поставщики модели ${m.name}`}>
            {list.endpoints.length === 0 && <div className="empty-line">У модели нет поставщиков</div>}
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
          </span>
          <OnOff label="Если отмеченные не ответят — любой другой" on={fallbacks} disabled={busy || !order.length} onChange={setFallbacks} />
        </div>
        <div className="prof-actions">
          <button className="btn sm primary" type="button" disabled={busy || many || (!order.length && !m.route)} onClick={() => void save(order.length ? { order, fallbacks } : null)}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          {m.route && (
            <button className="btn sm" type="button" disabled={busy} onClick={() => void save(null)}>
              Любой поставщик
            </button>
          )}
          <button className="btn sm ghost" type="button" disabled={busy || (!list && !error)} onClick={() => read(true)}>
            Обновить
          </button>
          <button className="btn sm ghost" type="button" disabled={busy} onClick={onDone}>
            Отмена
          </button>
        </div>
      </div>
    </ProvRow>
  );
}

function Field({ label, value, onChange, placeholder, disabled, mode = 'text' }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; disabled: boolean; mode?: 'text' | 'numeric' | 'decimal' }) {
  return (
    <label className="prov-field">
      <span>{label}</span>
      <input className="input sm" type="text" inputMode={mode} spellCheck={false} value={value} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value)} />
    </label>
  );
}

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
      <form className="prov-form" onSubmit={(e) => void save(e)}>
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
          <button className="btn sm primary" type="submit" disabled={busy}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn sm ghost" type="button" disabled={busy} onClick={onDone}>
            Отмена
          </button>
        </div>
      </form>
    </ProvRow>
  );
}

function AddModelRow({ p }: { p: Provider }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ProviderCatalogResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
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
    return (
      <div className="prov-models-foot">
        <button type="button" className="btn sm" disabled={full} title={full ? `Максимум ${PROVIDER_MODELS_MAX} моделей` : undefined} onClick={() => setOpen(true)}>
          <IcPlus size={14} />
          Добавить модель
        </button>
      </div>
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
          {modelsCount(list.models.length)} · {list.source}
        </span>
      ) : (
        <span className="set-hint">Читаю список моделей…</span>
      )}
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
          <button className="btn sm ghost" type="button" disabled={!list && !error} onClick={() => read(true)}>
            Обновить
          </button>
          <button className="btn sm ghost" type="button" onClick={() => setOpen(false)}>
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
            {shown.length === 0 && (manualRow || <div className="empty-line">Ничего не нашлось</div>)}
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

// ---------- request & provider settings (inside «Дополнительно») --------------------------------------------------

function SwitchRow({
  p,
  field,
  label,
  hint,
  disabled = false,
}: {
  p: Provider;
  field: 'sticky' | 'strict' | 'proxy';
  label: string;
  hint?: string;
  disabled?: boolean;
}) {
  const { busy, error, run } = usePatch(p.id);
  const off = busy || disabled;
  const on = p[field];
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
          type="button"
          className="btn sm"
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
  const hint = error ? <span className="set-hint set-err">Не сохранено: {error}</span> : undefined;
  return (
    <ProvRow label="Свои параметры запроса" hint={hint} wide className="prov-extra">
      <form className="prov-form" onSubmit={(e) => void save(e)}>
        <label className="prov-field">
          <span>Тело запроса (JSON)</span>
          <textarea className={`edit-text prov-json-text${pb.error !== undefined ? ' invalid' : ''}`} spellCheck={false} placeholder={example} value={body} readOnly={busy} onChange={(e) => setBody(e.currentTarget.value)} />
          {pb.error !== undefined && <span className="set-err prov-field-err">{pb.error}</span>}
        </label>
        <label className="prov-field">
          <span>Заголовки (JSON)</span>
          <textarea className={`edit-text prov-json-text short${ph.error !== undefined ? ' invalid' : ''}`} spellCheck={false} placeholder='{"X-Title": "QED"}' value={headers} readOnly={busy} onChange={(e) => setHeaders(e.currentTarget.value)} />
          {ph.error !== undefined && <span className="set-err prov-field-err">{ph.error}</span>}
        </label>
        <div className="prof-actions">
          <button className="btn sm primary" type="submit" disabled={busy || bad}>
            {busy ? 'Сохраняю…' : 'Сохранить'}
          </button>
          <button className="btn sm ghost" type="button" disabled={busy} onClick={() => setEditing(false)}>
            Отмена
          </button>
        </div>
      </form>
    </ProvRow>
  );
}

function CurrencyRow({ p }: { p: Provider }) {
  const { busy, error, run } = usePatch(p.id);
  return (
    <ProvRow label="Валюта цен" rowKey={`provider:${p.id}:currency`} hint={error ? <span className="set-hint set-err">Не сохранено: {error}</span> : undefined}>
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

function NameRow({ p }: { p: Provider }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const { busy, error, run } = usePatch(p.id);
  if (!editing) {
    return (
      <ProvRow label="Название" rowKey={`provider:${p.id}:name`} hint={error ? <span className="set-hint set-err">Не сохранено: {error}</span> : undefined}>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setText(p.name);
            setEditing(true);
          }}
        >
          Переименовать
        </button>
      </ProvRow>
    );
  }
  const value = text.trim();
  const ok = !!value && value.length <= PROVIDER_NAME_MAX && value !== p.name;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok || busy) return;
    if (await run({ name: value })) setEditing(false);
  };
  return (
    <ProvRow label="Название" hint={error ? <span className="set-hint set-err">Не сохранено: {error}</span> : undefined} wide>
      <form className="remote-key" onSubmit={(e) => void save(e)}>
        <input
          className="input sm"
          type="text"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          maxLength={PROVIDER_NAME_MAX}
          placeholder="Название провайдера"
          aria-label="Название провайдера"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.currentTarget.value)}
        />
        <button className="btn sm primary" type="submit" disabled={!ok || busy}>
          {busy ? 'Сохраняю…' : 'Сохранить'}
        </button>
        <button className="btn sm ghost" type="button" disabled={busy} onClick={() => setEditing(false)}>
          Отмена
        </button>
      </form>
    </ProvRow>
  );
}

// ---------- «Пояснить нейронке» & Pending banner ------------------------------------------------------------------

const AI_STATE_WORDS: Record<AiSetup['state'], string> = {
  running: 'Подставляет параметры, окно можно закрыть',
  done: 'Настроила провайдера.',
  failed: 'Не настроила провайдера.',
  stopped: 'Настройка остановлена.',
};

const AI_EXAMPLE = 'Например: хочу OpenRouter, модель DeepSeek V4.1 Flash, поставщик Wafer, размышления высокие.';
const AI_EXAMPLE_CHANGE = 'Например: добавь Kimi K2.5 с поставщиком Groq; у DeepSeek размышления — высокие.';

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
          <span>Ключ (необязательно)</span>
          <input
            className="input sm"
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
            <span className="set-hint">{proxy}</span>
          </span>
          <OnOff label="Требовать прокси" on={viaProxy} disabled={busy} onChange={setViaProxy} />
        </div>
      )}
      <div className="prof-actions">
        <button className="btn sm primary" type="submit" disabled={!ready}>
          {busy ? 'Отправляю…' : 'Запустить'}
        </button>
        <button className="btn sm ghost" type="button" disabled={busy} onClick={onClose}>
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

function AiRow({ p, proxy }: { p: Provider; proxy: string | null }) {
  const [open, setOpen] = useState(false);
  const going = useStore((s) => s.aiSetups.some((j) => j.state === 'running' && j.provider === p.id));
  if (open) return <AiForm p={p} proxy={proxy} onClose={() => setOpen(false)} />;
  return (
    <ProvRow label="Настройка нейросетью" hint={going ? <span className="set-hint">Нейросеть его настраивает…</span> : undefined}>
      <button type="button" className="btn sm" disabled={going} onClick={() => setOpen(true)}>
        Пояснить нейронке
      </button>
    </ProvRow>
  );
}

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
      <button type="button" className="btn sm" disabled={busy} onClick={() => void drop()}>
        {running ? (busy ? 'Останавливаю…' : 'Остановить') : busy ? 'Убираю…' : 'Убрать'}
      </button>
    </SettingRow>
  );
}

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
      <Report caption="Тебе" tone="todo" lines={[...(pend.todo ?? []), `проверь поля «${FIELD_SOURCE_LABEL.docs}» и сохрани`]} />
      <Report caption="Итог" lines={pend.lines} />
      {error && <span className="set-hint set-err">Не вышло: {error}</span>}
      <span className="prov-actions">
        <button type="button" className="btn sm primary" disabled={!!busy} onClick={() => void settle(true)}>
          {busy === 'keep' ? 'Сохраняю…' : 'Сохранить'}
        </button>
        <button type="button" className="btn sm" disabled={!!busy} onClick={() => void settle(false)}>
          {busy === 'back' ? 'Возвращаю…' : pend.before ? 'Вернуть как было' : 'Убрать провайдера'}
        </button>
      </span>
    </>
  );
  return <ProvRow label={`Настроила нейросеть · ${clock(pend.at)}`} hint={hint} className="prov-pending" />;
}

// ---------- «Добавить провайдера» inline card ---------------------------------------------------------------------

function AddProviderForm({ proxy, onClose, onAdded }: { proxy: string | null; onClose: () => void; onAdded: (r: ProviderReport) => void }) {
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [viaProxy, setViaProxy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
    setUrl('');
    setKey('');
    setViaProxy(false);
    onAdded(r.value);
    onClose();
  };
  const hint = error ? <Err text={error} /> : busy ? 'Проверяю адрес и ключ…' : 'Адрес — корень API, без /v1/messages';
  return (
    <SettingRow label="Новый провайдер" rowKey="newProvider" hint={hint} wide>
      <form className="prov-form" onSubmit={(e) => void connect(e)}>
        <label className="prov-field">
          <span>Адрес API</span>
          <input
            className="input sm"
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
            className="input sm"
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
              <span className="set-hint">{proxy}</span>
            </span>
            <OnOff label="Требовать прокси" on={viaProxy} disabled={busy} onChange={setViaProxy} />
          </div>
        )}
        <div className="prof-actions">
          <button className="btn sm primary" type="submit" disabled={!ready}>
            {busy ? 'Подключаю…' : 'Подключить'}
          </button>
          <button className="btn sm ghost" type="button" disabled={busy} onClick={onClose}>
            Отмена
          </button>
        </div>
      </form>
    </SettingRow>
  );
}

// ---------- one expandable provider card («Ревью» style) ----------------------------------------------------------

type PartKey = 'keys' | 'models' | 'extra';

function ProviderCard({
  p,
  proxy,
  open,
  onToggle,
  report,
  onReport,
  now,
}: {
  p: Provider;
  proxy: string | null;
  open: boolean;
  onToggle: () => void;
  report: string[] | undefined;
  onReport: (lines: string[]) => void;
  now: number;
}) {
  const foldId = useId();
  const runtime = useStore((s) => s.providerRuntime[p.id]);
  const going = useStore((s) => s.aiSetups.some((j) => j.state === 'running' && j.provider === p.id));
  const jump = useContext(SettingsNavContext);

  const [everOpened, setEverOpened] = useState(open);
  const [parts, setParts] = useState<Record<PartKey, boolean>>(() => ({
    keys: true,
    models: jump?.expand?.kind === 'provider' && jump.expand.id === p.id && jump.expand.part === 'models',
    extra: jump?.expand?.kind === 'provider' && jump.expand.id === p.id && jump.expand.part === 'extra',
  }));
  const [jumpModelId, setJumpModelId] = useState<string | null>(() => {
    if (jump?.rowKey.startsWith(`provider:${p.id}:model:`)) return jump.rowKey.slice(`provider:${p.id}:model:`.length);
    return null;
  });

  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);

  // Auto-open the targeted subsection (and model) on Settings search jump
  useExpandOnJump(
    (e) => e.kind === 'provider' && e.id === p.id,
    (e) => {
      if (e.kind !== 'provider') return;
      if (e.part) setParts((cur) => ({ ...cur, [e.part!]: true }));
      if (jump?.rowKey.startsWith(`provider:${p.id}:model:`)) {
        setParts((cur) => ({ ...cur, models: true }));
        setJumpModelId(jump.rowKey.slice(`provider:${p.id}:model:`.length));
      }
    },
  );

  // Poll live pool status every 4s ONLY while this provider row is expanded
  useEffect(() => {
    if (!open) return;
    void readDocs(p.id);
    void loadProviderKeysStatus(p.id);
    const t = setInterval(() => void loadProviderKeysStatus(p.id), POOL_STATUS_POLL_MS);
    return () => clearInterval(t);
  }, [open, p.id]);

  const counts = availableKeysCount(p, runtime, now);
  const status = providerRowStatus(p, runtime, going, now);
  const togglePart = (k: PartKey) => setParts((cur) => ({ ...cur, [k]: !cur[k] }));
  const proxyHint = proxy ?? 'Прокси не задан → задай его в «Сервер и сеть».';

  return (
    <article className={`rv-agent prov-agent${open ? ' open' : ''}`} data-row={`provider:${p.id}`}>
      <div className="rv-top">
        <button
          type="button"
          className="rv-summary"
          aria-expanded={open}
          aria-controls={foldId}
          onClick={onToggle}
        >
          <span className="rv-name-col">
            <span className="rv-name prov-card-name">
              <span className={`prov-dot ${status.dot}`} aria-hidden />
              <span className="prov-clip">{p.name}</span>
            </span>
            {status.problem && <small className="rv-warn">{status.problem}</small>}
          </span>
          <span className="rv-values prov-card-values">
            <span>{keysCount(counts.total)}</span>
            <small>{modelsCount(p.models.length)}</small>
          </span>
          <IcChevronRight size={16} />
        </button>
      </div>

      <div className="rv-fold" id={foldId} aria-hidden={!open}>
        <div>
          {everOpened && (
            <>
              <PendingRow p={p} />

              <ProviderKeyPool
                p={p}
                runtime={runtime}
                open={parts.keys}
                onToggle={() => togglePart('keys')}
                now={now}
              />

              <Partition
                label="Модели"
                sub={String(p.models.length)}
                open={parts.models}
                onToggle={() => togglePart('models')}
              >
                {p.models.length === 0 ? (
                  <div className="prov-empty">Моделей пока нет.</div>
                ) : (
                  <div className="prov-modellist">
                    {p.models.map((m) => (
                      <CompactModelRow key={m.id} p={p} m={m} forceOpen={jumpModelId === m.id} />
                    ))}
                  </div>
                )}
                <AddModelRow p={p} />
              </Partition>

              <Partition
                label="Дополнительно"
                sub={p.format ? PROVIDER_FORMAT_LABEL[p.format] : shortAddress(p.base_url)}
                open={parts.extra}
                onToggle={() => togglePart('extra')}
              >
                <ConnectionRow p={p} report={report} onReport={onReport} />
                <AiRow p={p} proxy={proxy} />
                <DocsRow p={p} />
                {!hasRequiredSticky(p) && (
                  <SwitchRow p={p} field="sticky" label="Держать сессию у одного поставщика" />
                )}
                <SwitchRow p={p} field="strict" label="Строгий режим" hint="Для сервисов, которые отвергают незнакомые поля" />
                {(proxy !== null || p.proxy) && (
                  <SwitchRow p={p} field="proxy" label="Требовать прокси" hint={proxyHint} disabled={proxy === null && !p.proxy} />
                )}
                <ExtraRow p={p} />
                <CurrencyRow p={p} />
                <NameRow p={p} />
                <PoolEventsRow runtime={runtime} />
                <DeleteProviderRow p={p} />
              </Partition>
            </>
          )}
        </div>
      </div>
    </article>
  );
}

// ---------- section root ------------------------------------------------------------------------------------------

function useTickNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The «Провайдеры» section (`bare: true` in Settings.tsx so `.rv-list` isn't double-wrapped). */
export function ProvidersSettings({ open: first = null }: { open?: string | null }) {
  const list = useStore((s) => s.providers);
  const error = useStore((s) => s.providersError);
  const setups = useStore((s) => s.aiSetups);
  const jump = useContext(SettingsNavContext);
  const now = useTickNow();

  const [open, setOpen] = useState<string | null>(() => (jump?.expand?.kind === 'provider' ? jump.expand.id : first));
  const [addMode, setAddMode] = useState<'none' | 'manual' | 'ai'>('none');
  const [reports, setReports] = useState<Reports>({});

  useExpandOnJump(
    (e) => e.kind === 'provider',
    (e) => {
      if (e.kind === 'provider') setOpen(e.id);
    },
  );

  useEffect(() => {
    void loadAiSetups();
  }, []);

  const providers = list?.providers ?? [];
  const full = providers.length >= PROVIDERS_MAX;
  const activeSetups = setups.filter((j) => j.state !== 'done');

  return (
    <section className="set-section prov-section">
      <div className="prov-pagehead">
        <h3 className="section-label">Провайдеры</h3>
        {list && (
          <div className="prov-pagehead-actions" data-row="newProvider">
            <button
              type="button"
              className="btn sm"
              disabled={full}
              onClick={() => setAddMode((m) => (m === 'ai' ? 'none' : 'ai'))}
            >
              Пояснить нейронке
            </button>
            <button
              type="button"
              className="btn sm primary"
              disabled={full}
              title={full ? `Уже ${PROVIDERS_MAX} провайдеров` : 'Добавить провайдера'}
              onClick={() => setAddMode((m) => (m === 'manual' ? 'none' : 'manual'))}
            >
              <IcPlus size={14} />
              Добавить
            </button>
          </div>
        )}
      </div>

      {!list ? (
        <div className="set-list">
          <SettingRow label="Провайдеры" hint={error ? <Err text={error} /> : 'Читаю список…'} />
        </div>
      ) : (
        <>
          {error && (
            <div className="set-list">
              <SettingRow label="Список не обновлён" hint={<Err text={error} />} />
            </div>
          )}

          {addMode === 'manual' && (
            <div className="set-list prov-add-box">
              <AddProviderForm
                proxy={list.proxy}
                onClose={() => setAddMode('none')}
                onAdded={(r) => {
                  setReports((x) => ({ ...x, [r.provider.id]: r.lines }));
                  setOpen(r.provider.id);
                }}
              />
            </div>
          )}

          {addMode === 'ai' && (
            <div className="set-list prov-add-box">
              <AiForm p={null} proxy={list.proxy} onClose={() => setAddMode('none')} />
            </div>
          )}

          {activeSetups.length > 0 && (
            <div className="set-list prov-setups-box">
              {activeSetups.map((j) => (
                <AiSetupRow key={j.id} job={j} provider={providers.find((p) => p.id === j.provider) ?? null} />
              ))}
            </div>
          )}

          <div className="set-list rv-list prov-rv-list">
            {providers.length === 0 ? (
              <div className="empty-line">Провайдеров пока нет</div>
            ) : (
              providers.map((p) => (
                <ProviderCard
                  key={p.id}
                  p={p}
                  proxy={list.proxy}
                  open={open === p.id}
                  onToggle={() => setOpen((o) => (o === p.id ? null : p.id))}
                  report={reports[p.id]}
                  onReport={(lines) => setReports((r) => ({ ...r, [p.id]: lines }))}
                  now={now}
                />
              ))
            )}
          </div>
        </>
      )}
    </section>
  );
}
