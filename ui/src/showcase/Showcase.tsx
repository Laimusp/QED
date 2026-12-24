/**
 * Design-system v2 showcase — a static sheet of every primitive in its real context.
 * `?only=<section>` renders one section (used for screenshots): icons, type, controls, chips, board, order, panel,
 * kind, dock, limits, floating, settings, helpers, review, edit, empty, stopped, chat. `?chat=<scenario>` — one chat the whole page (ChatShowcase.tsx).
 */
import { useState, type ReactNode } from 'react';
import {
  EFFORT_LEVELS,
  type AgentKind,
  type CodexModelsResponse,
  type EffortLevel,
  type HelperId,
  type HelperInfo,
  type HelperLimits,
  type HelperLimitsResponse,
  type LimitWindow,
  type LimitsResponse,
  type BoardSettings,
  type ModelProfile,
  type ModelsResponse,
  type ReviewRun,
  type SettingsResponse,
  type SettingsUpdate,
  type TaskKind,
} from '@shared/api';
import { REVIEW_LABEL, MERGE_LABEL, RECORD_STATUS_LABEL, RELATION_GROUP_LABEL, RELATION_LABEL, SESSION_STATE_LABEL, TASK_COLUMN_LABEL, TASK_KIND_LABEL, TASK_STATUS_LABEL } from '@shared/labels';
import { Brand } from '../components/Brand';
import { OrderButtonView, OrderMenuItems } from '../components/ColumnOrder';
import { EditTaskView } from '../components/EditTaskView';
import { HelperRows } from '../components/Helpers';
import { HelperLimitsSections, HelperLimitsView } from '../components/HelperLimits';
import { KindChip, kindSwitch } from '../components/Kind';
import { LimitsCard, LimitsMiniView, LimitsView } from '../components/Limits';
import { LimitSleepView } from '../components/LimitSleep';
import { ReviewLine, ReviewMenu } from '../components/Review';
import { ServerStopped } from '../components/ServerStopped';
import {
  AgentRow,
  BoardOnSwitchRow,
  GraphRow,
  ChatModelRow,
  CodexRows,
  DockPlaceRow,
  EFFORT_STEPS,
  LimitSleepRow,
  LinkAiRows,
  ServerRows,
  SettingRow,
  SettingsView,
  SoundRow,
  ThemesView,
  type SettingsScope,
  type SettingsSection,
  type SettingsTheme,
} from '../components/Settings';
import type { DockPlace } from '../lib/dockplace';
import { parsePickKey } from '../lib/modelchoice';
import { parseCodexPick } from '../lib/codex';
import { StateDot } from '../remote/RemoteSection';
import { StepSlider } from '../components/StepSlider';
import { Switch } from '../components/Switch';
import { ToastView } from '../components/Toasts';
import * as I from '../icons2';
import { ICON_NAMES, STATE_NAMES } from '../icons2';
import { EDIT_LABEL, EDIT_SUB_LINKING, editBlockLine, editSub } from '../lib/edit';
import { reviewChipText, reviewLine, reviewPhase } from '../lib/helpers';
import { COLUMN_ORDERS, ORDER_BY, ORDER_DESC, type ColumnOrder } from '../lib/order';
import { plural } from '../lib/text';
import { OLD_SERVER_STOP } from '../shutdown';
import { ChatSheet } from './ChatShowcase';
import { ProvidersSheet } from './ProvidersShowcase';

type Section = { id: string; title: string; note?: string; body: ReactNode };

const only = new URLSearchParams(location.search).get('only');

function Sec({ s }: { s: Section }) {
  return (
    <section className="sc-section" id={s.id}>
      <h2>
        {s.title}
        {s.note && <small>{s.note}</small>}
      </h2>
      {s.body}
    </section>
  );
}

/* ---------- 1. icons ---------- */
function IconsSheet() {
  return (
    <>
      <div className="sc-grid">
        {ICON_NAMES.map((n) => {
          const C = I[`Ic${n}` as const] as (p: I.IconProps) => ReactNode;
          return (
            <div className="sc-tile" key={n}>
              <div className="pair">
                <C size={20} />
                <C size={16} />
              </div>
              <span className="name">{n}</span>
            </div>
          );
        })}
      </div>
      <div className="sc-strip">
        <span className="sc-label">Состояния сессии (12 / 14 px)</span>
        {STATE_NAMES.map((n) => {
          const C = I[`Ic${n}` as const] as (p: I.IconProps) => ReactNode;
          const cls =
            n === 'StateRunning' || n === 'StateBackground' || n === 'StateDone'
              ? 'st-ok'
              : n === 'StateWaiting' || n === 'StateNeedsInput'
                ? 'st-warn'
                : n === 'StateReview'
                  ? 'st-accent'
                  : n === 'StateMerge'
                    ? 'st-merge'
                    : n === 'StateRelease'
                      ? 'st-release'
                      : n === 'StateCrashed'
                        ? 'st-err'
                        : 'st-dim';
          return (
            <span key={n} className="sc-row" style={{ gap: 8 }}>
              <C size={12} className={cls + (n === 'StateNeedsInput' ? ' ic-pulse' : '')} />
              <C size={14} className={cls} />
              <span className="mono dim">{n.replace('State', '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()}</span>
            </span>
          );
        })}
      </div>
      <div className="sc-strip">
        <span className="sc-label">Порядок колонки (20 / 16 px)</span>
        {COLUMN_ORDERS.map((o) => (
          <span key={o} className="sc-row" style={{ gap: 8 }}>
            <I.IcOrder by={ORDER_BY[o]} desc={ORDER_DESC[o]} />
            <I.IcOrder by={ORDER_BY[o]} desc={ORDER_DESC[o]} size={16} />
            <span className="mono dim">{o}</span>
          </span>
        ))}
      </div>
      <div className="sc-strip">
        <span className="sc-label">В контексте</span>
        <button className="btn icon ghost" title="Поиск">
          <I.IcSearch />
        </button>
        <button className="btn icon ghost" title="Развернуть">
          <I.IcExpand />
        </button>
        <button className="btn icon ghost on" title="Звук включён">
          <I.IcSoundOn />
        </button>
        <button className="btn icon ghost" title="Ещё">
          <I.IcKebab />
        </button>
        <button className="btn">
          <I.IcCheck size={16} /> Готово
        </button>
        <button className="btn ghost">
          <I.IcPause size={16} /> Пауза
        </button>
        <span className="chip warn">
          <I.IcMergePending size={16} /> нужен merge
        </span>
        <span className="chip">
          <I.IcRecord size={16} /> 2 решения
        </span>
        <span className="chip warn">
          <I.IcStale size={16} /> stale
        </span>
      </div>
    </>
  );
}

/* ---------- 2. type & tokens ---------- */
function TypeSheet() {
  const rows: [string, ReactNode][] = [
    ['24 / 700 display', <span style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 700, letterSpacing: '.12em' }}>QED</span>],
    ['20 / 600 display', <span style={{ fontFamily: 'var(--font-display)', fontSize: 20, fontWeight: 600 }}>Открой папку проекта</span>],
    ['17 / 600 panel h2', <span style={{ fontFamily: 'var(--font-display)', fontSize: 17, fontWeight: 600, lineHeight: 1.35 }}>Кэш ответов внешнего API с TTL 60 секунд</span>],
    ['15 / 600 card title', <span style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.35 }}>Инвалидация кэша по вебхуку</span>],
    ['15 / 400 task field', <span style={{ fontSize: 15 }}>Записать задачу…</span>],
    ['14 / 400 body · lh 1.5', <span>Ответы внешнего API кэшировать на 60 секунд, чтобы не упираться в лимит запросов. Повторный запрос в пределах 60 с не ходит в сеть.</span>],
    ['14 / 500 button', <span style={{ fontWeight: 500 }}>Показать терминал</span>],
    ['13 / 500 meta', <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--fg-1)' }}>3 мин · 1 решение · cache, api</span>],
    ['13 / 600 label', <span className="section-label" style={{ margin: 0 }}>Записи решений</span>],
    ['13 / 600 col head', <span style={{ fontSize: 13, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--fg-1)' }}>В работе</span>],
    ['13 / 400 hint fg-2', <span style={{ fontSize: 13, color: 'var(--fg-2)' }}>Enter — создать · Shift+Enter — перенос</span>],
    ['mono 13 id', <span className="mono" style={{ color: 'var(--fg-1)' }}>T-042 · D-2026-10-18-T002 · main</span>],
    ['mono 14 terminal · lh 1.45', <span style={{ fontFamily: 'var(--mono)', fontSize: 14, lineHeight: 1.45 }}>✓ npm test → exit 0 · 7 passed</span>],
  ];
  const swatches: [string, string, string][] = [
    ['--bg-0', '#161513', 'холст, терминал'],
    ['--bg-1', '#1b1917', 'шапка, колонки, панель'],
    ['--bg-2', '#22201e', 'карточки, окна'],
    ['--bg-3', '#2c2a26', 'hover / активная строка'],
    ['--bg-float', '#2c2a26', 'меню, окна лимитов, уведомления'],
    ['--bg-ctl', '#262421', 'кнопки, сегмент'],
    ['--bg-field', '#201e1c', 'поля ввода'],
    ['--fg-0', '#ebe9e6', 'основной текст'],
    ['--fg-1', '#aba69f', 'вторичный'],
    ['--fg-2', '#85817a', 'третичный'],
    ['--accent', '#58a6ff', 'один акцент'],
    ['--ok', '#69bb94', 'running / done'],
    ['--warn', '#d7a955', 'waiting / merge'],
    ['--merge', '#baa5e6', 'ждёт слияния'],
    ['--err', '#d7786d', 'crashed / error'],
  ];
  return (
    <>
      <div className="sc-type">
        {rows.map(([k, v]) => (
          <div key={k} style={{ display: 'contents' }}>
            <span className="sc-label">{k}</span>
            <div>{v}</div>
          </div>
        ))}
      </div>
      <div className="sc-swatches">
        {swatches.map(([n, v, d]) => (
          <div className="sc-swatch" key={n} style={{ background: n.startsWith('--bg') ? v : 'var(--bg-1)', color: n.startsWith('--bg') ? 'var(--fg-0)' : v }}>
            <span className="n">
              {n} {v}
            </span>
            <span className="v">{d}</span>
          </div>
        ))}
      </div>
      <div className="sc-row top" style={{ gap: 32 }}>
        <div className="sc-col">
          <span className="sc-label">Радиусы 8 / 10 / 12 / 16</span>
          <div className="sc-radii">
            <div style={{ width: 56, height: 56, borderRadius: 8 }}>8</div>
            <div style={{ width: 72, height: 72, borderRadius: 10 }}>10</div>
            <div style={{ width: 96, height: 96, borderRadius: 12 }}>12</div>
            <div style={{ width: 128, height: 128, borderRadius: 16 }}>16</div>
          </div>
        </div>
        <div className="sc-col">
          <span className="sc-label">Край: поднятое --raise · утопленное --sink · плавающее --shadow-float · выбранное</span>
          <div className="sc-row">
            <div style={{ width: 160, height: 56, borderRadius: 12, boxShadow: 'var(--raise)', background: 'var(--bg-2)' }} />
            <div style={{ width: 160, height: 56, borderRadius: 12, boxShadow: 'var(--sink)', background: 'var(--bg-sunk)' }} />
            <div style={{ width: 160, height: 56, borderRadius: 12, boxShadow: 'var(--shadow-float)', background: 'var(--bg-float)' }} />
            <div style={{ width: 160, height: 56, borderRadius: 12, border: '1px solid var(--accent)', boxShadow: 'inset 0 0 0 1px var(--accent), var(--raise-outer)', background: 'var(--bg-2)' }} />
          </div>
          <span className="sc-label">Отступы 4 / 8 / 12 / 16 / 20 / 24 / 32</span>
          <div className="sc-row" style={{ gap: 8, alignItems: 'flex-end' }}>
            {[4, 8, 12, 16, 20, 24, 32].map((n) => (
              <div key={n} style={{ width: n, height: n, background: 'var(--accent-dim)', border: '1px solid var(--accent)', borderRadius: 3 }} title={`${n}px`} />
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------- 3. controls ---------- */
function Controls() {
  const kinds: [string, string][] = [
    ['primary', 'Открыть сессию'],
    ['', 'Готово'],
    ['ghost', 'Отменить'],
    ['danger', 'Подтвердить'],
  ];
  const states: [string, string][] = [
    ['', 'default'],
    ['is-hover', 'hover'],
    ['is-active', 'active'],
    ['is-focus', 'focus'],
    ['is-disabled', 'disabled'],
  ];
  return (
    <>
      <div className="sc-col">
        {kinds.map(([k, label]) => (
          <div className="sc-row" key={k || 'secondary'}>
            <span className="sc-label">{k || 'secondary'}</span>
            {states.map(([s, n]) => (
              <button key={n} className={`btn ${k} ${s}`.trim()} title={n}>
                {k === '' && <I.IcCheck size={16} />}
                {k === 'ghost' && <I.IcDrop size={16} />}
                {label}
              </button>
            ))}
          </div>
        ))}
        <div className="sc-row">
          <span className="sc-label">размеры 32 / 36 / 40</span>
          <button className="btn sm">
            <I.IcRetry size={16} /> продолжить
          </button>
          <button className="btn">
            <I.IcPause size={16} /> Пауза
          </button>
          <button className="btn lg primary">
            <I.IcTerminal /> Показать терминал
          </button>
          <span className="sc-label" style={{ minWidth: 0 }}>icon 32 / 36 / 40</span>
          <button className="btn icon ghost sm">
            <I.IcClose size={16} />
          </button>
          <button className="btn icon ghost">
            <I.IcSoundOff />
          </button>
          <button className="btn icon">
            <I.IcPlus />
          </button>
          <button className="btn icon lg primary">
            <I.IcPlus />
          </button>
        </div>
      </div>
      <div className="sc-row top" style={{ gap: 24 }}>
        <div className="sc-col" style={{ width: 300 }}>
          <span className="sc-label">поле 40</span>
          <input className="input" placeholder="путь к папке проекта с .qed/" />
          <input className="input is-focus" defaultValue="C:\Users\dev\shop-api" />
          <input className="input invalid" defaultValue="C:\нет\такой\папки" />
          <input className="input is-disabled" disabled defaultValue="недоступно" />
        </div>
        <div className="sc-col" style={{ width: 300 }}>
          <span className="sc-label">поиск 36 · сегмент 36</span>
          <label className="search">
            <I.IcSearch size={18} />
            <input placeholder="поиск: id, название, тег" />
          </label>
          <label className="search is-focus">
            <I.IcSearch size={18} />
            <input defaultValue="cache" />
            <button className="btn icon ghost sm" title="Очистить">
              <I.IcClose size={16} />
            </button>
          </label>
          <div className="seg" role="tablist">
            <button className="on" role="tab">
              <I.IcBoard size={16} /> Доска
            </button>
            <button role="tab">
              <I.IcGraph size={16} /> Граф
            </button>
          </div>
        </div>
        <div className="sc-col" style={{ flex: 1, minWidth: 420 }}>
          <span className="sc-label">строка новой задачи 44 (одна строка — название)</span>
          <div className="field">
            <I.IcPlus />
            <textarea rows={1} placeholder="Название задачи…" />
          </div>
          <div className="field is-focus">
            <I.IcPlus />
            <textarea rows={1} defaultValue={'Проверить лимиты API при 1000 rps\nи описать деградацию кэша'} />
            <span className="hint">+ 1 строка → в описание</span>
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------- 4. chips ---------- */
function Chips() {
  return (
    <>
      <div className="sc-row">
        <span className="sc-label">теги 24</span>
        <span className="chip">cache</span>
        <span className="chip">api</span>
        <span className="chip">webhook</span>
        <span className="chip">
          <I.IcRecord size={16} /> 1 решение
        </span>
        <span className="chip mono">worktree</span>
        <span className="chip">не привязана</span>
        <span className="chip quiet">без описания</span>
        <KindChip kind="analysis" />
        <span className="chip accent">ищу связи…</span>
        <span className="chip warn">
          <I.IcMergePending size={16} /> нужен merge
        </span>
      </div>
      <div className="sc-row">
        <span className="sc-label">статусы 28</span>
        <span className="chip lg pill">бэклог</span>
        <span className="chip lg pill accent">в работе</span>
        <span className="chip lg pill ok">готово</span>
        <span className="chip lg pill">отменена</span>
        <KindChip kind="analysis" lg />
        <span className="chip lg pill warn">
          <I.IcStateWaiting size={12} /> ждёт тебя
        </span>
        <span className="chip lg pill err">
          <I.IcStateCrashed size={12} /> код 137
        </span>
      </div>
      <div className="sc-row">
        <span className="sc-label">записи</span>
        <span className="chip ok">
          <I.IcAccept size={16} /> accepted
        </span>
        <span className="chip warn">provisional</span>
        <span className="chip">draft</span>
        <span className="chip err">rejected</span>
        <span className="chip warn">
          <I.IcStale size={16} /> stale
        </span>
        <span className="chip">reusable</span>
        <span className="sc-label" style={{ minWidth: 0 }}>бейдж</span>
        <span className="badge">3</span>
        <span className="badge warn">1</span>
        <span className="sc-label" style={{ minWidth: 0 }}>kbd</span>
        <span className="kbd">Ctrl</span>
        <span className="kbd">J</span>
        <span className="kbd">Esc</span>
        <span className="sc-label" style={{ minWidth: 0 }}>live</span>
        <span className="live">
          <span className="dot8 ok" /> 2 сессии
        </span>
        <span className="conn-off">
          <span className="dot8 warn" /> нет связи, переподключение…
        </span>
      </div>
    </>
  );
}

/* ---------- 5. board & cards ---------- */
function Card({ cls, children }: { cls?: string; children: ReactNode }) {
  return (
    <article className={`card ${cls ?? ''}`.trim()} tabIndex={0}>
      {children}
    </article>
  );
}
/** The order button of a column head, drawn without the store. */
function HeadOrder({ order, cls, open = false }: { order: ColumnOrder; cls?: string; open?: boolean }) {
  return (
    <div className="menu-wrap col-order">
      <OrderButtonView order={order} open={open} className={cls} />
    </div>
  );
}

function BoardSheet() {
  return (
    <div className="sc-frame">
      <header className="topbar">
        <Brand />
        <span className="sep" />
        <button className="repo-btn">
          <I.IcRepo />
          <span className="name">qed-fixture</span>
          <span className="branch">main</span>
          <I.IcChevronDown size={16} />
        </button>
        <div className="seg" role="tablist">
          <button className="on" role="tab">
            <I.IcBoard size={16} /> Доска
          </button>
          <button role="tab">
            <I.IcGraph size={16} /> Граф
          </button>
        </div>
        <label className="search">
          <I.IcSearch size={18} />
          <input placeholder="поиск: id, название, тег" />
        </label>
        <span className="spacer" />
        <span className="live">
          <span className="dot8 ok" /> 2 сессии
        </span>
        <button className="btn icon ghost" title="Звук уведомлений: выкл">
          <I.IcSoundOff />
        </button>
      </header>
      <div className="taskbar">
        <div className="field">
          <I.IcPlus />
          <textarea rows={1} placeholder="Название задачи…" />
        </div>
      </div>
      <div className="board">
        <section className="col">
          <div className="col-head">
            Бэклог <span className="count">3</span>
            <HeadOrder order="new" />
          </div>
          <div className="col-body">
            <Card>
              <div className="row">
                <span className="id">T-050</span>
                <span className="chip accent">ищу связи…</span>
                <span className="time">только что</span>
                <I.IcState state={null} />
              </div>
              <div className="title">Инвалидация кэша по вебхуку</div>
            </Card>
            <Card cls="is-hover">
              <div className="row">
                <span className="id">T-004</span>
                <KindChip kind="analysis" />
                <span className="time">4 мин</span>
                <I.IcState state={null} />
              </div>
              <div className="title">Проверить лимиты API при 1000 rps и описать деградацию кэша</div>
              <div className="meta">
                <span className="chip">cache</span>
                <span className="chip">api</span>
              </div>
            </Card>
            <Card>
              <div className="row">
                <span className="id">T-005</span>
                <span className="chip">не привязана</span>
                <span className="time">2 мин</span>
                <I.IcState state={null} />
              </div>
              <div className="title">fail: задача, у которой привязка не удастся</div>
              <div className="linkerr">
                связи не определены · <button>повторить</button>
              </div>
            </Card>
          </div>
        </section>
        <section className="col">
          <div className="col-head">
            В работе <span className="count">2</span>
            <HeadOrder order="new" />
          </div>
          <div className="col-body">
            <Card cls="selected attention">
              <div className="row">
                <span className="id">T-042</span>
                <span className="waits">ждёт тебя</span>
                <span className="time">3 мин</span>
                <I.IcState state="waiting" />
              </div>
              <div className="title">Кэш ответов API</div>
              <div className="meta">
                <span className="chip">cache</span>
                <span className="chip">api</span>
                <span>1 решение</span>
              </div>
              <div className="claude">
                <I.IcTerminal size={16} />
                <span>Кэш в Map с TTL 60 с написан, тесты зелёные (6 passed). Жду тебя: писать запись решения через /done?</span>
              </div>
            </Card>
            <Card cls="attention">
              <div className="row">
                <span className="id">T-046</span>
                <span className="waits">нужен ответ</span>
                <span className="time">только что</span>
                <I.IcState state="needs_input" />
              </div>
              <div className="title">Логирование терминала</div>
              <div className="meta">
                <span className="chip">perf</span>
                <span>1 решение</span>
              </div>
              <div className="claude">
                <I.IcTerminal size={16} />
                <span>Нужно разрешение на Bash: rm -rf dist</span>
              </div>
            </Card>
            <Card>
              <div className="row">
                <span className="id">T-047</span>
                <span className="waits agents">ждёт субагентов</span>
                <span className="time">1 мин</span>
                <I.IcState state="background" />
              </div>
              <div className="title">Различать, ждёт ли Claude меня или субагента</div>
              <div className="meta">
                <span className="chip">субагенты</span>
              </div>
              <div className="claude">
                <I.IcTerminal size={16} />
                <span>Запустил двух субагентов: ищут, где считается статус сессии, и гоняют тесты. Жду их ответов.</span>
              </div>
            </Card>
            <Card cls="attention crashed">
              <div className="row">
                <span className="id">T-115</span>
                <span className="fail">процесс завершился, код 137</span>
                <span className="time">1 дн</span>
                <I.IcState state="crashed" />
              </div>
              <div className="title">Экспорт записей решений</div>
              <div className="meta">
                <span className="chip">storage</span>
                <span className="chip">cache</span>
              </div>
            </Card>
          </div>
        </section>
        <section className="col">
          <div className="col-head">
            Готово <span className="count">2</span>
            <HeadOrder order="num-desc" />
          </div>
          <div className="col-body">
            <Card>
              <div className="row">
                <span className="id">T-001</span>
                <span className="time">5 дн</span>
                <I.IcState state={null} />
              </div>
              <div className="title">Хранилище задач и решений в проекте</div>
              <div className="meta">
                <span className="chip">storage</span>
                <span className="chip">qed</span>
                <span>1 решение</span>
              </div>
            </Card>
            <Card>
              <div className="row">
                <span className="id">T-078</span>
                <span className="chip warn">
                  <I.IcMergePending size={16} /> нужен merge
                </span>
                <span className="time">1 дн</span>
                <I.IcState state="ended" />
              </div>
              <div className="title">Рефакторинг терминала</div>
              <div className="meta">
                <span className="chip">ui</span>
                <span>2 решения</span>
              </div>
            </Card>
          </div>
        </section>
        <section className="col dropped">
          <div className="vlabel">отменённые 5</div>
        </section>
      </div>
    </div>
  );
}

/* ---------- 6. panel ---------- */
/* ---------- order of a column ---------- */
function OrderSheet() {
  const head = (status: 'backlog' | 'doing' | 'done' | 'dropped', n: number, order: ColumnOrder, opts: { cls?: string; open?: boolean } = {}) => (
    <div className="col sc-order-col">
      <div className="col-head">
        {TASK_COLUMN_LABEL[status]} <span className="count">{n}</span>
        <HeadOrder order={order} cls={opts.cls} open={opts.open} />
      </div>
    </div>
  );
  return (
    <div className="sc-row top" style={{ gap: 32 }}>
      <div className="sc-col">
        <span className="sc-label">заголовок колонки 260: четыре порядка, наведение, меню открыто</span>
        {head('backlog', 15, 'new')}
        {head('doing', 7, 'old')}
        {head('done', 12, 'num-desc')}
        {head('dropped', 2, 'num-asc')}
        {head('backlog', 15, 'new', { cls: 'is-hover' })}
        {head('done', 12, 'num-desc', { open: true })}
      </div>
      <div className="sc-col">
        <span className="sc-label">меню 224: текущий порядок отмечен, под курсором — «Сначала большие»</span>
        <div className="sc-floating">
          <div className="menu-wrap">
            <div className="menu sm order-menu" role="menu">
              <OrderMenuItems current="new" hover="num-desc" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function PanelSheet() {
  return (
    <div className="sc-frame panel-frame">
      <div className="filler">доска (приглушено) — панель 400 px встаёт справа и сжимает доску; ниже 1100 px — поверх доски с тенью и радиусом 16</div>
      <aside className="panel">
        <div className="panel-head">
          <button className="btn icon ghost" title="Назад к задаче">
            <I.IcArrowLeft />
          </button>
          <span className="head-tags">
            <span className="id">T-042</span>
            <span className="chip lg pill accent">в работе</span>
          </span>
          <button className="btn icon ghost" title="Ещё: пауза, привязать, отменить">
            <I.IcKebab />
          </button>
          <button className="btn icon ghost" title="Закрыть (Esc)">
            <I.IcClose />
          </button>
        </div>
        <div className="panel-body">
          <h2>Кэш ответов API</h2>
          <div className="state-line">
            <I.IcState state="waiting" size={14} />
            <span>ждёт тебя</span>
            <span className="dim">· 3 мин</span>
            <span className="chip mono">worktree</span>
            <span className="chip">cache</span>
            <span className="chip">api</span>
          </div>
          <div className="errors">
            <div className="section-label">Нельзя завершить</div>
            <ul>
              <li>нет записи решения класса 1 для T-042</li>
              <li>критерий готовности не отмечен: повторный запрос в пределах 60 с</li>
            </ul>
          </div>
          <div>
            <div className="section-label">Связи</div>
            <div className="link-group">
              <div className="glabel">{RELATION_GROUP_LABEL.builds_on}</div>
              <div className="rows">
                <LinkRowSample id="D-2026-10-19-T004" title="Кэш в памяти процесса, Redis не нужен" sub={`один процесс → без Redis · ${TASK_KIND_LABEL.analysis}`} unlink />
              </div>
            </div>
            <div className="link-group">
              <div className="glabel">{RELATION_GROUP_LABEL.depends_on}</div>
              <div className="rows">
                <LinkRowSample id="T-031" title="Единый HTTP-клиент" sub="также: входит в · общий формат ответов → сначала он" cls="is-hover" />
              </div>
            </div>
          </div>
          <div>
            <div className="section-label">2 записи решений</div>
            <div className="rows">
              <button className="rowbtn">
                <I.IcRecord />
                <span className="main">
                  <span className="t">Map с TTL внутри процесса вместо Redis</span>
                  <span className="sub">
                    <span className="mono">18.10 · класс 0</span>
                  </span>
                </span>
                <span className="st">
                  <span className="accepted">accepted</span>
                </span>
              </button>
              <button className="rowbtn">
                <I.IcRecord />
                <span className="main">
                  <span className="t">Markdown-файл на сущность</span>
                  <span className="sub">
                    <span className="mono">15.10 · класс 1</span>
                  </span>
                </span>
                <span className="st">
                  <span className="provisional">provisional</span>
                  <I.IcStale size={16} className="st-warn" title="stale" />
                </span>
              </button>
            </div>
          </div>
          <div className="md">
            <h2>Задача</h2>
            <p>Ответы внешнего API кэшировать на 60 секунд, чтобы не упираться в лимит запросов.</p>
            <h2>Критерии готовности</h2>
            <ul className="checks">
              <li className="check done">
                <span className="box">
                  <I.IcCheck size={12} strokeWidth={2.5} />
                </span>
                <span>кэш живёт в процессе, без Redis</span>
              </li>
              <li className="check">
                <span className="box" />
                <span>повторный запрос в пределах 60 с не ходит в сеть</span>
              </li>
            </ul>
            <h2>Заметки</h2>
            <pre>GET /items → cache.get(key) ?? fetch()</pre>
          </div>
        </div>
        <div className="panel-actions">
          <button className="btn lg primary">
            <I.IcTerminal /> Показать терминал
          </button>
          <button className="btn lg">
            <I.IcCheck size={16} /> Готово
          </button>
        </div>
      </aside>
    </div>
  );
}

/* ---------- 6a. kind of a task and «Опирается на» (ui/design/task-kind.md) ---------- */
/**
 * A row of «Связи» as Panel.tsx draws it: a task — number · title in one line; a record (D-…) — its choice in up to two
 * lines, the number in the tooltip; then why. `unlink` — «убрать» beside it (a record the task builds on).
 */
function LinkRowSample({ id, title, sub, unlink = false, cls }: { id: string; title: string | null; sub?: string; unlink?: boolean; cls?: string }) {
  const rec = id.startsWith('D-');
  const row = (
    <button className={`rowbtn link${rec ? ' rec' : ''}${title ? '' : ' static'}${cls ? ` ${cls}` : ''}`} disabled={!title} title={title ? `${id} «${title}»` : `${id} — запись не найдена`}>
      <span className="main">
        {rec && title ? (
          <span className="t">{title}</span>
        ) : (
          <span className="t">
            <span className="id">{id}</span>
            {title ? ` · ${title}` : ' — запись не найдена'}
          </span>
        )}
        {sub && <span className="sub">{sub}</span>}
      </span>
      {title ? <I.IcChevronRight size={16} /> : <span />}
    </button>
  );
  if (!unlink) return row;
  return (
    <div className="linkrow">
      {row}
      <button className="btn icon ghost sm unlink" title={`Убрать: задача больше не ${RELATION_LABEL.builds_on} эту запись`}>
        <I.IcClose size={16} />
      </button>
    </div>
  );
}

/** A card as Card.tsx draws it — the top row's left group wraps (number, «анализ», chips, words), the right one stays. */
function KCard(p: {
  id: string;
  kind?: TaskKind;
  title: string;
  when: string;
  state?: I.SessionGlyphState;
  chips?: ReactNode;
  tags?: string[];
  claude?: string;
  /** «…» (queue and work): present even when invisible — it takes its width in the row */
  menu?: boolean;
  cls?: string;
}) {
  const waits = p.state === 'waiting' || p.state === 'needs_input' ? SESSION_STATE_LABEL[p.state] : null;
  return (
    <article className={`card ${p.cls ?? ''}`.trim()} tabIndex={0} title={p.title}>
      <div className="row">
        <span className="left">
          <span className="id">{p.id}</span>
          <KindChip kind={p.kind} />
          {p.chips}
          {waits && <span className="waits">{waits}</span>}
        </span>
        <span className="right">
          <span className="time">{p.when}</span>
          <I.IcState state={p.state ?? null} />
          {p.menu !== false && (
            <span className="menu-wrap card-menu">
              <button className="more" title="Ещё" aria-label="Ещё">
                <I.IcKebab size={16} />
              </button>
            </span>
          )}
        </span>
      </div>
      <div className="title">{p.title}</div>
      {!!p.tags?.length && (
        <div className="meta">
          {p.tags.map((t) => (
            <span className="chip" key={t}>
              {t}
            </span>
          ))}
        </div>
      )}
      {p.claude && (
        <div className="claude">
          <I.IcTerminal size={16} />
          <span>{p.claude}</span>
        </div>
      )}
    </article>
  );
}

const MERGE_CHIP = (
  <span className="chip warn">
    <I.IcMergePending size={16} /> {MERGE_LABEL.pending}
  </span>
);

/** The board at a given column width: analyses next to implementations in every column. */
function KindBoard({ col }: { col: number }) {
  const column = (status: 'backlog' | 'doing' | 'done', cards: ReactNode) => (
    <section className="col">
      <div className="col-head">
        {TASK_COLUMN_LABEL[status]} <span className="count">2</span>
        <HeadOrder order="new" />
      </div>
      <div className="col-body">{cards}</div>
    </section>
  );
  return (
    <div className="sc-frame" style={{ width: col * 3 + 40, maxWidth: '100%' }}>
      <div className="board" style={{ height: 'auto' }}>
        {column(
          'backlog',
          <>
            <KCard id="T-007" kind="analysis" title="Сравнить кэш ответов и отказ от него" when="только что" tags={['кэш']} />
            <KCard id="T-003" title="Инвалидация кэша по вебхуку" when="3 мин" chips={<span className="chip">не привязана</span>} tags={['cache', 'webhook']} cls="is-hover" />
          </>,
        )}
        {column(
          'doing',
          <>
            <KCard id="T-006" kind="analysis" title="Разобрать, почему терминал теряет вывод" when="2 мин" state="waiting" cls="selected attention" claude="Вывод теряется при переподключении. Сравнить два способа починки?" />
            <KCard id="T-002" title="Кэш ответов API" when="1 мин" state="running" tags={['cache', 'api']} claude="Пишу src/cache.ts: Map с TTL 60 с" />
          </>,
        )}
        {column(
          'done',
          <>
            <KCard id="T-004" kind="analysis" title="Сравнить кэш в памяти и Redis" when="19.10" chips={MERGE_CHIP} tags={['cache']} menu={false} />
            <KCard id="T-001" title="Хранилище задач и решений в проекте" when="15.10" tags={['storage']} menu={false} />
          </>,
        )}
        <section className="col dropped">
          <div className="vlabel">отменённые 1</div>
        </section>
      </div>
    </div>
  );
}

/** A floating menu drawn in place (the showcase pins `.menu` static). */
function MenuSample({ label, items }: { label: string; items: { icon: ReactNode; text: string; sub?: string; danger?: boolean; hover?: boolean; disabled?: boolean }[] }) {
  return (
    <div className="sc-col">
      <span className="sc-label">{label}</span>
      <div className="menu-wrap">
        <div className="menu sm" role="menu">
          {items.map((it) => (
            <button key={it.text} className={`item${it.hover ? ' is-hover' : ''}`} role="menuitem" title={it.sub} disabled={it.disabled}>
              {it.icon}
              <span className="main">
                <span style={it.danger ? { color: 'var(--err)' } : undefined}>{it.text}</span>
                {it.sub && <span className="sub">{it.sub}</span>}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function KindSheet() {
  const toAnalysis = kindSwitch('task');
  const toTask = kindSwitch('analysis');
  const head = (id: string, status: 'backlog' | 'doing' | 'done', kind: TaskKind, opts: { back?: boolean; merge?: boolean } = {}) => (
    <div className={`panel-head${opts.back ? ' back' : ''}`}>
      {opts.back && (
        <button className="btn icon ghost" title="Назад к задаче">
          <I.IcArrowLeft />
        </button>
      )}
      <span className="head-tags">
        <span className="id">{id}</span>
        <span className={`chip lg pill${status === 'doing' ? ' accent' : status === 'done' ? ' ok' : ''}`}>{TASK_STATUS_LABEL[status]}</span>
        <KindChip kind={kind} lg />
        {opts.merge && (
          <span className="chip lg pill warn">
            <I.IcMergePending size={16} /> {MERGE_LABEL.pending}
          </span>
        )}
      </span>
      {!opts.back && (
        <button className="btn icon ghost" title="Ещё">
          <I.IcKebab />
        </button>
      )}
      <button className="btn icon ghost" title="Закрыть (Esc)">
        <I.IcClose />
      </button>
    </div>
  );
  return (
    <>
      <div className="sc-row">
        <span className="sc-label">чипы рядом</span>
        <span className="chip">cache</span>
        <span className="chip quiet">без описания</span>
        <KindChip kind="analysis" />
        <span className="chip accent">ищу связи…</span>
        <span className="chip warn">противоречит решению</span>
        <span className="chip lg pill accent">в работе</span>
        <KindChip kind="analysis" lg />
      </div>
      <span className="sc-label">колонки 260 — самые узкие (окно 1220 с панелью)</span>
      <KindBoard col={260} />
      <span className="sc-label">колонки 340 — окно 1440 с панелью</span>
      <KindBoard col={340} />
      <div className="sc-floating">
        <MenuSample label="«…» карточки: реализация в работе" items={[{ icon: <I.IcSwap />, text: toAnalysis.label, sub: toAnalysis.sub, hover: true }, { icon: <I.IcCheck />, text: 'Закрыть без сессии', sub: 'если запись решения уже есть' }]} />
        <MenuSample
          label="«…» карточки: анализ в очереди"
          items={[
            { icon: <I.IcSwap />, text: toTask.label, sub: toTask.sub },
            { icon: <I.IcEdit />, text: EDIT_LABEL, sub: editSub('Claude') },
          ]}
        />
        <MenuSample
          label="⋮ панели: анализ в работе"
          items={[
            { icon: <I.IcPause />, text: 'Пауза', sub: 'Вернуть в очередь' },
            { icon: <I.IcSwap />, text: toTask.label, sub: toTask.sub, hover: true },
            { icon: <I.IcDrop />, text: 'Отменить задачу', danger: true },
          ]}
        />
      </div>
      <div className="sc-floating">
        <div className="sc-frame" style={{ display: 'flex' }}>
          <aside className="panel">
            {head('T-003', 'backlog', 'task')}
            <div className="panel-body">
              <h2>Инвалидация кэша по вебхуку</h2>
              <div>
                <div className="section-label">Связи</div>
                <div className="link-group">
                  <div className="glabel">{RELATION_GROUP_LABEL.conflict}</div>
                  <div className="rows">
                    <LinkRowSample id="D-2026-10-18-T002" title="Map с TTL внутри процесса вместо Redis" sub={`решили ждать, пока кэш истечёт сам → тут сбрасывать сразу · ${RECORD_STATUS_LABEL.draft}`} />
                  </div>
                </div>
                <div className="link-group">
                  <div className="glabel">{RELATION_GROUP_LABEL.builds_on}</div>
                  <div className="rows">
                    <LinkRowSample id="D-2026-10-19-T004" title="Кэш в памяти процесса, Redis не нужен" sub={`кэш в памяти процесса → сбрасывать в том же процессе · ${TASK_KIND_LABEL.analysis}`} unlink cls="is-hover" />
                    <LinkRowSample id="D-2026-10-17-T004" title="Redis для кэша ответов: общий для всех процессов сервера, переживает перезапуск и сброс по ключу" sub={`${TASK_KIND_LABEL.analysis} · ${RECORD_STATUS_LABEL.superseded}`} unlink />
                    <LinkRowSample id="D-2026-10-12-T000" title={null} sub="старый разбор вебхуков" unlink />
                  </div>
                </div>
                <div className="link-group">
                  <div className="glabel">{RELATION_GROUP_LABEL.depends_on}</div>
                  <div className="rows">
                    <LinkRowSample id="T-002" title="Кэш ответов API" sub="также: входит в" />
                  </div>
                </div>
              </div>
            </div>
            <div className="panel-actions">
              <button className="btn lg primary">
                <I.IcTerminal /> Открыть сессию
              </button>
            </div>
          </aside>
        </div>
        <div className="sc-col">
          <span className="sc-label">шапка панели: анализ в работе</span>
          <div className="sc-frame" style={{ width: 400 }}>
            {head('T-006', 'doing', 'analysis')}
          </div>
          <span className="sc-label">не влезает в строку — пилюли переносятся, «закрыть» остаётся</span>
          <div className="sc-frame" style={{ width: 400 }}>
            {head('T-004', 'done', 'analysis', { back: true, merge: true })}
          </div>
          <span className="sc-label">реализация — без пометки</span>
          <div className="sc-frame" style={{ width: 400 }}>
            {head('T-002', 'doing', 'task')}
          </div>
        </div>
      </div>
    </>
  );
}

/* ---------- 7. dock ---------- */
function DockSheet() {
  return (
    <div className="sc-frame">
      <section className="dock">
        <div className="dock-tabs">
          <div className="tabs" role="tablist">
            <div className="tab on" role="tab">
              <I.IcState state="waiting" />
              <span className="id">T-042</span>
              <span className="t">Кэш ответов API</span>
              <button className="x" title="Остановить сессию и закрыть">
                <I.IcClose size={16} />
              </button>
            </div>
            <div className="tab" role="tab">
              <I.IcState state="running" />
              <span className="id">T-046</span>
              <span className="t">Логирование терминала</span>
              <button className="x">
                <I.IcClose size={16} />
              </button>
            </div>
            <div className="tab" role="tab">
              <I.IcState state="background" />
              <span className="id">T-047</span>
              <span className="t">Различать, ждёт ли Claude…</span>
              <button className="x">
                <I.IcClose size={16} />
              </button>
            </div>
            <div className="tab is-hover" role="tab">
              <span className="badge warn">1</span>
              <I.IcState state="needs_input" />
              <span className="id">T-043</span>
              <span className="t">Валидация уведомлений</span>
              <button className="x">
                <I.IcClose size={16} />
              </button>
            </div>
            <div className="tab dead" role="tab">
              <I.IcState state="crashed" />
              <span className="id">T-001</span>
              <span className="t">Хранилище задач и решений в проекте</span>
              <button className="x">
                <I.IcClose size={16} />
              </button>
            </div>
            <div className="tab" role="tab" title="Чат без задачи, начат 21:40 · ждёт тебя · Ctrl+4">
              <I.IcState state="waiting" />
              <span>Чат</span>
              <span className="t">21:40</span>
              <button className="x">
                <I.IcClose size={16} />
              </button>
            </div>
          </div>
          {/* the bar's groups (ui/design/dock-bar.md): one height 32, raised plates — the chats, the view, the limits, the size */}
          <div className="tools">
            <div className="dock-group">
              <button className="btn icon ghost" title="Новый чат без задачи">
                <I.IcPlus />
              </button>
              <button className="btn icon ghost is-hover" title="Прошлые чаты">
                <I.IcHistory />
              </button>
            </div>
          </div>
          <div className="right">
            <div className="seg view-switch" role="tablist" aria-label="Вид сессии">
              <button type="button" role="tab" aria-selected className="on">
                <I.IcChat size={16} />
                <span className="vs-word">Чат</span>
              </button>
              <button type="button" role="tab" aria-selected={false}>
                <I.IcTerminal size={16} />
                <span className="vs-word">Терминал</span>
              </button>
            </div>
            <div className="dock-group">
              <LimitsView limits={LIMIT_STATES[0][1]} down={false} now={L_NOW} />
              <HelperLimitsView list={[H_CODEX, H_AG]} plans={H_PLANS} down={false} now={L_NOW} />
            </div>
            <div className="dock-group">
              <button className="btn icon ghost" title="На весь экран (Ctrl+Shift+F)">
                <I.IcExpand />
              </button>
              <button className="btn icon ghost" title="Свернуть терминалы (Ctrl+J)">
                <I.IcChevronDown />
              </button>
            </div>
          </div>
        </div>
        <div className="dock-body">
          <div className="term-sample">
            <span className="b">▌</span>
            <span className="w">Claude Code v2.1.306</span>
            <span className="k"> · T-042 Кэш ответов API</span>
            {'\n'}
            <span className="k">(буфер восстановлен сервером)</span>
            {'\n'}
            <span className="g">✓ npm test</span>
            <span className="k"> → exit 0 · 6 passed</span>
            {'\n'}
            <span className="w">Жду тебя: писать запись решения через /done?</span>
            {'\n\n'}
            <span className="k">› </span>привет из браузера{'\n'}
            <span className="c">● </span>привет из браузера{'\n'}
            <span className="k">  src/cache.ts  </span>
            <span className="g">+18</span>
            <span className="r"> -3</span>
            {'\n'}
            <span className="g">✓ npm test</span>
            <span className="k"> → exit 0 · 7 passed</span>
            {'\n'}
            <span className="w">Сделал: привет из браузера.</span>
            {'\n\n'}
            <span className="y">? Разрешить Bash: npm test  [y/n] </span>y{'\n'}
            <span className="k">› </span>
            <span style={{ background: 'var(--term-cursor)', color: 'var(--term-bg)' }}> </span>
          </div>
          <div className="term-overlay">
            <span>
              процесс завершился, код <span className="code">1</span> <span className="dim">· exit 1</span>
            </span>
            <button className="btn sm">
              <I.IcRetry size={16} /> продолжить
            </button>
            <button className="btn sm ghost">закрыть</button>
          </div>
        </div>
      </section>
    </div>
  );
}

/* ---------- 8. floating: menu, toast ---------- */
function Floating() {
  return (
    <div className="sc-floating">
      <div className="menu-wrap">
        <div className="menu" role="menu">
          <button className="item">
            <I.IcFolderOpen />
            <span className="main">
              <span>qed-fixture</span>
              <span className="path">C:\Users\dev\qed\fixtures\repo</span>
            </span>
            <I.IcCheck size={16} className="check" />
          </button>
          <button className="item is-hover">
            <I.IcFolder />
            <span className="main">
              <span>shop-api</span>
              <span className="path">C:\Users\dev\shop-api</span>
            </span>
          </button>
          <button className="item">
            <I.IcFolder />
            <span className="main">
              <span>photo-sorter</span>
              <span className="path">C:\Users\dev\photo-sorter</span>
            </span>
          </button>
          <div className="sep" />
          <div className="row">
            <input className="input" placeholder="путь к папке проекта с .qed/" />
            <button className="btn lg">Открыть</button>
          </div>
        </div>
      </div>
      {/* the real toast (components/Toasts.tsx): title and body come from the text as in the app, ui/design/notifications.md */}
      <div className="toasts">
        <ToastView level="info" message="T-020 «Править текст задач из очереди»: текст изменён — Claude в открытой сессии об этом не знает" />
        <ToastView level="warn" message="папка не репозиторий git: коммиты и слияние веток работать не будут" />
        <ToastView level="error" message={'T-043 «Валидация уведомлений» · начало: зависит от T-040 «Список «Ждут тебя»» (в работе)\nзависит от T-041 «Звук уведомлений» (в очереди)'} />
        <ToastView level="error" message="нет связи с сервером — команда в терминал не отправлена" />
        <ToastView level="success" message="Задача закрыта: T-042 «Кэш ответов API»" />
      </div>
    </div>
  );
}

/* ---------- 9. empty screen ---------- */
function EmptySheet() {
  return (
    <div className="sc-frame" style={{ height: 520, display: 'flex' }}>
      <div className="picker">
        <div className="box">
          <Brand />
          <div className="lead">Открой папку проекта</div>
          <div className="rows">
            <button className="rowbtn">
              <I.IcFolder />
              <span className="main">
                <span className="t">qed-fixture</span>
                <span className="sub">
                  <span className="mono">C:\Users\dev\qed\fixtures\repo</span>
                </span>
              </span>
              <I.IcChevronRight size={16} />
            </button>
            <button className="rowbtn is-hover">
              <I.IcFolder />
              <span className="main">
                <span className="t">shop-api</span>
                <span className="sub">
                  <span className="mono">C:\Users\dev\shop-api</span>
                </span>
              </span>
              <I.IcChevronRight size={16} />
            </button>
          </div>
          <div className="row">
            <input className="input" placeholder={'C:\\путь\\к\\папке'} />
            <button className="btn lg primary">Открыть</button>
          </div>
          <div className="hint">
            Нет .qed/? В корне проекта выполни <code>qed init</code>.
          </div>
        </div>
      </div>
    </div>
  );
}

/** «Сервер QED выключен» (ui/design/app-window.md): the screen the board gives way to after «Выключить сервер» */
function StoppedSheet() {
  return (
    <div className="sc-frame" style={{ height: 360, display: 'flex' }}>
      <ServerStopped />
    </div>
  );
}

/* ---------- limits ---------- */
const L_NOW = new Date(2026, 9, 22, 12, 0).getTime();
const L_MIN = 60_000;
const lw = (kind: LimitWindow['kind'], used: number, resetsIn: number | null): LimitWindow => ({
  kind,
  used,
  resets_at: resetsIn == null ? null : new Date(L_NOW + resetsIn * L_MIN).toISOString(),
});
const lm = (model: string, used: number, resetsIn: number | null): LimitWindow => ({ ...lw('seven_day_model', used, resetsIn), model });
const L_FRESH = new Date(L_NOW - 20_000).toISOString();
const LIMIT_STATES: Array<[string, LimitsResponse, boolean?]> = [
  ['обычно', { windows: [lw('five_hour', 34, 130), lw('seven_day', 12, 4500), lm('Fable', 6, 4500)], fetched_at: L_FRESH }],
  ['мало осталось', { windows: [lw('five_hour', 82, 47), lw('seven_day', 64, 3180)], fetched_at: L_FRESH }],
  ['исчерпан', { windows: [lw('five_hour', 100, 72), lw('seven_day', 93, 1140)], fetched_at: L_FRESH }],
  ['неделя модели', { windows: [lw('five_hour', 22, 180), lw('seven_day', 41, 5760), lm('Fable', 78, 5760)], fetched_at: L_FRESH }],
  ['окно не началось', { windows: [lw('five_hour', 0, null), lw('seven_day', 3, 9840)], fetched_at: L_FRESH }],
  ['не свежие', { windows: [lw('five_hour', 86, 40), lw('seven_day', 72, 2880)], fetched_at: new Date(L_NOW - 9 * L_MIN).toISOString(), problem: 'offline' }],
  ['сброс прошёл', { windows: [lw('five_hour', 95, -55), lw('seven_day', 47, 5760)], fetched_at: new Date(L_NOW - 70 * L_MIN).toISOString(), problem: 'expired' }],
  ['нет входа', { windows: [], fetched_at: null, problem: 'no-login' }],
  ['нет сервера', { windows: [lw('five_hour', 34, 130), lw('seven_day', 12, 4500)], fetched_at: new Date(L_NOW - 3 * L_MIN).toISOString() }, true],
];

function LimitsSheet() {
  return (
    <>
      {LIMIT_STATES.map(([label, limits, down]) => (
        <div className="sc-strip" key={label}>
          <span className="sc-label">{label}</span>
          <LimitsView limits={limits} down={!!down} now={L_NOW} />
        </div>
      ))}
      {/* the phone's header (T-057): the gauge alone, coloured from 70 % — normal, low, at the cap, old numbers */}
      <div className="sc-strip">
        <span className="sc-label">телефон</span>
        {[0, 1, 2, 5].map((i) => (
          <LimitsMiniView key={i} limits={LIMIT_STATES[i][1]} down={!!LIMIT_STATES[i][2]} now={L_NOW} />
        ))}
      </div>
      <div className="sc-floating">
        <LimitsView limits={LIMIT_STATES[1][1]} down={false} now={L_NOW} open />
        <LimitsView limits={LIMIT_STATES[2][1]} down={false} now={L_NOW} open />
        <LimitsView limits={LIMIT_STATES[6][1]} down={false} now={L_NOW} open />
      </div>
    </>
  );
}

/* ---------- other models: Codex and Antigravity (T-072, ui/design/other-models.md) ---------- */
const H_AT = new Date(L_NOW - 4 * L_MIN).toISOString();
const hInfo = (id: HelperId, state: HelperInfo['state'], extra: Partial<HelperInfo> = {}): HelperInfo => ({
  id,
  state,
  enabled: state !== 'missing' && state !== 'off',
  version: state === 'missing' ? '' : id === 'codex' ? '0.154.0' : '1.4.7',
  plan: '',
  account: '',
  checked_at: state === 'missing' || state === 'off' ? null : H_AT,
  ...extra,
});
const AG_MODELS = ['gemini-3.8-flash-high', 'gemini-3.1-pro-high', 'claude-opus-4-6-thinking', 'gpt-5.6-sol'];
const hw = (kind: 'five_hour' | 'seven_day', group: string, used: number, resetsIn: number) => ({ kind, group, used, resets_at: new Date(L_NOW + resetsIn * L_MIN).toISOString() });
const H_CODEX: HelperLimits = { id: 'codex', windows: [hw('five_hour', '', 55, 130), hw('seven_day', '', 9, 5940)], fetched_at: L_FRESH };
const H_AG: HelperLimits = { id: 'antigravity', windows: [hw('five_hour', 'Gemini', 12, 220), hw('five_hour', 'Claude и GPT', 34, 65), hw('seven_day', 'Claude и GPT', 41, 7200)], fetched_at: L_FRESH };
const H_CODEX_HIGH: HelperLimits = { id: 'codex', windows: [hw('five_hour', '', 82, 47), hw('seven_day', '', 64, 3180)], fetched_at: L_FRESH };
const H_CODEX_FULL: HelperLimits = { id: 'codex', windows: [hw('five_hour', '', 93, 20), hw('seven_day', '', 70, 3000)], fetched_at: L_FRESH };
const H_AG_OLD: HelperLimits = { ...H_AG, fetched_at: new Date(L_NOW - 47 * L_MIN).toISOString(), problem: 'stale-login' };
const H_LIMITS: HelperLimitsResponse = { helpers: [H_CODEX, H_AG] };
const H_PLANS = new Map<HelperId, string>([
  ['codex', 'plus'],
  ['antigravity', 'standard-tier'],
]);

/** The rows of «Второе мнение» as the app draws them, with fixed data. */
function helperSection(id: string, title: string, helpers: HelperInfo[], errors: Partial<Record<HelperId, string | null>> = {}): SettingsSection {
  return { id, title, Body: () => <HelperRows helpers={helpers} limits={H_LIMITS} now={L_NOW} errors={errors} onAction={() => {}} onModel={() => {}} /> };
}
const HELPER_SETTINGS: SettingsSection[] = [
  helperSection('none', 'Второе мнение · ничего не установлено', [hInfo('codex', 'missing'), hInfo('antigravity', 'missing')]),
  helperSection('off', 'Второе мнение · установлены, не подключены', [hInfo('codex', 'off'), hInfo('antigravity', 'checking', { enabled: true })]),
  helperSection('ready', 'Второе мнение · подключены', [
    hInfo('codex', 'ready', { plan: 'plus', account: 'owner@example.com' }),
    hInfo('antigravity', 'ready', { plan: 'standard-tier', models: AG_MODELS, model: null }),
  ]),
  helperSection('nologin', 'Второе мнение · нет входа', [hInfo('codex', 'no-login'), hInfo('antigravity', 'no-login')], { antigravity: 'вход не найден: agy не вошёл в аккаунт Google' }),
  helperSection('login', 'Второе мнение · вход Codex с другого устройства', [
    hInfo('codex', 'no-login', { login: { url: 'https://auth.openai.com/codex/device', code: 'K7QF-2M9D', expires_at: new Date(L_NOW + 15 * L_MIN).toISOString() } }),
    hInfo('antigravity', 'blocked'),
  ]),
  helperSection('apikey', 'Второе мнение · ключ API и сбой проверки', [hInfo('codex', 'api-key'), hInfo('antigravity', 'failed', { problem: 'agy не ответил за 10 с → проверь, что он запускается в терминале' })]),
];

function HelpersSheet() {
  return (
    <>
      <div className="sc-floating">
        {HELPER_SETTINGS.map((section) => (
          <div className="sc-modal" key={section.id}>
            <SettingsView sections={[section]} />
          </div>
        ))}
      </div>
      {/* the terminal bar: Claude's block, then the gauge of the connected models — no numbers, the colour of the fullest window */}
      <div className="sc-strip">
        <span className="sc-label">полоса терминалов</span>
        <div className="dock-group">
          <LimitsView limits={LIMIT_STATES[0][1]} down={false} now={L_NOW} />
          <HelperLimitsView list={[H_CODEX, H_AG]} plans={H_PLANS} down={false} now={L_NOW} />
        </div>
      </div>
      <div className="sc-strip">
        <span className="sc-label">значок: обычно · от 70 % · от 90 % · цифры не свежие</span>
        <HelperLimitsView list={[H_CODEX, H_AG]} plans={H_PLANS} down={false} now={L_NOW} />
        <HelperLimitsView list={[H_CODEX_HIGH, H_AG]} plans={H_PLANS} down={false} now={L_NOW} />
        <HelperLimitsView list={[H_CODEX_FULL]} plans={H_PLANS} down={false} now={L_NOW} />
        <HelperLimitsView list={[H_AG_OLD]} plans={H_PLANS} down={false} now={L_NOW} />
      </div>
      <div className="sc-floating">
        <HelperLimitsView list={[H_CODEX_HIGH, H_AG_OLD]} plans={H_PLANS} down={false} now={L_NOW} open />
        {/* the phone: the gauge of the header stays the leading agent's, every model shares the same section style inside the card */}
        <div className="menu-wrap limits">
          <LimitsCard limits={LIMIT_STATES[0][1]} down={false} now={L_NOW}>
            <HelperLimitsSections list={[H_CODEX, H_AG]} plans={H_PLANS} down={false} now={L_NOW} />
          </LimitsCard>
        </div>
      </div>
    </>
  );
}

/* ---------- the second opinion (T-072, ui/design/other-models.md §«Второе мнение») ---------- */
const rAt = (min: number) => new Date(L_NOW + min * L_MIN).toISOString();
const R_COUNTS_C = { blocker: 0, major: 1, minor: 3, nit: 1 };
const R_COUNTS_A = { blocker: 0, major: 1, minor: 2, nit: 0 };
const rRun = (extra: Partial<ReviewRun>): ReviewRun => ({
  task: 'T-042',
  status: 'ok',
  round: 1,
  kind: 'code',
  started: rAt(-14),
  ended: rAt(-2),
  snapshot: '',
  base: '',
  helpers: [
    { id: 'codex', status: 'ok', started: rAt(-14), ended: rAt(-6), counts: R_COUNTS_C },
    { id: 'antigravity', status: 'ok', started: rAt(-14), ended: rAt(-2), counts: R_COUNTS_A },
  ],
  ...extra,
});
const REVIEW_SAMPLES: Array<[string, ReviewRun, boolean]> = [
  ['смотрят', rRun({ status: 'running', ended: undefined, helpers: [{ id: 'codex', status: 'running', started: rAt(-3) }, { id: 'antigravity', status: 'running', started: rAt(-2) }] }), true],
  [
    'одна модель упала — вторая смотрит',
    rRun({ status: 'running', ended: undefined, helpers: [{ id: 'codex', status: 'failed', reason: 'не выполнен вход → войди и нажми «Проверить снова» в настройках' }, { id: 'antigravity', status: 'running', started: rAt(-2) }] }),
    true,
  ],
  ['ответили, сессии нет — «Разобрать»', rRun({}), false],
  ['ответили — разбирает Claude', rRun({ delivered: rAt(-2) }), true],
  ['модель меняла файлы', rRun({ delivered: rAt(-2), helpers: [{ id: 'codex', status: 'ok', touched: true, counts: { blocker: 0, major: 2, minor: 1, nit: 0 } }, { id: 'antigravity', status: 'ok', counts: R_COUNTS_A }] }), true],
  ['вердикт Claude', rRun({ delivered: rAt(-2), outcome: { accepted: 3, rejected: 1, at: rAt(0), summary: 'поправил обработку пустого ответа и тест; одно отклонено — код уже это проверяет' } }), true],
  ['ответа нет', rRun({ status: 'failed', helpers: [{ id: 'codex', status: 'failed', reason: 'не ответил за 20 мин' }, { id: 'antigravity', status: 'failed', reason: 'нет связи с Google' }] }), true],
  ['остановлено', rRun({ status: 'stopped', reason: 'остановлено с доски', helpers: [{ id: 'codex', status: 'stopped' }, { id: 'antigravity', status: 'stopped' }] }), true],
  // T-203: pressed while Claude works — it starts when Claude offers to close the task
  ['после работы Claude', rRun({ status: 'queued', ended: undefined, snapshot: '', base: '', helpers: [{ id: 'codex', status: 'waiting' }, { id: 'antigravity', status: 'waiting' }] }), true],
];

/** The bottom of the panel of a task in work as the app draws it: the button rows and the line of the review. */
function ReviewActions({ run, live, label }: { run: ReviewRun | null; live: boolean; label: string }) {
  const going = run?.status === 'running';
  return (
    <div className="sc-col">
      <span className="sc-label">{label}</span>
      <div className="sc-actions">
        <div className="panel-actions with-review">
          <button className="btn lg primary">
            <I.IcTerminal /> Показать сессию
          </button>
          {going ? (
            <button className="btn lg review-btn">
              <I.IcStop size={16} /> Остановить
            </button>
          ) : (
            <button className="btn lg review-btn">
              <I.IcReview size={16} /> {REVIEW_LABEL}
            </button>
          )}
          <button className="btn lg">
            <I.IcCheck size={16} /> Готово
          </button>
          {run && <ReviewLine run={run} live={live} now={L_NOW} onAnalyze={() => {}} />}
        </div>
      </div>
    </div>
  );
}

function ReviewSheet() {
  const answered = REVIEW_SAMPLES[3][1];
  return (
    <>
      <div className="sc-floating">
        <ReviewActions run={null} live label="подключена хотя бы одна модель: «Второе мнение» рядом с «Готово»" />
        {REVIEW_SAMPLES.map(([label, run, live]) => (
          <ReviewActions key={label} run={run} live={live} label={label} />
        ))}
      </div>
      {/* the card: a mark while the models look, and while their answers wait for «Разобрать» */}
      <div className="sc-strip">
        <span className="sc-label">карточка</span>
        <span className="mono">T-042</span>
        <span className="chip accent" title={reviewLine(REVIEW_SAMPLES[0][1], 'running', L_NOW)}>
          второе мнение…
        </span>
        <span className="chip warn" title={reviewLine(REVIEW_SAMPLES[2][1], reviewPhase(REVIEW_SAMPLES[2][1], false), L_NOW)}>
          замечания ждут
        </span>
      </div>
      {/* over the chat's field: the chip as «Агенты», a click lists the models */}
      <div className="sc-floating">
        <div className="sc-col">
          <span className="sc-label">над полем чата</span>
          <div className="cmp sc-cmp">
            <div className="sc-cmp-field">Сообщение для Claude</div>
            <div className="cmp-tools">
              <span className="cmp-chip">
                <span className="cmp-model">Opus 5.5</span>
                <I.IcChevronDown size={16} />
              </span>
              <span className="cmp-chip agents review live">
                <I.IcSpinner size={14} className="spin" />
                <span className="cmp-long">{reviewChipText(REVIEW_SAMPLES[0][1], L_NOW).long}</span>
              </span>
              <span className="cmp-chip agents review">
                <I.IcReview size={16} />
                <span className="cmp-long">{reviewChipText(answered, L_NOW).long}</span>
              </span>
            </div>
          </div>
        </div>
        <div className="menu-wrap sc-review-menu">
          <ReviewMenu run={REVIEW_SAMPLES[1][1]} live now={L_NOW} onStop={() => {}} />
        </div>
        <div className="menu-wrap sc-review-menu">
          <ReviewMenu run={REVIEW_SAMPLES[4][1]} live now={L_NOW} />
        </div>
      </div>
    </>
  );
}

/* ---------- settings window: empty, with sample rows (only here, not in the app) and the stepped slider ---------- */
/** The slider as in «Глубина размышлений», but on local state: it can be dragged here without a server. */
function SliderSample({ initial, disabled = false }: { initial: EffortLevel | null; disabled?: boolean }) {
  const [value, setValue] = useState<EffortLevel | null>(initial);
  return <StepSlider steps={EFFORT_STEPS} value={value} onChange={setValue} label="Глубина размышлений" disabled={disabled} />;
}
function SliderRows() {
  return (
    <>
      <SettingRow label="Глубина размышлений" wide>
        <SliderSample initial="high" />
      </SettingRow>
      <SettingRow label="Ничего не выбрано" hint="ни ручки, ни заливки до первого щелчка или клавиши" wide>
        <SliderSample initial={null} />
      </SettingRow>
      <SettingRow label="Недоступен" hint="настройки ещё не прочитаны или не прочитались" wide>
        <SliderSample initial="max" disabled />
      </SettingRow>
    </>
  );
}
const SLIDER_SETTINGS: SettingsSection[] = [{ id: 'slider', title: 'Сессии Claude', Body: SliderRows }];

function SampleRows() {
  const [on, setOn] = useState(true);
  return (
    <>
      <SettingRow label="Пример настройки" hint="одна строка о том, что она меняет" className="has-switch" onToggle={() => setOn((v) => !v)}>
        <Switch checked={on} label="Пример настройки" onChange={setOn} />
      </SettingRow>
      <SettingRow label="Выбор из трёх" hint="длинная подсказка переносится на следующую строку, а выбор остаётся справа, пока ему хватает места">
        <div className="seg" role="radiogroup" aria-label="Выбор из трёх">
          <button role="radio" aria-checked="false">
            меньше
          </button>
          <button className="on" role="radio" aria-checked="true">
            как сейчас
          </button>
          <button role="radio" aria-checked="false">
            больше
          </button>
        </div>
      </SettingRow>
      <SettingRow label="Выбор из пяти" hint="широкому выбору места рядом не хватает — он встаёт под текст">
        <div className="seg" role="radiogroup" aria-label="Выбор из пяти">
          {['очень мало', 'мало', 'средне', 'много', 'очень много'].map((v) => (
            <button key={v} className={v === 'много' ? 'on' : undefined} role="radio" aria-checked={v === 'много'}>
              {v}
            </button>
          ))}
        </div>
      </SettingRow>
    </>
  );
}
const SAMPLE_SETTINGS: SettingsSection[] = [{ id: 'sample', title: 'Раздел', Body: SampleRows }];

/** A part of Claude Code's real list (2.1.309, fixtures/models-response.json): aliases, a model without effort, one without «очень высокая». */
const ALL_LEVELS = [...EFFORT_LEVELS];
const SAMPLE_MODELS: ModelsResponse = {
  fetched_at: '2026-10-23T02:00:00.000Z',
  models: [
    { value: 'default', name: 'Default (recommended)', resolved: 'claude-opus-5-5', efforts: ALL_LEVELS },
    { value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ALL_LEVELS },
    { value: 'fable', name: 'Fable 5.1', resolved: 'claude-fable-5-1', efforts: ALL_LEVELS },
    { value: 'sonnet', name: 'Sonnet 5.5', resolved: 'claude-sonnet-5-5', efforts: ALL_LEVELS },
    { value: 'haiku', name: 'Haiku 5.5', resolved: 'claude-haiku-5-5', efforts: ALL_LEVELS },
    { value: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5', resolved: 'claude-haiku-4-5-20251001', efforts: [] },
    { value: 'claude-opus-4-6', name: 'Opus 4.6', resolved: 'claude-opus-4-6', efforts: ['low', 'medium', 'high', 'max'] },
    { value: 'claude-sonnet-4-6', name: 'Sonnet 4.6', resolved: 'claude-sonnet-4-6', efforts: ['low', 'medium', 'high', 'max'] },
  ],
};
const NO_MODELS: ModelsResponse = { models: [], fetched_at: null, problem: 'no-claude' };

/** The person's profiles of the samples (T-211): the lists of «Модель» show them before Claude Code's models. */
const SAMPLE_PROFILES: ModelProfile[] = [
  { id: 'a1b2c3d4', name: 'Opus строгий', model: 'opus', prompt: 'Отвечай прямо.', level: 'high' },
  { id: 'e5f6a7b8', name: 'Быстрый Sonnet', model: 'sonnet', prompt: '' },
];
const SAMPLE_BOARD: BoardSettings = {
  chat_effort: null,
  link_model: null,
  link_effort: null,
  link_profile: null,
  chat_model: null,
  chat_profile: null,
  limit_sleep: false,
  idle_sleep: true,
  idle_sleep_minutes: 240,
  draft_sync: false,
  chat_loose: false,
  claude_notify: true,
  answer_style: 'sut',
  chat_agent: 'claude',
  codex_model: null,
  codex_profile: null,
  codex_effort: null,
  codex_provider: null,
  link_agent: null,
  link_codex_model: null,
  link_codex_profile: null,
  link_codex_effort: null,
  agy_model: null,
  agy_profile: null,
  agy_effort: null,
  agy_provider: null,
  link_agy_model: null,
  link_agy_profile: null,
  link_agy_effort: null,
  task_agent: null,
  analysis_agent: null,
  project_chat_agent: null,
  loose_chat_agent: null,
  limits_dynamic: true,
  limits_agent: null,
  discord_presence: false,
  discord_app_id: null,
  discord_project_whitelist: [],
  discord_games_extra: [],
  discord_games_ignore: [],
};
/** A choice of the samples' «Модель» (`pickKey`) as the settings keep it: a model clears the profile and back. */
function pickUpdate(key: string, which: 'link' | 'chat'): SettingsUpdate {
  const p = parsePickKey(key);
  const [model, profile] = which === 'link' ? (['link_model', 'link_profile'] as const) : (['chat_model', 'chat_profile'] as const);
  if (!p) return { [model]: null, [profile]: null };
  return 'profile' in p ? { [profile]: p.profile, [model]: null } : { [model]: p.model, [profile]: null };
}

/** «Названия и связи» on local state: the list and the slider work here without a server. */
function LinkAiSample({ model = null, profile = null, models = SAMPLE_MODELS }: { model?: string | null; profile?: string | null; models?: ModelsResponse }) {
  const [s, setS] = useState<SettingsResponse>({
    settings: { ...SAMPLE_BOARD, link_model: model, link_profile: profile },
    inherited_effort: 'max',
    link_inherited: { model: 'opus', effort: 'medium' },
  });
  const set = (u: SettingsUpdate) => setS((p) => ({ ...p, settings: { ...p.settings, ...u } }));
  return <LinkAiRows settings={s} settingsError={null} models={models} modelsError={null} profiles={SAMPLE_PROFILES} providers={[]} onModel={(k) => set(pickUpdate(k, 'link'))} onEffort={(l) => set({ link_effort: l })} />;
}

/** «Сессии Claude» → «Модель» on local state (T-211). */
function ChatModelSample({ profile = null }: { profile?: string | null }) {
  const [s, setS] = useState<SettingsResponse>({ settings: { ...SAMPLE_BOARD, chat_profile: profile }, inherited_effort: 'max', link_inherited: { model: 'opus', effort: 'medium' } });
  const set = (u: SettingsUpdate) => setS((p) => ({ ...p, settings: { ...p.settings, ...u } }));
  return <ChatModelRow settings={s} problem={null} models={SAMPLE_MODELS} modelsError={null} profiles={SAMPLE_PROFILES} providers={[]} onChange={(k) => set(pickUpdate(k, 'chat'))} />;
}
const WINDOW_SETTINGS: SettingsSection[] = [
  { id: 'claude', title: 'Сессии Claude', Body: () => <><ChatModelSample /><SettingRow label="Глубина размышлений" wide><SliderSample initial="high" /></SettingRow></> },
  { id: 'link', title: 'Названия и связи', Body: () => <LinkAiSample /> },
];
/** Codex's list of the samples (T-229): the names and levels as `model/list` gives them, made up. */
const SAMPLE_CODEX: CodexModelsResponse = {
  fetched_at: '2026-11-18T09:00:00Z',
  models: [
    { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: 'Frontier agentic coding model.', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'medium', is_default: true },
    { value: 'gpt-6-astra-mini', name: 'GPT-6-Astra-Mini', description: 'Smaller, faster.', efforts: ['minimal', 'low', 'medium', 'high'], default_effort: 'medium', is_default: false },
    { value: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', description: 'Previous flagship.', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'high', is_default: false },
    // a model of a QED provider (T-231): its levels are the provider's, its group — the provider's name
    { value: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash', description: '', efforts: ['max'], default_effort: 'max', is_default: false, provider: 'f7a238d9', provider_name: 'OpenRouter' },
  ],
};
const NO_CODEX: CodexModelsResponse = { models: [], fetched_at: null, problem: 'no-login' };

/** «Сессии» → «Основной агент» on local state (T-229). */
function AgentSample({ initial = 'claude' }: { initial?: AgentKind }) {
  const [agent, setAgent] = useState<AgentKind>(initial);
  return <AgentRow value={agent} problem={null} onChange={setAgent} />;
}

/** «Сессии» → «Codex» on local state (T-229): the list, «Как решит Codex», the levels of the chosen model. */
function CodexSample({ model = null, provider = null, effort = null, models = SAMPLE_CODEX }: { model?: string | null; provider?: string | null; effort?: BoardSettings['codex_effort']; models?: CodexModelsResponse }) {
  const [s, setS] = useState<SettingsResponse>({ settings: { ...SAMPLE_BOARD, chat_agent: 'codex', codex_model: model, codex_provider: provider, codex_effort: effort }, inherited_effort: 'max', link_inherited: { model: 'opus', effort: 'medium' } });
  const set = (u: SettingsUpdate) => setS((p) => ({ ...p, settings: { ...p.settings, ...u } }));
  const pick = (k: string) => {
    const c = parseCodexPick(k);
    set({ codex_model: c.model, codex_provider: c.provider });
  };
  return <CodexRows settings={s} problem={null} models={models} modelsError={null} onModel={pick} onEffort={(l) => set({ codex_effort: l })} />;
}
const CODEX_STATES: SettingsSection[] = [
  { id: 'agent', Body: () => <AgentSample initial="codex" /> },
  { id: 'codex', title: 'Codex', Body: () => <CodexSample /> },
  { id: 'codex-chosen', title: 'Codex — модель и глубина выбраны', Body: () => <CodexSample model="gpt-6-astra-mini" effort="high" /> },
  { id: 'codex-lacking', title: 'Codex — у модели нет выбранной глубины', Body: () => <CodexSample model="gpt-6-astra-mini" effort="ultra" /> },
  { id: 'codex-many', title: 'Codex — восемь уровней', Body: () => <CodexSample model="gpt-5.6-sol" effort="xhigh" /> },
  { id: 'codex-provider', title: 'Codex — модель провайдера', Body: () => <CodexSample model="deepseek/deepseek-v4.1-flash-1017" provider="f7a238d9" effort="max" /> },
  { id: 'codex-none', title: 'Codex — нет входа', Body: () => <CodexSample models={NO_CODEX} /> },
];
const LINK_STATES: SettingsSection[] = [
  { id: 'no-effort', title: 'Модель без глубины', Body: () => <LinkAiSample model="claude-haiku-4-5-20251001" /> },
  { id: 'no-list', title: 'Список моделей не получен', Body: () => <LinkAiSample models={NO_MODELS} /> },
  { id: 'profile', title: 'Профиль со своими инструкциями', Body: () => <LinkAiSample profile="a1b2c3d4" /> },
  { id: 'gone', title: 'Профиль удалён', Body: () => <LinkAiSample profile="ffffffff" /> },
];
/** «Сервер QED» (ui/design/app-window.md): as it stands, while the stop is on its way, refused by a server older than the board */
const SERVER_STATES: SettingsSection[] = [
  { id: 'server', title: 'Сервер QED', Body: () => <ServerRows phase="idle" refused={null} onStop={() => {}} /> },
  { id: 'server-stopping', title: 'Запрос ушёл', Body: () => <ServerRows phase="stopping" refused={null} onStop={() => {}} /> },
  { id: 'server-refused', title: 'Сервер отказал', Body: () => <ServerRows phase="idle" refused={OLD_SERVER_STOP} onStop={() => {}} /> },
];

/* ---------- the window as a column of themes (T-188, T-385, ui/design/settings.md): the app's own `ThemesView` on local state ---------- */
const THEME_SCOPES: Record<SettingsScope, string> = { app: 'Для всех проектов', local: 'Этот компьютер', project: 'Проект «qed»' };

function ThemeClaudeRows() {
  return (
    <>
      <AgentSample />
      <ChatModelSample profile="e5f6a7b8" />
      <SettingRow label="Глубина размышлений" wide>
        <SliderSample initial="xhigh" />
      </SettingRow>
      <LimitSleepSample />
    </>
  );
}
function ThemeViewRows() {
  const [graph, setGraph] = useState(true);
  const [place, setPlace] = useState<DockPlace>('bottom');
  const [board, setBoard] = useState(false);
  const [sound, setSound] = useState(true);
  return (
    <>
      <DockPlaceRow place={place} onChange={setPlace} />
      <BoardOnSwitchRow on={board} onChange={setBoard} />
      <GraphRow on={graph} onChange={setGraph} />
      <SoundRow on={sound} onChange={setSound} />
    </>
  );
}
/** «Устройства» as the PC draws it once set up: the address folded into one line. */
function ThemeDeviceRows() {
  const [open, setOpen] = useState(false);
  const head = (state: 'ok' | 'warn', text: string) => (
    <span className="remote-head">
      <StateDot state={state} />
      {text}
    </span>
  );
  return (
    <>
      <SettingRow label={head('ok', 'Работает')} hint="qed.example.com">
        <button className="btn primary">Привязать устройство</button>
      </SettingRow>
      <SettingRow label={head('ok', 'Android · Chrome')} hint="на связи · уведомления · привязано 25.10">
        <button className="btn sm danger framed">Отозвать</button>
      </SettingRow>
      <SettingRow label={head('ok', 'Адрес и сертификат')} hint="Все 5 проверок пройдены.">
        <button className="btn sm" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Подробнее'}
          {open ? <I.IcChevronUp size={16} /> : <I.IcChevronDown size={16} />}
        </button>
      </SettingRow>
      {open && (
        <div className="set-sub">
          {['Канал до VPS', 'Адрес', 'Сертификат', 'Защита адреса', 'Вход снаружи'].map((c) => (
            <SettingRow key={c} label={head('ok', c)} hint="В порядке" />
          ))}
          <SettingRow label="Сертификат" hint="Действует до 21.01, продлится сам">
            <button className="btn sm">Получить сейчас</button>
          </SettingRow>
        </div>
      )}
    </>
  );
}
const SAMPLE_THEMES: SettingsTheme[] = [
  {
    id: 'agents',
    title: 'Агенты и модели',
    icon: I.IcTerminal,
    scope: 'app',
    sections: [
      { id: 'claude', title: 'Claude Code', Body: ThemeClaudeRows },
      { id: 'codex', title: 'Codex', Body: () => <CodexSample /> },
    ],
  },
  {
    id: 'providers',
    title: 'Провайдеры и профили',
    icon: I.IcModels,
    scope: 'app',
    sections: [
      {
        id: 'providers',
        title: 'Провайдеры',
        Body: () => (
          <>
            <SettingRow label="OpenRouter" hint="openrouter.ai/api · 4 модели">
              <button className="btn sm">Открыть</button>
            </SettingRow>
            <SettingRow label="Новый провайдер">
              <button className="btn">Добавить</button>
            </SettingRow>
          </>
        ),
      },
      {
        id: 'profiles',
        title: 'Профили',
        Body: () => (
          <>
            <SettingRow label="Opus 4.8 без ограничений" hint="Opus 4.8">
              <button className="btn sm">Изменить</button>
              <button className="btn sm danger framed">Удалить</button>
            </SettingRow>
            <SettingRow label="Новый профиль">
              <button className="btn">Добавить</button>
            </SettingRow>
          </>
        ),
      },
    ],
  },
  { id: 'chats', title: 'Чаты и лимиты', icon: I.IcChat, scope: 'app', sections: [{ id: 'link', Body: () => <LinkAiSample /> }] },
  {
    id: 'review',
    title: 'Второе мнение',
    icon: I.IcReview,
    scope: 'app',
    sections: [
      {
        id: 'helpers',
        Body: () => <HelperRows helpers={[hInfo('codex', 'ready', { plan: 'plus', account: 'owner@example.com' }), hInfo('antigravity', 'off')]} limits={H_LIMITS} now={L_NOW} onAction={() => {}} onModel={() => {}} />,
      },
    ],
  },
  { id: 'devices', title: 'Устройства', icon: I.IcDevices, scope: 'app', sections: [{ id: 'devices', Body: ThemeDeviceRows }] },
  {
    id: 'network',
    title: 'Сервер и сеть',
    icon: I.IcGlobe,
    scope: 'app',
    sections: [
      {
        id: 'network',
        Body: () => (
          <>
            <SettingRow label="Прокси" hint="Не задан">
              <button className="btn sm">Проверить</button>
              <button className="btn sm">Добавить</button>
            </SettingRow>
            <ServerRows phase="idle" refused={null} onStop={() => {}} />
          </>
        ),
      },
    ],
  },
  { id: 'view', title: 'Внешний вид и звук', icon: I.IcPalette, scope: 'local', sections: [{ id: 'view', Body: ThemeViewRows }] },
  {
    id: 'release',
    title: 'Выкладка',
    icon: I.IcRelease,
    scope: 'project',
    sections: [
      {
        id: 'release',
        Body: () => (
          <SettingRow label="Выкладка" hint="Сборка, тесты, установка.">
            <button className="btn">Изменить</button>
          </SettingRow>
        ),
      },
    ],
  },
];

function ThemesSample({ narrow, initial }: { narrow: boolean; initial: string | null }) {
  const [current, setCurrent] = useState<string | null>(initial);
  return (
    <div className={`sc-modal ${narrow ? 'sc-themes-phone' : 'sc-themes'}`}>
      <ThemesView themes={SAMPLE_THEMES} scopeTitles={THEME_SCOPES} current={current} narrow={narrow} onSelect={setCurrent} />
    </div>
  );
}

function SettingsThemesSheet() {
  return (
    <div className="sc-floating">
      <ThemesSample narrow={false} initial="agents" />
      <ThemesSample narrow={false} initial="devices" />
      <ThemesSample narrow initial={null} />
      <ThemesSample narrow initial="view" />
    </div>
  );
}

function SettingsSheet() {
  return (
    <div className="sc-floating">
      <div className="sc-modal">
        <SettingsView sections={[]} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={SAMPLE_SETTINGS} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={SLIDER_SETTINGS} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={WINDOW_SETTINGS} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={LINK_STATES} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={CODEX_STATES} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={SERVER_STATES} />
      </div>
    </div>
  );
}

/* ---------- the sleep at the limit (ui/design/limit-sleep.md, T-101) ---------- */
const SLEEP_NOW = new Date(2026, 9, 30, 16, 10).getTime();
const SLEEP_5H = new Date(2026, 9, 30, 18, 20).toISOString();
const SLEEP_WEEK = new Date(2026, 10, 2, 10, 0).toISOString();
const SLEEP_ONE = { since: new Date(SLEEP_NOW).toISOString(), until: SLEEP_5H, windows: [{ kind: 'five_hour' as const, used: 99.6, resets_at: SLEEP_5H }] };
/** adaptive threshold sleep under parallel load (T-273) */
const SLEEP_ADAPTIVE = {
  since: new Date(SLEEP_NOW).toISOString(),
  until: SLEEP_5H,
  windows: [{ kind: 'five_hour' as const, used: 95.3, resets_at: SLEEP_5H }],
  threshold: { at: 95, sessions: 6, subagents: 2, burn_per_min: 2.3 },
};
/** the sleep of the sessions on Codex at Codex's own limit (T-232) */
const SLEEP_CODEX = { since: new Date(SLEEP_NOW).toISOString(), until: SLEEP_5H, windows: [{ kind: 'five_hour' as const, used: 100, resets_at: SLEEP_5H }], agent: 'codex' as const };
const SLEEP_AGY = { ...SLEEP_CODEX, agent: 'antigravity' as const };
const SLEEP_BOTH = {
  since: new Date(SLEEP_NOW).toISOString(),
  until: SLEEP_WEEK,
  windows: [
    { kind: 'five_hour' as const, used: 100, resets_at: SLEEP_5H },
    { kind: 'seven_day' as const, used: 99.2, resets_at: SLEEP_WEEK },
  ],
};
const SLEEP_LIMITS = { windows: [{ kind: 'five_hour' as const, used: 99.6, resets_at: SLEEP_5H }, { kind: 'seven_day' as const, used: 61, resets_at: SLEEP_WEEK }], fetched_at: new Date(SLEEP_NOW).toISOString() };

function LimitSleepSample() {
  const [on, setOn] = useState(false);
  return <LimitSleepRow on={on} problem={null} onChange={setOn} />;
}

function LimitSleepSheet() {
  return (
    <div className="sc-floating">
      <div className="sc-modal limit-sleep">
        <LimitSleepView sleep={SLEEP_ONE} now={SLEEP_NOW} onWake={() => {}} />
      </div>
      <div className="sc-modal limit-sleep">
        <LimitSleepView sleep={SLEEP_ADAPTIVE} now={SLEEP_NOW} onWake={() => {}} />
      </div>
      <div className="sc-modal limit-sleep">
        <LimitSleepView sleep={SLEEP_BOTH} now={SLEEP_NOW} onWake={() => {}} />
      </div>
      <div className="sc-modal limit-sleep">
        <LimitSleepView sleep={SLEEP_CODEX} now={SLEEP_NOW} onWake={() => {}} />
      </div>
      <div className="sc-modal limit-sleep">
        <LimitSleepView sleep={SLEEP_AGY} now={SLEEP_NOW} onWake={() => {}} />
      </div>
      <div className="menu-wrap limits">
        <LimitsCard limits={SLEEP_LIMITS} down={false} now={SLEEP_NOW} sleep={SLEEP_ONE} onWake={async () => {}} otherSleeps={[{ sleep: SLEEP_CODEX, onWake: async () => {} }, { sleep: SLEEP_AGY, onWake: async () => {} }]} />
      </div>
      <div className="sc-modal">
        <SettingsView sections={[{ id: 'claude', title: 'Сессии Claude', Body: LimitSleepSample }]} />
      </div>
    </div>
  );
}

/* ---------- the edit window of a task in the queue (ui/design/task-edit.md) ---------- */
const EDIT_TITLE = 'Редактировать задачи в очереди: дописать или изменить';
const EDIT_BEFORE = 'Добавить возможность редактировать уже созданные задачи, которые находятся в очереди.';
const EDIT_AFTER = `${EDIT_BEFORE}\n\nУ задачи в очереди — «…» → «Редактировать»: переписать текст, и задача снова проходит поиск связей.\n\n### Почему\n- пояснения приходят позже, чем задача попала в очередь\n- связи могут стать меньше или больше, название — точнее`;

/** The window as the app draws it, on local state: the text can be typed here without a server. */
function EditSample({ initial, refused = null, note = null, canSave }: { initial: string; refused?: string[] | null; note?: string | null; canSave: boolean }) {
  const [text, setText] = useState(initial);
  return (
    <div className="sc-modal">
      <EditTaskView id="T-020" title={EDIT_TITLE} text={text} onText={setText} refused={refused} note={note} canSave={canSave} saving={false} who="Claude" />
    </div>
  );
}

function EditSheet() {
  return (
    <>
      <div className="sc-floating">
        <MenuSample
          label="«…» карточки: реализация в очереди"
          items={[
            { icon: <I.IcSwap />, text: kindSwitch('task').label, sub: kindSwitch('task').sub },
            { icon: <I.IcEdit />, text: EDIT_LABEL, sub: editSub('Claude'), hover: true },
          ]}
        />
        <MenuSample
          label="«…» карточки: пока ищутся связи"
          items={[
            { icon: <I.IcSwap />, text: kindSwitch('task').label, sub: kindSwitch('task').sub },
            { icon: <I.IcEdit />, text: EDIT_LABEL, sub: EDIT_SUB_LINKING, disabled: true },
          ]}
        />
        <MenuSample
          label="⋮ панели: задача в очереди"
          items={[
            { icon: <I.IcEdit />, text: EDIT_LABEL, sub: editSub('Claude'), hover: true },
            { icon: <I.IcSwap />, text: kindSwitch('task').label, sub: kindSwitch('task').sub },
            { icon: <I.IcDrop />, text: 'Отменить задачу', danger: true },
          ]}
        />
      </div>
      <div className="sc-floating">
        <div className="sc-col">
          <span className="sc-label">текст изменён — «Сохранить» доступна (Ctrl+Enter)</span>
          <EditSample initial={EDIT_AFTER} canSave />
        </div>
        <div className="sc-col">
          <span className="sc-label">текст как был — сохранять нечего, клик мимо окна закрывает его</span>
          <EditSample initial={EDIT_BEFORE} canSave={false} />
        </div>
        <div className="sc-col">
          <span className="sc-label">сервер отказал — строки как есть, текст остаётся</span>
          <EditSample
            initial={`${EDIT_BEFORE}\n\n## Почему\nпояснения приходят позже`}
            refused={['строка «## Почему»: заголовок уровня 1–2 разобьёт карточку на секции — используй ### или список']}
            canSave
          />
        </div>
        <div className="sc-col">
          <span className="sc-label">поиск связей идёт (другая доска сохранила текст) — сохранить нельзя</span>
          <EditSample initial={EDIT_AFTER} note={editBlockLine('linking')} canSave={false} />
        </div>
      </div>
    </>
  );
}

const SECTIONS: Section[] = [
  {
    id: 'icons',
    title: 'Иконки',
    note: `${plural(ICON_NAMES.length, ['иконка', 'иконки', 'иконок'])} и порядок колонки (4 вида) на сетке 20, stroke 1.75 · 8 индикаторов на сетке 12 · слева 20 px, справа 16 px`,
    body: <IconsSheet />,
  },
  { id: 'type', title: 'Типографика и токены', note: 'ничего меньше 13 px · радиусы 8/10/12/16 · край — объём: поднятое, утопленное, плавающее', body: <TypeSheet /> },
  { id: 'controls', title: 'Кнопки и поля', note: 'кнопка 36 · поле 40 · строка задачи 44 · фокус 2 px', body: <Controls /> },
  { id: 'chips', title: 'Чипы, бейджи, kbd', note: 'тег 24 · статус 28 · текст 13/500', body: <Chips /> },
  { id: 'board', title: 'Доска', note: 'карточка: отступ 14/16, заголовок 15/600, мета 13, радиус 12 · hover = ступень + подъём 1 px · выбранная = двойная линия акцента', body: <BoardSheet /> },
  { id: 'order', title: 'Порядок карточек в колонке', note: 'кнопка 32 в конце заголовка колонки · часы — время изменения, # — номер; стрелка вниз — сначала новые или большие · меню 224: две группы, пункты 44', body: <OrderSheet /> },
  { id: 'panel', title: 'Панель задачи', note: 'шапка 56 · заголовок 17/600 · строки связей и записей 44 · действия 40', body: <PanelSheet /> },
  { id: 'kind', title: 'Вид задачи и «Опирается на»', note: 'анализ — слово в рамке 24 (в шапке панели 28), реализация — без пометки · «…» у очереди и работы · «убрать» 32 рядом со строкой', body: <KindSheet /> },
  { id: 'dock', title: 'Док терминалов', note: 'полоса 40 · таб 40 · моно 14 / 1.45', body: <DockSheet /> },
  { id: 'limits', title: 'Лимиты Claude', note: 'кнопка 32 справа в полосе терминалов · < 70 % нейтрально, 70–89 янтарь, ≥ 90 красный · карточка 360', body: <LimitsSheet /> },
  { id: 'limit-sleep', title: 'Сон у лимита', note: 'окно 480, шапка 56 · что кончилось 15/600 --err · строка карточки err-dim · тихий тумблер', body: <LimitSleepSheet /> },
  {
    id: 'floating',
    title: 'Меню и уведомления',
    note: 'меню: bg-float + блик кромки, тёмное кольцо и тень, пункт 44 · уведомление: ступень светлее, знак уровня, заголовок и тело · радиус 12',
    body: <Floating />,
  },
  {
    id: 'settings-themes',
    title: 'Окно настроек: колонка тем',
    note: 'окно 920 × до 720 · колонка 252: группы 13/600 fg-2, тема 36, выбранная — плашка сегмента · заголовок темы 17/600 · телефон: список тем строками 44, тема поверх со стрелкой «назад»',
    body: <SettingsThemesSheet />,
  },
  { id: 'settings', title: 'Строки настроек', note: 'кнопка 36 в конце шапки · радиус 16, шапка 56 · строка от 44 · ползунок: дорожка 4, ручка 16, деления 4, подписи 13 · выбор из списка 36', body: <SettingsSheet /> },
  {
    id: 'providers',
    title: 'Провайдеры моделей',
    note: 'строка провайдера: название 14/500, адрес и формат 13 · открытый — строки на ступень правее, подписи групп 13/600 · модель: строка на группу полей, кнопки 32 под текстом · «из документации» — точка янтаря',
    body: <ProvidersSheet />,
  },
  {
    id: 'helpers',
    title: 'Другие модели',
    note: 'строка модели: название 14/500 и состояние 13 с точкой · что делать — 13 fg-1, кнопки 32 под текстом · значок 32 справа от лимитов Claude, цвет — худшее свежее окно · карточка 360, раздел на модель',
    body: <HelpersSheet />,
  },
  {
    id: 'review',
    title: 'Второе мнение',
    note: 'рядом с «Готово»: основное действие — первой строкой, «Второе мнение» и «Готово» делят вторую · строка хода 13 под кнопками · пометка карточки 24 · кнопка над полем чата как «Агенты»',
    body: <ReviewSheet />,
  },
  { id: 'edit', title: 'Правка задачи в очереди', note: '«Редактировать» в «…» карточки и ⋮ панели · окно 640 как у настроек · поле от 8 строк, растёт с текстом · низ окна 64: подсказка, «Отмена», «Сохранить»', body: <EditSheet /> },
  { id: 'empty', title: 'Экран без проекта', note: 'бокс 520, радиус 16', body: <EmptySheet /> },
  { id: 'stopped', title: 'Сервер QED выключен', note: 'тот же бокс 520 вместо доски, пока сервер не запустят снова', body: <StoppedSheet /> },
  { id: 'chat', title: 'Чат сессии', note: 'колонка 760 · Golos Text 430 · текст Claude 15/1.6 · тёплая плашка сообщения человека справа · вызовы 32 · агенты карточкой и списком · вопрос и план с полосой внимания · поле 16 радиус · ?chat=<сценарий> — на весь экран', body: <ChatSheet /> },
];

export function Showcase() {
  const list = only ? SECTIONS.filter((s) => s.id === only) : SECTIONS;
  return (
    <div className="sc">
      {!only && (
        <div className="sc-head">
          <h1>QED · дизайн-система v2</h1>
          <nav className="nav">
            {SECTIONS.map((s) => (
              <a key={s.id} href={`#${s.id}`}>
                {s.title}
              </a>
            ))}
          </nav>
        </div>
      )}
      {list.map((s) => (
        <Sec key={s.id} s={s} />
      ))}
      {!only && (
        <section className="sc-section" id="checklist">
          <h2>Чек-лист</h2>
          <ul className="sc-check">
            {[
              'край блока — объём, а не светлая черта 1 px',
              'ни одного текста < 13 px',
              'ни одного контрола ниже 32 px',
              'радиусы согласованы: 8 / 10 / 12 / 16',
              'иконки одной толщины: 1.75 на 20, 2 на 16',
              'отступы по шкале 4 / 8 / 12 / 16 / 20 / 24 / 32',
              'hover = ступень + подъём, фокус = кольцо 2 px',
              'motion 120–200 мс ease-out, drag без перехода',
            ].map((t) => (
              <li key={t}>
                <I.IcCheck size={16} /> {t}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
