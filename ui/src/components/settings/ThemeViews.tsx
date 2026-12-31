/**
 * Presentation layout sub-components for the Settings window: PC islands sidebar + active page, phone theme list +
 * detail view, live search input/results and jump-highlight hook (T-385, ui/design/settings.md).
 */
import { useEffect, useId, useRef, type KeyboardEvent, type MutableRefObject } from 'react';
import { IcArrowLeft, IcChevronRight, IcClose, IcSearch } from '../../icons2';
import type { SettingsSearchItem } from '../../lib/settings-search';
import { useCanSettings, usePcBoard } from '../../remote/RemoteSection';
import { RolesAvailability } from '../RolesSettings';
import type { SettingsJump } from '../settingsNav';
import { CloseButton, SectionBlock, agentOrder, useMainAgent, type SettingsScope, type SettingsTheme } from './primitives';

export interface ThemeGroup {
  scope: SettingsScope;
  title: string;
  themes: SettingsTheme[];
}

export interface ThemePartProps {
  groups: ThemeGroup[];
  pageRef: MutableRefObject<HTMLDivElement | null>;
  searchEnabled: boolean;
  searchRef: MutableRefObject<HTMLInputElement | null>;
  query: string;
  searching: boolean;
  results: readonly SettingsSearchItem[];
  cursor: number;
  onQuery: (value: string) => void;
  onClearSearch: () => void;
  onJump: (item: SettingsSearchItem) => void;
  onSelect: (id: string | null) => void;
  onClose?: () => void;
}

function SearchBox({
  inputRef,
  query,
  onChange,
  onClear,
}: {
  inputRef: MutableRefObject<HTMLInputElement | null>;
  query: string;
  onChange: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <div className="set-search" role="search">
      <IcSearch size={16} />
      <input
        ref={inputRef}
        type="text"
        aria-label="Поиск по настройкам"
        placeholder="Поиск по настройкам"
        autoComplete="off"
        spellCheck={false}
        maxLength={160}
        value={query}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      {query && (
        <button type="button" className="set-search-clear" aria-label="Очистить поиск" onClick={onClear}>
          <IcClose size={16} />
        </button>
      )}
    </div>
  );
}

function SearchResults({
  results,
  cursor,
  onJump,
}: {
  results: readonly SettingsSearchItem[];
  cursor: number;
  onJump: (item: SettingsSearchItem) => void;
}) {
  if (!results.length) {
    return (
      <p className="empty-line" role="status">
        Ничего не найдено
      </p>
    );
  }
  const active = Math.min(cursor, results.length - 1);
  return (
    <section className="set-section">
      <div className="set-list">
        {results.map((item, i) => {
          const sub = [item.where, item.reason].filter(Boolean).join('. ');
          return (
            <button
              key={`${item.themeId}:${item.key}`}
              type="button"
              className={`set-row set-result${i === active ? ' sel' : ''}`}
              data-result-index={i}
              onClick={() => onJump(item)}
            >
              <span className="set-text">
                <span className="set-label">{item.label}</span>
                {sub && <span className="set-hint">{sub}</span>}
              </span>
              <IcChevronRight size={16} />
            </button>
          );
        })}
      </div>
    </section>
  );
}

/** Scrolls the jumped-to `[data-row]` into view, applies a 1.5 s soft highlight and moves focus. */
export function useJumpHighlight(pageRef: MutableRefObject<HTMLDivElement | null>, jump: SettingsJump | null): void {
  useEffect(() => {
    if (!jump) return;
    let cancelled = false;
    let hitTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    const locate = () => {
      if (cancelled) return;
      const host = pageRef.current;
      const el = host?.querySelector<HTMLElement>(`[data-row="${CSS.escape(jump.rowKey)}"]`);
      if (!el) {
        if (++attempts < 10) requestAnimationFrame(locate);
        return;
      }
      for (const prev of host?.querySelectorAll('.is-hit') ?? []) prev.classList.remove('is-hit');
      el.scrollIntoView({ block: 'center' });
      el.classList.add('is-hit');
      hitTimer = setTimeout(() => el.classList.remove('is-hit'), 1500);
      if (el.tagName !== 'BUTTON') el.tabIndex = -1;
      el.focus({ preventScroll: true });
    };
    requestAnimationFrame(locate);
    return () => {
      cancelled = true;
      if (hitTimer) clearTimeout(hitTimer);
    };
  }, [jump?.seq]);
}

/** A theme's sections, one under another; paired devices without the «Настройки» right are guided to the PC. */
function ThemeBody({ theme }: { theme: SettingsTheme }) {
  const main = useMainAgent();
  const pc = usePcBoard();
  const canSettings = useCanSettings();
  if ((!canSettings && theme.scope === 'app') || (!pc && theme.id === 'devices')) {
    return <div className="empty-line">Открой на компьютере «Настройки» → «{theme.title}»</div>;
  }
  if (theme.id === 'roles') {
    const sub = theme.sections.filter((s) => s.id === 'subagents');
    const rest = theme.sections.filter((s) => s.id !== 'subagents');
    return (
      <>
        {sub.map((s) => (
          <SectionBlock key={s.id} section={s} />
        ))}
        <RolesAvailability>
          {rest.map((s) => (
            <SectionBlock key={s.id} section={s} />
          ))}
        </RolesAvailability>
      </>
    );
  }
  return (
    <>
      {agentOrder(theme.sections, main).map((s) => (
        <SectionBlock key={s.id} section={s} />
      ))}
    </>
  );
}

/**
 * The PC: islands sidebar on the left with 16 px icons under scope captions, active page or live search results on the
 * right. The sidebar is one Tab stop (the selected theme); ↑ ↓ Home End move across it and open themes immediately.
 */
export function ThemeColumn({
  groups,
  page,
  pageRef,
  searchEnabled,
  searchRef,
  query,
  searching,
  results,
  cursor,
  onQuery,
  onClearSearch,
  onJump,
  onSelect,
  onClose,
}: ThemePartProps & { page: SettingsTheme }) {
  const nav = useRef<HTMLElement>(null);
  const titleId = useId();
  const keys = (e: KeyboardEvent<HTMLElement>) => {
    const items = [...(nav.current?.querySelectorAll<HTMLButtonElement>('.set-nav-item') ?? [])];
    const at = items.findIndex((b) => b === document.activeElement);
    if (at < 0) return;
    const last = items.length - 1;
    const to =
      e.key === 'ArrowDown'
        ? (at + 1) % items.length
        : e.key === 'ArrowUp'
          ? (at - 1 + items.length) % items.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? last
              : -1;
    if (to < 0) return;
    e.preventDefault();
    items[to]!.focus();
    const id = items[to]!.dataset.id;
    if (id) onSelect(id);
  };
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Настройки</h2>
        {searchEnabled ? <SearchBox inputRef={searchRef} query={query} onChange={onQuery} onClear={onClearSearch} /> : <span className="spacer" />}
        <CloseButton onClose={onClose} />
      </div>
      <div className="set-split">
        <nav ref={nav} className="set-nav" aria-label="Разделы настроек" onKeyDown={keys}>
          {groups.map((g) => (
            <section key={g.scope} className="set-nav-group" aria-label={g.title}>
              <h3 className="set-nav-cap" title={g.title}>
                {g.title}
              </h3>
              <div className="set-nav-items">
                {g.themes.map((t) => {
                  const selected = t.id === page.id;
                  const active = !searching && selected;
                  const Icon = t.icon;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`set-nav-item${active ? ' on' : ''}`}
                      aria-current={active ? 'page' : undefined}
                      tabIndex={selected ? 0 : -1}
                      data-id={t.id}
                      onClick={() => onSelect(t.id)}
                    >
                      {Icon && <Icon size={16} className="nav-ic" />}
                      <span className="set-nav-label">{t.title}</span>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </nav>
        <div ref={pageRef} key={searching ? 'search' : page.id} className="modal-body set-page" role="region" aria-labelledby={searching ? undefined : titleId} aria-label={searching ? 'Результаты поиска' : undefined}>
          {searching ? (
            <SearchResults results={results} cursor={cursor} onJump={onJump} />
          ) : (
            <>
              <h3 className="set-page-title" id={titleId}>
                {page.title}
              </h3>
              <ThemeBody theme={page} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The phone (≤ 760 px): search bar beneath the title on the theme list view; tapping a theme opens its page with
 * «назад» in the header (hiding the search box); typing in search replaces the list with live results.
 */
export function ThemeList({
  groups,
  page,
  pageRef,
  searchEnabled,
  searchRef,
  query,
  searching,
  results,
  cursor,
  onQuery,
  onClearSearch,
  onJump,
  onSelect,
  onClose,
}: ThemePartProps & { page: SettingsTheme | null }) {
  const back = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const was = useRef<string | null | undefined>(undefined);
  const detail = page && !searching ? page : null;
  const id = detail?.id ?? null;

  useEffect(() => {
    const from = was.current;
    was.current = id;
    if (from === undefined || from === id) return;
    if (id) back.current?.focus();
    else if (from) list.current?.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(from)}"]`)?.focus();
  }, [id]);

  if (detail) {
    return (
      <div className="modal-box">
        <div className="modal-head set-back">
          <button ref={back} type="button" className="btn icon ghost" onClick={() => onSelect(null)} title="К разделам" aria-label="Назад к разделам настроек">
            <IcArrowLeft />
          </button>
          <h2>{detail.title}</h2>
          <CloseButton onClose={onClose} />
        </div>
        <div ref={pageRef} key={detail.id} className="modal-body set-page">
          <ThemeBody theme={detail} />
        </div>
      </div>
    );
  }
  return (
    <div className="modal-box">
      <div className={`modal-head${searchEnabled ? ' has-search' : ''}`}>
        <h2>Настройки</h2>
        <CloseButton onClose={onClose} />
        {searchEnabled && <SearchBox inputRef={searchRef} query={query} onChange={onQuery} onClear={onClearSearch} />}
      </div>
      {searching ? (
        <div ref={pageRef} className="modal-body set-page" role="region" aria-label="Результаты поиска">
          <SearchResults results={results} cursor={cursor} onJump={onJump} />
        </div>
      ) : (
        <div className="modal-body set-phone-list" ref={list}>
          {groups.map((g) => (
            <section key={g.scope} className="set-section">
              <h3 className="section-label">{g.title}</h3>
              <div className="set-list">
                {g.themes.map((t) => {
                  const Icon = t.icon;
                  return (
                    <button key={t.id} type="button" className="set-row set-theme" data-id={t.id} onClick={() => onSelect(t.id)}>
                      {Icon && <Icon size={16} className="nav-ic" />}
                      <span className="set-label">{t.title}</span>
                      <IcChevronRight size={16} className="nav-chev" />
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
