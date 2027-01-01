import type { ViewerKey } from './viewerKeys';
import { clamp } from './zoom';

export const SPEEDS = [1, 1.25, 1.5, 2];
export function mediaKey(e: ViewerKey, video: boolean) {
  if (e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.shiftKey) return e.code === 'Comma' ? 'slower' : e.code === 'Period' ? 'faster' : null;
  switch (e.code) {
    case 'Space':
    case 'KeyK':
      return 'toggle';
    case 'KeyJ':
      return 'back';
    case 'KeyL':
      return 'forward';
    case 'ArrowLeft':
      return 'left';
    case 'ArrowRight':
      return 'right';
    case 'ArrowDown':
      return 'quieter';
    case 'ArrowUp':
      return 'louder';
    case 'KeyM':
      return 'mute';
    case 'KeyF':
      return video ? 'full' : null;
    case 'KeyP':
      return video ? 'pip' : null;
    case 'Comma':
      return video ? 'prevFrame' : null;
    case 'Period':
      return video ? 'nextFrame' : null;
    default:
      return /^(Digit|Numpad)\d$/.test(e.code) ? Number(e.code.slice(-1)) : null;
  }
}

export function timeText(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '–:––';
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
  return (sec >= 3600 ? `${Math.floor(sec / 3600)}:${pad((sec / 60) % 60)}` : String(Math.floor(sec / 60))) + ':' + pad(sec % 60);
}

export function speedStep(speed: number, dir: 1 | -1, cycle = false): number {
  const pos = SPEEDS.indexOf(speed) + dir;
  return SPEEDS[cycle ? (pos + SPEEDS.length) % SPEEDS.length : clamp(pos, 0, SPEEDS.length - 1)];
}

export interface PlayerPrefs {
  volume: number;
  muted: boolean;
  speed: number;
}

const PREFS = 'qed.player';
const POSITIONS = 'qed.player.positions';
function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage disabled */
  }
}

export function playerPrefs(): PlayerPrefs {
  const p = read(PREFS);
  return { volume: Number.isFinite(p?.volume) ? clamp(p.volume, 0, 1) : 1, muted: p?.muted === true, speed: SPEEDS.includes(p?.speed) ? p.speed : 1 };
}
export function savePrefs(prefs: PlayerPrefs) {
  write(PREFS, prefs);
}

/** Store only a short lookup key and seconds, never file paths, names or authenticated URLs. */
export function positionKey(url: string, size: number): string {
  let n = 2166136261;
  for (let i = 0; i < url.length; i++) n = Math.imul(n ^ url.charCodeAt(i), 16777619);
  return `${n >>> 0}-${size}`;
}

function positions(): [string, number][] {
  const rows = read(POSITIONS);
  return Array.isArray(rows) ? rows.filter((r) => Array.isArray(r) && typeof r[0] === 'string' && Number.isFinite(r[1])) : [];
}

export function position(key: string, duration: number, save?: number): number {
  if (!Number.isFinite(duration) || duration <= 0) return 0;
  const rows = positions();
  const t = save ?? rows.find((r) => r[0] === key)?.[1] ?? 0;
  const resume = t > 3 && t < duration - 3 ? t : 0;
  if (save !== undefined) {
    const next = rows.filter((r) => r[0] !== key);
    if (resume) next.unshift([key, resume]);
    write(POSITIONS, next.slice(0, 50));
  }
  return resume;
}
