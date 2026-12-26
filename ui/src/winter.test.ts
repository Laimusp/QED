/**
 * Winter appearance mode (T-377, T-379, ui/design/winter.md): clean defaults, localStorage persistence across reloads,
 * four winter landscape pairs with fixed fade constants, individual toggles, master switch preserving subset and scene,
 * hat placement/tilt, reduced-motion handling, and SSR rendering.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_WINTER_PREFS,
  DEFAULT_WINTER_SCENE,
  WINTER_FULL_MASK,
  WINTER_ITEMS,
  WINTER_SCENES,
  applyWinterDataset,
  cycleWinter,
  cycleWinterItem,
  getWinterPrefs,
  isWinterActive,
  parseWinterPrefs,
  parseWinterScene,
  resetWinterForTest,
  serializeWinterPrefs,
  setWinterEnabled,
  setWinterScene,
  toggleWinterBit,
  toggleWinterEnabled,
  toggleWinterItem,
  updateWinterPrefs,
  winterSceneIndex,
  winterTokens,
} from './lib/winter';
import { WINTER_BOARD_FADE, WINTER_SESSION_FADE } from './lib/winterArt';
import {
  SNOW_EDGE_WIDTH,
  SNOW_MAX_DPR,
  SNOW_MAX_DT_MS,
  buildSnowFlakes,
  clampSnowDpr,
  clampSnowDt,
  createSnowDriver,
  snowEdgeFade,
  snowFlakePose,
} from './lib/winterSnow';
import { Brand } from './components/Brand';
import { Header } from './components/Header';
import { SETTINGS_THEMES, ThemesView } from './components/Settings';
import { WinterAppearance, WinterDust, WinterWorld } from './components/Winter';
import { resetStore } from './store';

beforeEach(() => {
  resetWinterForTest(null);
  resetStore();
});

describe('winter preferences and persistence', () => {
  it('starts in plain look by default with full decoration mask and Moon Bay scene ready for first enable', () => {
    expect(DEFAULT_WINTER_PREFS).toEqual({
      enabled: false,
      mask: WINTER_FULL_MASK,
      scene: DEFAULT_WINTER_SCENE,
      logo: false,
      left: false,
      still: false,
    });
    expect(DEFAULT_WINTER_SCENE).toBe('bay');
    expect(WINTER_SCENES.map((s) => [s.id, s.index, s.title])).toEqual([
      ['bay', 0, 'Лунная бухта'],
      ['express', 1, 'Ночной экспресс'],
      ['north', 2, 'Северное сияние'],
      ['eve', 3, 'Сочельник'],
    ]);
    expect(WINTER_BOARD_FADE).toBe(30);
    expect(WINTER_SESSION_FADE).toBe(50);
    expect(winterTokens(DEFAULT_WINTER_PREFS)).toBe('');
    for (const item of WINTER_ITEMS) {
      expect(isWinterActive(DEFAULT_WINTER_PREFS, item.key)).toBe(false);
    }

    const enabled = toggleWinterEnabled(DEFAULT_WINTER_PREFS, true);
    expect(enabled.enabled).toBe(true);
    expect(enabled.mask).toBe(WINTER_FULL_MASK);
    expect(enabled.scene).toBe('bay');
    expect(winterTokens(enabled)).toBe('hat banks snow bulbs wood');
  });

  it('preserves selected subset, landscape scene, hat options and motion setting across master toggle and reload', () => {
    let prefs = toggleWinterEnabled(DEFAULT_WINTER_PREFS, true);
    prefs = toggleWinterItem(prefs, 2); // banks off
    prefs = toggleWinterItem(prefs, 16); // wood off
    prefs = { ...prefs, scene: 'north', logo: true, left: true, still: true };
    expect(winterTokens(prefs)).toBe('hat snow bulbs');

    const disabled = toggleWinterEnabled(prefs, false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.mask).toBe(1 | 4 | 8);
    expect(disabled.scene).toBe('north');
    expect(winterTokens(disabled)).toBe('');

    const reloaded = parseWinterPrefs(serializeWinterPrefs(disabled));
    expect(reloaded).toEqual(disabled);

    const restored = toggleWinterEnabled(reloaded, true);
    expect(restored.enabled).toBe(true);
    expect(winterTokens(restored)).toBe('hat snow bulbs');
    expect(restored.scene).toBe('north');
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

  it('falls back safely on missing, legacy, malformed or out-of-range storage values', () => {
    expect(parseWinterPrefs(null)).toEqual(DEFAULT_WINTER_PREFS);
    expect(parseWinterPrefs('{broken')).toEqual(DEFAULT_WINTER_PREFS);
    expect(parseWinterPrefs('[]')).toEqual(DEFAULT_WINTER_PREFS);
    // Legacy T-377 saved preferences without `scene` default to «Лунная бухта» without altering decorations
    expect(parseWinterPrefs(JSON.stringify({ enabled: true, mask: 1 | 16, logo: true, left: false, still: true }))).toEqual({
      enabled: true,
      mask: 1 | 16,
      scene: 'bay',
      logo: true,
      left: false,
      still: true,
    });
    expect(parseWinterPrefs(JSON.stringify({ enabled: true, mask: 0, scene: 'eve' }))).toEqual({
      enabled: false,
      mask: 0,
      scene: 'eve',
      logo: false,
      left: false,
      still: false,
    });
    expect(parseWinterPrefs(JSON.stringify({ enabled: true, mask: 999, scene: 'unknown', logo: 'yes' }))).toEqual({
      enabled: true,
      mask: WINTER_FULL_MASK,
      scene: 'bay',
      logo: false,
      left: false,
      still: false,
    });
    expect(parseWinterScene('express')).toBe('express');
    expect(parseWinterScene('bad')).toBe('bay');
    expect(winterSceneIndex('eve')).toBe(3);
  });

  it('syncs dataset attributes including narrow-screen hat fallback and reduced-motion override', () => {
    const el = { dataset: {} as DOMStringMap } as unknown as HTMLElement;
    const active = { enabled: true, mask: 1 | 4, scene: 'express' as const, logo: false, left: true, still: false };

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

  it('updates reactive store and keeps decorations intact when switching scenes', () => {
    // Switching scene while disabled does not force winter mode on or alter mask
    setWinterScene('eve');
    expect(getWinterPrefs()).toMatchObject({ enabled: false, mask: WINTER_FULL_MASK, scene: 'eve' });

    setWinterEnabled(true);
    expect(getWinterPrefs()).toMatchObject({ enabled: true, mask: WINTER_FULL_MASK, scene: 'eve' });
    toggleWinterBit(16);
    expect(winterTokens(getWinterPrefs())).toBe('hat banks snow bulbs');
    expect(getWinterPrefs().scene).toBe('eve');
    cycleWinter(1);
    expect(winterTokens(getWinterPrefs())).toBe('hat');
    expect(getWinterPrefs().scene).toBe('eve');
    setWinterScene('express');
    expect(getWinterPrefs()).toMatchObject({ enabled: true, mask: 1, scene: 'express' });
    updateWinterPrefs({ logo: true, left: true, still: true });
    expect(getWinterPrefs()).toMatchObject({ scene: 'express', logo: true, left: true, still: true });
    setWinterEnabled(false);
    expect(getWinterPrefs()).toMatchObject({ enabled: false, mask: 1, scene: 'express', logo: true, left: true, still: true });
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

  it('WinterWorld skips canvas when off and mounts landscape and snowfall canvases independently when enabled', () => {
    expect(renderToStaticMarkup(createElement(WinterWorld))).toBe('');
    expect(renderToStaticMarkup(createElement(WinterWorld, { sessions: true }))).toBe('');

    setWinterEnabled(true);
    const board = renderToStaticMarkup(createElement(WinterWorld));
    expect(board).toContain('<canvas class="wn-land"');
    expect(board).toContain('<canvas class="wn-dust"');
    expect(board).not.toContain('<i>');
    const sess = renderToStaticMarkup(createElement(WinterWorld, { sessions: true }));
    expect(sess).toContain('<canvas class="wn-land"');
    expect(sess).toContain('<canvas class="wn-dust"');

    // Landscape off: wn-land unmounts while snowfall canvas stays mounted
    toggleWinterBit(16);
    const snowOnlyBoard = renderToStaticMarkup(createElement(WinterWorld));
    expect(snowOnlyBoard).not.toContain('wn-land');
    expect(snowOnlyBoard).toContain('<canvas class="wn-dust"');

    // Snowfall off too: zero canvases mounted
    toggleWinterBit(4);
    expect(renderToStaticMarkup(createElement(WinterWorld))).not.toContain('<canvas');
    expect(renderToStaticMarkup(createElement(WinterWorld, { sessions: true }))).not.toContain('<canvas');
  });

  it('WinterDust renders zero nodes when disabled/inactive, one canvas on panels, and two narrow strips in chat', () => {
    expect(renderToStaticMarkup(createElement(WinterDust))).toBe('');
    expect(renderToStaticMarkup(createElement(WinterDust, { edges: true }))).toBe('');

    setWinterEnabled(true);
    expect(renderToStaticMarkup(createElement(WinterDust, { edges: true, active: false }))).toBe('');

    const full = renderToStaticMarkup(createElement(WinterDust));
    expect((full.match(/<canvas\b/g) ?? []).length).toBe(1);
    expect(full).toContain('class="wn-dust"');

    const chatEdges = renderToStaticMarkup(createElement(WinterDust, { edges: true, active: true }));
    expect((chatEdges.match(/<canvas\b/g) ?? []).length).toBe(2);
    expect(chatEdges).toContain('class="wn-dust wn-edges wn-edge-left"');
    expect(chatEdges).toContain('class="wn-dust wn-edges wn-edge-right"');
  });

  it('WinterAppearance starts collapsed with live preview, four landscape cards and no demo controls', () => {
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
    expect(collapsed).toContain('Зимний пейзаж');
    expect(collapsed).toContain('Лунная бухта');
    expect(collapsed).toContain('Ночной экспресс');
    expect(collapsed).toContain('Северное сияние');
    expect(collapsed).toContain('Сочельник');
    expect((collapsed.match(/class="wn-land wn-thumb"/g) ?? []).length).toBe(4);
    expect(collapsed).toContain('Анимация');
    expect(collapsed).toContain('Включить всё');
    expect(collapsed).toContain('На D');
    expect(collapsed).toContain('На значке');
    expect(collapsed).toContain('Влево');
    expect(collapsed).toContain('Вправо');
    // Demo-only elements never leak into the app
    expect(collapsed).not.toContain('Как было');
    expect(collapsed).not.toContain('type="range"');
    expect(collapsed).not.toContain('Вместе');

    setWinterEnabled(true);
    setWinterScene('north');
    const picked = renderToStaticMarkup(createElement(WinterAppearance));
    expect(picked).toMatch(/class="wf-scene on" aria-pressed="true">[\s\S]*?Северное сияние/);
  });

  it('«Внешний вид и звук» renders panels and sound above winter preview on PC and phone (T-385)', () => {
    const viewOnly = SETTINGS_THEMES.filter((t) => t.id === 'view');
    const titles = { app: 'Для всех проектов', local: 'Этот компьютер', project: 'Проект «demo»' } as const;
    const pc = renderToStaticMarkup(createElement(ThemesView, { themes: viewOnly, scopeTitles: titles, current: 'view', narrow: false, onSelect: () => {} }));
    expect(pc).toContain('Внешний вид и звук');
    expect(pc).toContain('wf-preview');
    expect(pc).toContain('Зимний режим');
    expect(pc).toContain('Панель терминала');
    expect(pc).toContain('Открывать доску при смене проекта');
    expect(pc).toContain('Вкладка «Граф»');
    expect(pc).toContain('Звук, когда сессия ждёт');
    expect(pc.indexOf('Панель терминала')).toBeLessThan(pc.indexOf('Зимний режим'));

    const phoneOpen = renderToStaticMarkup(createElement(ThemesView, { themes: viewOnly, scopeTitles: titles, current: 'view', narrow: true, onSelect: () => {} }));
    expect(phoneOpen).toContain('aria-label="Назад к разделам настроек"');
    expect(phoneOpen).toContain('Зимний режим');
    expect(phoneOpen).toContain('Звук, когда сессия ждёт');
  });
});

interface MockCanvasHandle {
  canvas: HTMLCanvasElement;
  setSize: (w: number, h: number) => void;
  clearCount: () => number;
  drawImageCalls: () => { x: number; y: number; w: number; h: number }[];
  resetLog: () => void;
}

function makeMockCanvas(w: number, h: number): MockCanvasHandle {
  let cw = w;
  let ch = h;
  let clears = 0;
  let draws: { x: number; y: number; w: number; h: number }[] = [];
  const ctx = {
    globalAlpha: 1,
    fillStyle: '',
    setTransform: () => {},
    clearRect: () => {
      clears++;
    },
    save: () => {},
    restore: () => {},
    translate: () => {},
    rotate: () => {},
    drawImage: (_img: unknown, x: number, y: number, dw: number, dh: number) => {
      draws.push({ x, y, w: dw, h: dh });
    },
    beginPath: () => {},
    arc: () => {},
    fill: () => {},
  };
  const canvas = {
    width: 0,
    height: 0,
    get clientWidth() {
      return cw;
    },
    get clientHeight() {
      return ch;
    },
    getContext: (id: string) => (id === '2d' ? ctx : null),
  } as unknown as HTMLCanvasElement;
  return {
    canvas,
    setSize: (nw: number, nh: number) => {
      cw = nw;
      ch = nh;
    },
    clearCount: () => clears,
    drawImageCalls: () => draws,
    resetLog: () => {
      clears = 0;
      draws = [];
    },
  };
}

describe('Canvas 2D snowfall engine (T-403)', () => {
  it('generates deterministic flake sets with 94/44/24 density and edge symmetry', () => {
    const board = buildSnowFlakes('board');
    const compact = buildSnowFlakes('compact');
    const left = buildSnowFlakes('edge-left');
    const right = buildSnowFlakes('edge-right');

    expect(board.length).toBe(94);
    expect(compact.length).toBe(44);
    expect(left.length).toBe(12);
    expect(right.length).toBe(12);
    expect(board.filter((f) => f.big).length).toBe(9);
    expect(compact.filter((f) => f.big).length).toBe(4);
    expect(left.filter((f) => f.big).length).toBe(1);
    expect(right.filter((f) => f.big).length).toBe(1);

    for (const f of [...left, ...right]) {
      expect(f.x).toBeGreaterThanOrEqual(1);
      expect(f.x).toBeLessThanOrEqual(11);
      expect(f.wind).toBe(2);
      // Both static and moving edge poses stay inside the narrow strip
      const poseL = snowFlakePose(f, 'edge-left', SNOW_EDGE_WIDTH, 600, 0, true);
      const poseR = snowFlakePose(f, 'edge-right', SNOW_EDGE_WIDTH, 600, 0, true);
      expect(poseL.x).toBeGreaterThan(0);
      expect(poseL.x).toBeLessThan(SNOW_EDGE_WIDTH);
      expect(poseR.x).toBeGreaterThan(0);
      expect(poseR.x).toBeLessThan(SNOW_EDGE_WIDTH);
    }
  });

  it('computes 6% top and 3% bottom alpha fades and clamps dpr <= 2 and dt <= 50 ms', () => {
    expect(snowEdgeFade(0, 1000)).toBe(0);
    expect(snowEdgeFade(-5, 1000)).toBe(0);
    expect(snowEdgeFade(30, 1000)).toBeCloseTo(0.5, 5);
    expect(snowEdgeFade(60, 1000)).toBe(1);
    expect(snowEdgeFade(500, 1000)).toBe(1);
    expect(snowEdgeFade(970, 1000)).toBe(1);
    expect(snowEdgeFade(985, 1000)).toBeCloseTo(0.5, 5);
    expect(snowEdgeFade(1000, 1000)).toBe(0);
    expect(snowEdgeFade(1005, 1000)).toBe(0);

    expect(clampSnowDpr(0.5)).toBe(1);
    expect(clampSnowDpr(1)).toBe(1);
    expect(clampSnowDpr(1.5)).toBe(1.5);
    expect(clampSnowDpr(3)).toBe(SNOW_MAX_DPR);
    expect(clampSnowDpr(Number.NaN)).toBe(1);

    expect(clampSnowDt(-10)).toBe(0);
    expect(clampSnowDt(16)).toBe(16);
    expect(clampSnowDt(5000)).toBe(SNOW_MAX_DT_MS);
  });

  it('shared rAF driver caps dpr/dt, pauses on motion-off, hidden tab, and 0x0 size, and paints deterministic still frames', () => {
    let hidden = false;
    let motionOff = false;
    let dpr = 3;
    let nextId = 1;
    const hooks: { frame: ((ts: number) => void) | null; env: (() => void) | null } = { frame: null, env: null };
    let pendingId = 0;
    let cancelled = 0;
    let unsubCalled = 0;
    const fakeSprites = { crystal: {} as CanvasImageSource, dot: {} as CanvasImageSource };

    const driver = createSnowDriver({
      isHidden: () => hidden,
      isMotionOff: () => motionOff,
      getDpr: () => dpr,
      requestFrame: (cb) => {
        pendingId = nextId++;
        hooks.frame = cb;
        return pendingId;
      },
      cancelFrame: (id) => {
        if (id === pendingId) {
          hooks.frame = null;
          pendingId = 0;
          cancelled++;
        }
      },
      getSprites: () => fakeSprites,
      subscribeEnv: (onChange) => {
        hooks.env = onChange;
        return () => {
          unsubCalled++;
        };
      },
    });

    const board = makeMockCanvas(1000, 600);
    const detachBoard = driver.attach(board.canvas, 'board');
    expect(driver.surfaceCount()).toBe(1);
    expect(driver.isRunning()).toBe(true);
    // dpr=3 capped at 2
    expect(board.canvas.width).toBe(2000);
    expect(board.canvas.height).toBe(1200);
    expect(board.clearCount()).toBe(1);

    // First frame establishes baseline (dt = 0); second frame after 5000 ms jump is clamped to 50 ms
    hooks.frame?.(1000);
    expect(driver.getElapsed()).toBe(0);
    hooks.frame?.(6000);
    expect(driver.getElapsed()).toBeCloseTo(0.05, 6);

    // Turning motion off cancels rAF and paints deterministic still frame
    board.resetLog();
    motionOff = true;
    hooks.env?.();
    expect(driver.isRunning()).toBe(false);
    expect(cancelled).toBe(1);
    expect(board.clearCount()).toBe(1);
    const stillDraws1 = board.drawImageCalls();
    expect(stillDraws1.length).toBeGreaterThan(50);

    // Repeating still sync yields exact same flake coordinates
    board.resetLog();
    driver.sync();
    expect(board.drawImageCalls()).toEqual(stillDraws1);
    expect(driver.isRunning()).toBe(false);

    // Re-enabling motion resumes rAF; hiding tab pauses rAF without jumping elapsed on return
    motionOff = false;
    hooks.env?.();
    expect(driver.isRunning()).toBe(true);
    hidden = true;
    hooks.env?.();
    expect(driver.isRunning()).toBe(false);
    hidden = false;
    hooks.env?.();
    expect(driver.isRunning()).toBe(true);
    hooks.frame?.(99000);
    expect(driver.getElapsed()).toBeCloseTo(0.05, 6); // first frame after resume has dt = 0

    // Resizing canvas to 0x0 releases backing store and pauses rAF
    board.setSize(0, 0);
    driver.resize(board.canvas);
    expect(board.canvas.width).toBe(0);
    expect(board.canvas.height).toBe(0);
    expect(driver.isRunning()).toBe(false);

    // Restoring non-zero size resumes rAF and redraws
    board.setSize(800, 500);
    driver.resize(board.canvas);
    expect(board.canvas.width).toBe(1600);
    expect(board.canvas.height).toBe(1000);
    expect(driver.isRunning()).toBe(true);

    // Detaching last surface stops rAF and removes global listeners
    detachBoard();
    expect(driver.surfaceCount()).toBe(0);
    expect(driver.isRunning()).toBe(false);
    expect(unsubCalled).toBe(1);
  });
});
