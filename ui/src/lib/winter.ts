/**
 * Local-only winter appearance preferences (T-377, T-379, ui/design/winter.md).
 * Stored in `localStorage` per browser/device: off by default, first enable turns on the full set, and turning the
 * master switch off keeps the user's chosen subset, landscape scene, hat placement/tilt and motion setting across reloads.
 */
import { useSyncExternalStore } from 'react';
import { PHONE_QUERY } from './mobile';

export const WINTER_STORAGE_KEY = 'qed.winter';
/** Width at which `.topbar` hides the «QED» letters (app.css), so the hat moves onto the icon. */
export const WINTER_SHORT_HEADER_QUERY = '(max-width: 1180px)';
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export interface WinterItem {
  readonly key: WinterKey;
  readonly bit: number;
  readonly title: string;
  readonly short: string;
}

export type WinterKey = 'hat' | 'banks' | 'snow' | 'bulbs' | 'wood';

export type WinterSceneId = 'bay' | 'express' | 'north' | 'eve';
export type WinterSceneIndex = 0 | 1 | 2 | 3;

export interface WinterSceneInfo {
  readonly id: WinterSceneId;
  readonly index: WinterSceneIndex;
  readonly title: string;
}

export const WINTER_SCENES: readonly WinterSceneInfo[] = [
  { id: 'bay', index: 0, title: 'Лунная бухта' },
  { id: 'express', index: 1, title: 'Ночной экспресс' },
  { id: 'north', index: 2, title: 'Северное сияние' },
  { id: 'eve', index: 3, title: 'Сочельник' },
] as const;

export const DEFAULT_WINTER_SCENE: WinterSceneId = 'bay';

const SCENE_INDEX_BY_ID: Record<WinterSceneId, WinterSceneIndex> = {
  bay: 0,
  express: 1,
  north: 2,
  eve: 3,
};

export function parseWinterScene(raw: unknown): WinterSceneId {
  return typeof raw === 'string' && Object.hasOwn(SCENE_INDEX_BY_ID, raw) ? (raw as WinterSceneId) : DEFAULT_WINTER_SCENE;
}

export function winterSceneIndex(id: WinterSceneId): WinterSceneIndex {
  return SCENE_INDEX_BY_ID[id] ?? 0;
}

export const WINTER_ITEMS: readonly WinterItem[] = [
  { key: 'hat', bit: 1, title: 'Новогодняя шапка', short: 'Шапка' },
  { key: 'banks', bit: 2, title: 'Снег на полях ввода', short: 'Сугробы' },
  { key: 'snow', bit: 4, title: 'Снегопад', short: 'Снегопад' },
  { key: 'bulbs', bit: 8, title: 'Гирлянда', short: 'Гирлянда' },
  { key: 'wood', bit: 16, title: 'Зимний пейзаж', short: 'Пейзаж' },
] as const;

export const WINTER_FULL_MASK = (1 << WINTER_ITEMS.length) - 1; // 31

const BIT_BY_KEY: Record<WinterKey, number> = {
  hat: 1,
  banks: 2,
  snow: 4,
  bulbs: 8,
  wood: 16,
};

export interface WinterPrefs {
  enabled: boolean;
  /** Bitmask of the 5 decorations (0..31); preserved when `enabled` is switched off. */
  mask: number;
  /** Selected landscape pair for Board and Sessions (default: «Лунная бухта»). */
  scene: WinterSceneId;
  /** false = hat on letter D, true = hat on icon mark. */
  logo: boolean;
  /** false = hat tilted right, true = hat tilted left. */
  left: boolean;
  /** false = animations on (unless system prefers reduced motion), true = still. */
  still: boolean;
}

export const DEFAULT_WINTER_PREFS: WinterPrefs = {
  enabled: false,
  mask: WINTER_FULL_MASK,
  scene: DEFAULT_WINTER_SCENE,
  logo: false,
  left: false,
  still: false,
};

export function parseWinterPrefs(raw: string | null): WinterPrefs {
  if (!raw) return DEFAULT_WINTER_PREFS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return DEFAULT_WINTER_PREFS;
    const obj = parsed as Record<string, unknown>;
    const rawMask = obj.mask;
    const mask = typeof rawMask === 'number' && Number.isInteger(rawMask) && rawMask >= 0 && rawMask <= WINTER_FULL_MASK ? rawMask : WINTER_FULL_MASK;
    const enabled = obj.enabled === true && mask !== 0;
    return {
      enabled,
      mask,
      scene: parseWinterScene(obj.scene),
      logo: obj.logo === true,
      left: obj.left === true,
      still: obj.still === true,
    };
  } catch {
    return DEFAULT_WINTER_PREFS;
  }
}

export function serializeWinterPrefs(prefs: WinterPrefs): string {
  return JSON.stringify({
    enabled: prefs.enabled,
    mask: prefs.mask & WINTER_FULL_MASK,
    scene: prefs.scene,
    logo: prefs.logo,
    left: prefs.left,
    still: prefs.still,
  });
}

export function winterTokens(prefs: WinterPrefs): string {
  if (!prefs.enabled) return '';
  return WINTER_ITEMS.filter((item) => (prefs.mask & item.bit) !== 0)
    .map((item) => item.key)
    .join(' ');
}

export function isWinterActive(prefs: WinterPrefs, key: WinterKey): boolean {
  return prefs.enabled && (prefs.mask & BIT_BY_KEY[key]) !== 0;
}

export function toggleWinterEnabled(prefs: WinterPrefs, enabled: boolean): WinterPrefs {
  if (!enabled) return prefs.enabled ? { ...prefs, enabled: false } : prefs;
  return { ...prefs, enabled: true, mask: prefs.mask || WINTER_FULL_MASK };
}

export function toggleWinterItem(prefs: WinterPrefs, bit: number): WinterPrefs {
  const next = (prefs.mask ^ bit) & WINTER_FULL_MASK;
  return { ...prefs, mask: next, enabled: next !== 0 };
}

export function cycleWinterItem(prefs: WinterPrefs, step: -1 | 1): WinterPrefs {
  const one = WINTER_ITEMS.findIndex((item) => prefs.mask === item.bit);
  const idx = ((one === -1 ? (step === 1 ? -1 : 0) : one) + step + WINTER_ITEMS.length) % WINTER_ITEMS.length;
  return { ...prefs, enabled: true, mask: WINTER_ITEMS[idx].bit };
}

export interface WinterEnv {
  reduced: boolean;
  narrowHat: boolean;
}

export function applyWinterDataset(el: HTMLElement, prefs: WinterPrefs, env: WinterEnv): void {
  el.dataset.winter = winterTokens(prefs);
  el.dataset.wnhat = prefs.logo || env.narrowHat ? 'logo' : 'letter';
  el.dataset.wnside = prefs.left ? 'left' : 'right';
  el.dataset.wnmotion = prefs.still || env.reduced ? 'off' : 'on';
}

function readStorage(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(WINTER_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeStorage(value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(WINTER_STORAGE_KEY, value);
  } catch {
    /* private mode or disabled storage */
  }
}

function matchNow(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false;
}

let current: WinterPrefs = parseWinterPrefs(readStorage());
const listeners = new Set<() => void>();

function samePrefs(a: WinterPrefs, b: WinterPrefs): boolean {
  return a.enabled === b.enabled && a.mask === b.mask && a.scene === b.scene && a.logo === b.logo && a.left === b.left && a.still === b.still;
}

function emit(next: WinterPrefs, persist: boolean): void {
  if (samePrefs(current, next)) return;
  current = next;
  if (persist) writeStorage(serializeWinterPrefs(next));
  for (const fn of listeners) fn();
}

export function getWinterPrefs(): WinterPrefs {
  return current;
}

export function subscribeWinter(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function useWinterPrefs(): WinterPrefs {
  return useSyncExternalStore(subscribeWinter, getWinterPrefs, getWinterPrefs);
}

export function useWinterActive(key: WinterKey): boolean {
  return useSyncExternalStore(
    subscribeWinter,
    () => isWinterActive(current, key),
    () => isWinterActive(current, key),
  );
}

export function useWinterScene(): WinterSceneId {
  return useSyncExternalStore(
    subscribeWinter,
    () => current.scene,
    () => current.scene,
  );
}

export function updateWinterPrefs(patch: Partial<WinterPrefs>): void {
  const mask = patch.mask !== undefined ? patch.mask & WINTER_FULL_MASK : current.mask;
  const enabled = patch.enabled !== undefined ? patch.enabled && mask !== 0 : current.enabled && mask !== 0;
  emit(
    {
      enabled,
      mask,
      scene: patch.scene !== undefined ? parseWinterScene(patch.scene) : current.scene,
      logo: patch.logo ?? current.logo,
      left: patch.left ?? current.left,
      still: patch.still ?? current.still,
    },
    true,
  );
}

export function setWinterScene(scene: WinterSceneId): void {
  updateWinterPrefs({ scene });
}

export function setWinterEnabled(enabled: boolean): void {
  emit(toggleWinterEnabled(current, enabled), true);
}

export function toggleWinterBit(bit: number): void {
  emit(toggleWinterItem(current, bit), true);
}

export function cycleWinter(step: -1 | 1): void {
  emit(cycleWinterItem(current, step), true);
}

/** Sync root data-attributes immediately on module load in the browser to avoid an unstyled flash on reload. */
if (typeof document !== 'undefined') {
  applyWinterDataset(document.documentElement, current, {
    reduced: matchNow(REDUCED_MOTION_QUERY),
    narrowHat: matchNow(WINTER_SHORT_HEADER_QUERY) || matchNow(PHONE_QUERY),
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === WINTER_STORAGE_KEY || e.key === null) emit(parseWinterPrefs(readStorage()), false);
  });
}

/** Test helper: reloads state from a raw JSON string (or `null` for clean defaults). */
export function resetWinterForTest(raw: string | null = null): void {
  current = parseWinterPrefs(raw);
  for (const fn of listeners) fn();
}
