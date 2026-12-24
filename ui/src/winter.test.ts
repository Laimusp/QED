/**
 * Winter appearance mode (T-377, ui/design/winter.md): clean defaults, localStorage persistence across reloads,
 * individual toggles, master switch preserving subset, hat placement/tilt, reduced-motion handling, and SSR rendering.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_WINTER_PREFS,
  WINTER_FULL_MASK,
  WINTER_ITEMS,
  applyWinterDataset,
  cycleWinter,
  cycleWinterItem,
  getWinterPrefs,
  isWinterActive,
  parseWinterPrefs,
  resetWinterForTest,
  serializeWinterPrefs,
  setWinterEnabled,
  toggleWinterBit,
  toggleWinterEnabled,
  toggleWinterItem,
  updateWinterPrefs,
  winterTokens,
} from './lib/winter';
import { Brand } from './components/Brand';
import { Header } from './components/Header';
import { SETTINGS_THEMES, ThemesView } from './components/Settings';
import { WinterAppearance } from './components/Winter';
import { resetStore } from './store';

beforeEach(() => {
  resetWinterForTest(null);
  resetStore();
});

describe('winter preferences and persistence', () => {
  it('starts in plain look by default with full decoration mask ready for first enable', () => {
    expect(DEFAULT_WINTER_PREFS).toEqual({
      enabled: false,
      mask: WINTER_FULL_MASK,
      logo: false,
      left: false,
      still: false,
    });
    expect(winterTokens(DEFAULT_WINTER_PREFS)).toBe('');
    for (const item of WINTER_ITEMS) {
      expect(isWinterActive(DEFAULT_WINTER_PREFS, item.key)).toBe(false);
    }

    const enabled = toggleWinterEnabled(DEFAULT_WINTER_PREFS, true);
    expect(enabled.enabled).toBe(true);
    expect(enabled.mask).toBe(WINTER_FULL_MASK);
    expect(winterTokens(enabled)).toBe('hat banks snow bulbs wood');
  });

  it('preserves selected subset, hat options and motion setting across master toggle and reload', () => {
    let prefs = toggleWinterEnabled(DEFAULT_WINTER_PREFS, true);
    prefs = toggleWinterItem(prefs, 2); // banks off
    prefs = toggleWinterItem(prefs, 16); // wood off
    prefs = { ...prefs, logo: true, left: true, still: true };
    expect(winterTokens(prefs)).toBe('hat snow bulbs');

    const disabled = toggleWinterEnabled(prefs, false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.mask).toBe(1 | 4 | 8);
    expect(winterTokens(disabled)).toBe('');

    const reloaded = parseWinterPrefs(serializeWinterPrefs(disabled));
    expect(reloaded).toEqual(disabled);

    const restored = toggleWinterEnabled(reloaded, true);
    expect(restored.enabled).toBe(true);
    expect(winterTokens(restored)).toBe('hat snow bulbs');
    expect(restored.logo).toBe(true);
    expect(restored.left).toBe(true);
    expect(restored.still).toBe(true);
  });

  it('disables winter mode when the last decoration is switched off and restores full set on re-enable', () => {
    let prefs = { ...DEFAULT_WINTER_PREFS, enabled: true, mask: 4 };
    prefs = toggleWinterItem(prefs, 4);
    expect(prefs.mask).toBe(0);
    expect(prefs.enabled).toBe(false);

    const back = toggleWinterEnabled(prefs, true);
    expect(back.enabled).toBe(true);
    expect(back.mask).toBe(WINTER_FULL_MASK);
  });

  it('cycles through each decoration one by one forward and backward', () => {
    let prefs = toggleWinterEnabled(DEFAULT_WINTER_PREFS, true);
    const seen: string[] = [];
    for (let i = 0; i < WINTER_ITEMS.length; i++) {
      prefs = cycleWinterItem(prefs, 1);
      seen.push(winterTokens(prefs));
    }
    expect(seen).toEqual(['hat', 'banks', 'snow', 'bulbs', 'wood']);

    prefs = cycleWinterItem(prefs, -1);
    expect(winterTokens(prefs)).toBe('bulbs');
    prefs = cycleWinterItem({ ...DEFAULT_WINTER_PREFS, enabled: true, mask: WINTER_FULL_MASK }, -1);
    expect(winterTokens(prefs)).toBe('wood');
  });

  it('falls back safely on missing, malformed or out-of-range storage values', () => {
    expect(parseWinterPrefs(null)).toEqual(DEFAULT_WINTER_PREFS);
    expect(parseWinterPrefs('{broken')).toEqual(DEFAULT_WINTER_PREFS);
    expect(parseWinterPrefs('[]')).toEqual(DEFAULT_WINTER_PREFS);
    expect(parseWinterPrefs(JSON.stringify({ enabled: true, mask: 0 }))).toEqual({
      enabled: false,
      mask: 0,
      logo: false,
      left: false,
      still: false,
    });
    expect(parseWinterPrefs(JSON.stringify({ enabled: true, mask: 999, logo: 'yes' }))).toEqual({
      enabled: true,
      mask: WINTER_FULL_MASK,
      logo: false,
      left: false,
      still: false,
    });
  });

  it('syncs dataset attributes including narrow-screen hat fallback and reduced-motion override', () => {
    const el = { dataset: {} as DOMStringMap } as unknown as HTMLElement;
    const active = { enabled: true, mask: 1 | 4, logo: false, left: true, still: false };

    applyWinterDataset(el, active, { reduced: false, narrowHat: false });
    expect(el.dataset).toEqual({ winter: 'hat snow', wnhat: 'letter', wnside: 'left', wnmotion: 'on' });

    // Narrow header or phone moves hat onto icon even when «На D» is chosen
    applyWinterDataset(el, active, { reduced: false, narrowHat: true });
    expect(el.dataset.wnhat).toBe('logo');

    // System prefers-reduced-motion disables motion without mutating saved preference
    applyWinterDataset(el, active, { reduced: true, narrowHat: false });
    expect(el.dataset.wnmotion).toBe('off');
    expect(active.still).toBe(false);

    // Explicit «На значке» and «Вправо»
    applyWinterDataset(el, { ...active, logo: true, left: false, still: true }, { reduced: false, narrowHat: false });
    expect(el.dataset).toEqual({ winter: 'hat snow', wnhat: 'logo', wnside: 'right', wnmotion: 'off' });
  });

  it('updates reactive store through setWinterEnabled, toggleWinterBit, cycleWinter and updateWinterPrefs', () => {
    setWinterEnabled(true);
    expect(getWinterPrefs().enabled).toBe(true);
    expect(getWinterPrefs().mask).toBe(WINTER_FULL_MASK);
    toggleWinterBit(16);
    expect(winterTokens(getWinterPrefs())).toBe('hat banks snow bulbs');
    cycleWinter(1);
    expect(winterTokens(getWinterPrefs())).toBe('hat');
    updateWinterPrefs({ logo: true, left: true, still: true });
    expect(getWinterPrefs()).toMatchObject({ logo: true, left: true, still: true });
    setWinterEnabled(false);
    expect(getWinterPrefs()).toMatchObject({ enabled: false, mask: 1, logo: true, left: true, still: true });
  });
});

describe('winter components SSR markup', () => {
  it('omits decorative cap SVGs when winter mode is off and renders them when enabled', () => {
    const plainBrand = renderToStaticMarkup(createElement(Brand));
    expect(plainBrand).not.toContain('wn-cap');
    expect(plainBrand).toContain('wn-letter');

    setWinterEnabled(true);
    const winterBrand = renderToStaticMarkup(createElement(Brand));
    expect((winterBrand.match(/class="wn-cap"/g) ?? []).length).toBe(2);
  });

  it('header keeps no separate winter snowflake button', () => {
    setWinterEnabled(true);
    const header = renderToStaticMarkup(createElement(Header));
    expect(header).not.toContain('Зимний режим');
    expect(header).toContain('wn-space');
    expect(header).toContain('wn-lights');
  });

  it('WinterAppearance starts collapsed with live preview, expandable options and all five controls', () => {
    const collapsed = renderToStaticMarkup(createElement(WinterAppearance));
    expect(collapsed).toContain('wf-preview');
    expect(collapsed).toContain('Зимний режим');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('hidden=""');
    expect(collapsed).toContain('disabled=""');
    expect(collapsed).toContain('Новогодняя шапка');
    expect(collapsed).toContain('Снег на полях ввода');
    expect(collapsed).toContain('Снегопад');
    expect(collapsed).toContain('Гирлянда');
    expect(collapsed).toContain('Зимняя деревня');
    expect(collapsed).toContain('Анимация');
    expect(collapsed).toContain('Включить всё');
    expect(collapsed).toContain('На D');
    expect(collapsed).toContain('На значке');
    expect(collapsed).toContain('Влево');
    expect(collapsed).toContain('Вправо');
  });

  it('«Внешний вид» renders winter preview above «Панели и звук» on PC and phone', () => {
    const viewOnly = SETTINGS_THEMES.filter((t) => t.id === 'view');
    const titles = { app: 'Вся программа', local: 'Этот компьютер', project: 'Проект demo' } as const;
    const pc = renderToStaticMarkup(createElement(ThemesView, { themes: viewOnly, scopeTitles: titles, current: 'view', narrow: false, onSelect: () => {} }));
    expect(pc).toContain('Внешний вид');
    expect(pc).toContain('wf-preview');
    expect(pc).toContain('Зимний режим');
    expect(pc).toContain('Панели и звук');
    expect(pc).toContain('Панель терминала');
    expect(pc).toContain('Смена проекта ведёт на доску');
    expect(pc).toContain('Вкладка «Граф»');
    expect(pc).toContain('Звук, когда сессия ждёт');
    expect(pc.indexOf('Зимний режим')).toBeLessThan(pc.indexOf('Панели и звук'));

    const phoneOpen = renderToStaticMarkup(createElement(ThemesView, { themes: viewOnly, scopeTitles: titles, current: 'view', narrow: true, onSelect: () => {} }));
    expect(phoneOpen).toContain('aria-label="Назад к темам настроек"');
    expect(phoneOpen).toContain('Зимний режим');
    expect(phoneOpen).toContain('Панели и звук');
  });
});
