/**
 * Configurable keyboard shortcut for starting and stopping voice recording in an open chat (T-346).
 * Pure, browser-safe module shared by `src/server/voice` and `ui/` — no Node built-ins, no regex lookbehind (Safari 16).
 *
 * Matching uses physical `KeyboardEvent.code` so shortcuts behave identically on English and Russian layouts
 * (as `lib/dockplace.ts` and `chat/stash.ts` do). Canonical wire/storage format: `Ctrl+Alt+Shift+Meta+<Code>`
 * (modifiers in that fixed order) or `'off'` in `settings.json` when explicitly disabled (`null` on the wire).
 */

/** Stored in `~/.qed/settings.json` under `voice.hotkey` when the person explicitly turns the shortcut off. */
export const VOICE_HOTKEY_OFF = 'off';

/** Default left-hand shortcut on a clean install: mirrors Ctrl+Q, free in browsers, OS, text editing and QED. */
export const DEFAULT_VOICE_HOTKEY = 'Alt+KeyQ';

/** Curated left-hand presets that do not conflict with Windows/macOS, browsers, text editing or existing QED shortcuts. */
export const VOICE_HOTKEY_PRESETS = ['Alt+KeyQ', 'Alt+KeyS', 'Alt+KeyA', 'Alt+KeyV', 'Ctrl+Shift+Space'] as const;
export type VoiceHotkeyPreset = (typeof VOICE_HOTKEY_PRESETS)[number];

export interface ParsedVoiceHotkey {
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly code: string;
  readonly canonical: string;
}

export interface VoiceHotkeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

const CODE_LABELS: Readonly<Record<string, string>> = {
  KeyA: 'A',
  KeyB: 'B',
  KeyC: 'C',
  KeyD: 'D',
  KeyE: 'E',
  KeyF: 'F',
  KeyG: 'G',
  KeyH: 'H',
  KeyI: 'I',
  KeyJ: 'J',
  KeyK: 'K',
  KeyL: 'L',
  KeyM: 'M',
  KeyN: 'N',
  KeyO: 'O',
  KeyP: 'P',
  KeyQ: 'Q',
  KeyR: 'R',
  KeyS: 'S',
  KeyT: 'T',
  KeyU: 'U',
  KeyV: 'V',
  KeyW: 'W',
  KeyX: 'X',
  KeyY: 'Y',
  KeyZ: 'Z',
  Digit0: '0',
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  Digit4: '4',
  Digit5: '5',
  Digit6: '6',
  Digit7: '7',
  Digit8: '8',
  Digit9: '9',
  Space: 'Space',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  F1: 'F1',
  F2: 'F2',
  F3: 'F3',
  F4: 'F4',
  F5: 'F5',
  F6: 'F6',
  F7: 'F7',
  F8: 'F8',
  F9: 'F9',
  F10: 'F10',
  F11: 'F11',
  F12: 'F12',
};

const MODIFIER_CODES: ReadonlySet<string> = new Set([
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'ShiftLeft',
  'ShiftRight',
  'MetaLeft',
  'MetaRight',
  'OSLeft',
  'OSRight',
]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Control', 'Alt', 'AltGraph', 'Shift', 'Meta', 'OS']);

/** Fallback mapping from `KeyboardEvent.key` to physical `code` when `e.code` is absent (EN and Russian QWERTY). */
const RU_KEY_TO_CODE: Readonly<Record<string, string>> = {
  й: 'KeyQ',
  ц: 'KeyW',
  у: 'KeyE',
  к: 'KeyR',
  е: 'KeyT',
  н: 'KeyY',
  г: 'KeyU',
  ш: 'KeyI',
  щ: 'KeyO',
  з: 'KeyP',
  ф: 'KeyA',
  ы: 'KeyS',
  в: 'KeyD',
  а: 'KeyF',
  п: 'KeyG',
  р: 'KeyH',
  о: 'KeyJ',
  л: 'KeyK',
  д: 'KeyL',
  я: 'KeyZ',
  ч: 'KeyX',
  с: 'KeyC',
  м: 'KeyV',
  и: 'KeyB',
  т: 'KeyN',
  ь: 'KeyM',
  ё: 'Backquote',
  х: 'BracketLeft',
  ъ: 'BracketRight',
  ж: 'Semicolon',
  э: 'Quote',
  б: 'Comma',
  ю: 'Period',
};

const SYMBOL_KEY_TO_CODE: Readonly<Record<string, string>> = {
  ' ': 'Space',
  '`': 'Backquote',
  '~': 'Backquote',
  '-': 'Minus',
  _: 'Minus',
  '=': 'Equal',
  '+': 'Equal',
  '[': 'BracketLeft',
  '{': 'BracketLeft',
  ']': 'BracketRight',
  '}': 'BracketRight',
  '\\': 'Backslash',
  '|': 'Backslash',
  ';': 'Semicolon',
  ':': 'Semicolon',
  "'": 'Quote',
  '"': 'Quote',
  ',': 'Comma',
  '<': 'Comma',
  '.': 'Period',
  '>': 'Period',
  '/': 'Slash',
  '?': 'Slash',
};

/**
 * Shortcuts reserved by QED, standard text editing, browsers or OS on Windows and macOS.
 * Values describe why the combination is blocked (appended after «<label> »).
 */
const CONFLICTS: Readonly<Record<string, string>> = {
  // QED board & chat shortcuts
  'Ctrl+KeyQ': 'занято в QED (новый чат)',
  'Ctrl+KeyW': 'занято в QED (второй чат)',
  'Ctrl+KeyS': 'занято в QED (отложить текст в чате)',
  'Ctrl+KeyJ': 'занято в QED (свернуть панель)',
  'Ctrl+Backquote': 'занято в QED (свернуть панель)',
  'Ctrl+Shift+KeyF': 'занято в QED (переключение «Сессии»)',
  'Ctrl+Digit1': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit2': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit3': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit4': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit5': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit6': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit7': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit8': 'занято в QED (переключение вкладок)',
  'Ctrl+Digit9': 'занято в QED (переключение вкладок)',

  // Standard text editing (Windows/Linux & macOS)
  'Ctrl+KeyA': 'занято редактированием текста (выделить всё)',
  'Meta+KeyA': 'занято редактированием текста (выделить всё)',
  'Ctrl+KeyC': 'занято редактированием текста (копировать)',
  'Meta+KeyC': 'занято редактированием текста (копировать)',
  'Ctrl+Shift+KeyC': 'занято редактированием текста (копировать)',
  'Ctrl+KeyX': 'занято редактированием текста (вырезать)',
  'Meta+KeyX': 'занято редактированием текста (вырезать)',
  'Ctrl+KeyV': 'занято редактированием текста (вставить)',
  'Meta+KeyV': 'занято редактированием текста (вставить)',
  'Ctrl+Shift+KeyV': 'занято редактированием текста (вставить без форматирования)',
  'Meta+Shift+KeyV': 'занято редактированием текста (вставить без форматирования)',
  'Ctrl+KeyZ': 'занято редактированием текста (отменить)',
  'Meta+KeyZ': 'занято редактированием текста (отменить)',
  'Ctrl+Shift+KeyZ': 'занято редактированием текста (повторить)',
  'Meta+Shift+KeyZ': 'занято редактированием текста (повторить)',
  'Ctrl+KeyY': 'занято редактированием текста (повторить)',
  'Meta+KeyY': 'занято редактированием текста (повторить)',

  // Browser windows, tabs, search, bookmarks, reload, zoom, DevTools (Windows/Linux & macOS)
  'Ctrl+KeyN': 'занято браузером (новое окно)',
  'Meta+KeyN': 'занято браузером (новое окно)',
  'Ctrl+KeyT': 'занято браузером (новая вкладка)',
  'Meta+KeyT': 'занято браузером (новая вкладка)',
  'Meta+KeyW': 'занято браузером (закрыть вкладку)',
  'Ctrl+Shift+KeyN': 'занято браузером (окно инкогнито)',
  'Meta+Shift+KeyN': 'занято браузером (окно инкогнито)',
  'Ctrl+Shift+KeyT': 'занято браузером (открыть закрытую вкладку)',
  'Meta+Shift+KeyT': 'занято браузером (открыть закрытую вкладку)',
  'Ctrl+Shift+KeyW': 'занято браузером (закрыть окно)',
  'Meta+Shift+KeyW': 'занято браузером (закрыть окно)',
  'Ctrl+KeyD': 'занято браузером (закладка)',
  'Meta+KeyD': 'занято браузером (закладка)',
  'Ctrl+Shift+KeyD': 'занято браузером (закладки)',
  'Meta+Shift+KeyD': 'занято браузером (закладки)',
  'Ctrl+Shift+KeyB': 'занято браузером (панель закладок)',
  'Meta+Shift+KeyB': 'занято браузером (панель закладок)',
  'Ctrl+KeyF': 'занято браузером (поиск на странице)',
  'Meta+KeyF': 'занято браузером (поиск на странице)',
  'Ctrl+KeyG': 'занято браузером (следующий результат поиска)',
  'Meta+KeyG': 'занято браузером (следующий результат поиска)',
  'Ctrl+Shift+KeyG': 'занято браузером (предыдущий результат поиска)',
  'Meta+Shift+KeyG': 'занято браузером (предыдущий результат поиска)',
  'Ctrl+KeyE': 'занято браузером (строка поиска)',
  'Ctrl+KeyK': 'занято браузером (строка поиска)',
  'Meta+KeyK': 'занято браузером (строка поиска)',
  'Ctrl+KeyL': 'занято браузером (адресная строка)',
  'Meta+KeyL': 'занято браузером (адресная строка)',
  'Alt+KeyD': 'занято браузером (адресная строка)',
  'Ctrl+KeyR': 'занято браузером (обновление страницы)',
  'Meta+KeyR': 'занято браузером (обновление страницы)',
  'Ctrl+Shift+KeyR': 'занято браузером (обновление страницы)',
  'Meta+Shift+KeyR': 'занято браузером (обновление страницы)',
  'Ctrl+F5': 'занято браузером (обновление страницы)',
  'Ctrl+KeyH': 'занято браузером (история)',
  'Ctrl+KeyO': 'занято браузером (открыть файл)',
  'Meta+KeyO': 'занято браузером (открыть файл)',
  'Ctrl+KeyP': 'занято браузером (печать)',
  'Meta+KeyP': 'занято браузером (печать)',
  'Ctrl+Shift+KeyP': 'занято браузером (печать)',
  'Meta+Shift+KeyP': 'занято браузером (печать)',
  'Ctrl+KeyU': 'занято браузером (исходный код страницы)',
  'Meta+Alt+KeyU': 'занято браузером (исходный код страницы)',
  'Meta+KeyS': 'занято браузером (сохранение страницы)',
  'Ctrl+Shift+KeyA': 'занято браузером (поиск вкладок)',
  'Meta+Shift+KeyA': 'занято браузером (поиск вкладок)',
  'Ctrl+Shift+KeyI': 'занято инструментами разработчика',
  'Ctrl+Shift+KeyJ': 'занято инструментами разработчика',
  'Meta+Alt+KeyI': 'занято инструментами разработчика',
  'Meta+Alt+KeyJ': 'занято инструментами разработчика',
  'Meta+Alt+KeyC': 'занято инструментами разработчика',
  'Ctrl+Digit0': 'занято браузером (масштаб)',
  'Ctrl+Minus': 'занято браузером (масштаб)',
  'Ctrl+Equal': 'занято браузером (масштаб)',
  'Meta+Digit0': 'занято браузером (масштаб)',
  'Meta+Minus': 'занято браузером (масштаб)',
  'Meta+Equal': 'занято браузером (масштаб)',
  'Meta+Digit1': 'занято браузером (переключение вкладок)',
  'Meta+Digit2': 'занято браузером (переключение вкладок)',
  'Meta+Digit3': 'занято браузером (переключение вкладок)',
  'Meta+Digit4': 'занято браузером (переключение вкладок)',
  'Meta+Digit5': 'занято браузером (переключение вкладок)',
  'Meta+Digit6': 'занято браузером (переключение вкладок)',
  'Meta+Digit7': 'занято браузером (переключение вкладок)',
  'Meta+Digit8': 'занято браузером (переключение вкладок)',
  'Meta+Digit9': 'занято браузером (переключение вкладок)',
  'Alt+KeyF': 'занято меню браузера',
  'Alt+KeyE': 'занято меню браузера и вводом акцента на macOS',
  'Alt+Shift+KeyT': 'занято панелью браузера',
  'Alt+Shift+KeyI': 'занято браузером',

  // OS reserved shortcuts (Windows & macOS)
  'Ctrl+Shift+KeyQ': 'занято выходом из браузера',
  'Meta+KeyQ': 'занято системой (выход из приложения)',
  'Meta+KeyH': 'занято системой (скрыть окно)',
  'Meta+KeyM': 'занято системой (свернуть окно)',
  'Meta+Backquote': 'занято системой (переключение окон)',
  'Ctrl+F4': 'занято системой (закрыть вкладку)',
  'Alt+F4': 'занято системой (закрыть окно)',
  'Alt+Space': 'занято системой (меню окна)',
  'Ctrl+Space': 'занято системой (смена раскладки)',
  'Meta+Space': 'занято системой (поиск Spotlight)',
};

const parsedCache = new Map<string, ParsedVoiceHotkey | null>();

function buildCanonical(ctrl: boolean, alt: boolean, shift: boolean, meta: boolean, code: string): string {
  const parts: string[] = [];
  if (ctrl) parts.push('Ctrl');
  if (alt) parts.push('Alt');
  if (shift) parts.push('Shift');
  if (meta) parts.push('Meta');
  parts.push(code);
  return parts.join('+');
}

/** True when `e` is a bare modifier key press (Ctrl, Alt, Shift, Meta/Cmd). */
export function isModifierKeyEvent(e: Pick<VoiceHotkeyEvent, 'key' | 'code'>): boolean {
  return (!!e.code && MODIFIER_CODES.has(e.code)) || MODIFIER_KEYS.has(e.key);
}

/** Resolves physical `KeyboardEvent.code`, falling back to EN/RU `key` only when `code` is missing. */
export function resolveVoiceKeyCode(e: Pick<VoiceHotkeyEvent, 'key' | 'code'>): string | null {
  if (e.code) return Object.hasOwn(CODE_LABELS, e.code) ? e.code : null;
  const k = e.key;
  if (!k) return null;
  if (k.length === 1) {
    const low = k.toLowerCase();
    if (low >= 'a' && low <= 'z') return `Key${low.toUpperCase()}`;
    if (low >= '0' && low <= '9') return `Digit${low}`;
    if (Object.hasOwn(RU_KEY_TO_CODE, low)) return RU_KEY_TO_CODE[low];
    if (Object.hasOwn(SYMBOL_KEY_TO_CODE, k)) return SYMBOL_KEY_TO_CODE[k];
    return null;
  }
  const upper = k.toUpperCase();
  if (/^F(?:[1-9]|1[0-2])$/.test(upper)) return upper;
  if (k === 'Spacebar') return 'Space';
  return null;
}

/**
 * Parses a canonical shortcut string (e.g. `Alt+KeyQ`, `Ctrl+Shift+Space`).
 * Returns null if the string is malformed, has duplicate modifiers, lacks Ctrl/Alt/Meta, or uses an unsupported key.
 */
export function parseVoiceHotkey(raw: unknown): ParsedVoiceHotkey | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return null;
  if (parsedCache.has(trimmed)) return parsedCache.get(trimmed)!;
  const parts = trimmed.split('+');
  if (parts.length < 2 || parts.length > 5) {
    parsedCache.set(trimmed, null);
    return null;
  }
  let ctrl = false;
  let alt = false;
  let shift = false;
  let meta = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i].toLowerCase();
    if (mod === 'ctrl' || mod === 'control') {
      if (ctrl) return cacheNull(trimmed);
      ctrl = true;
    } else if (mod === 'alt' || mod === 'option') {
      if (alt) return cacheNull(trimmed);
      alt = true;
    } else if (mod === 'shift') {
      if (shift) return cacheNull(trimmed);
      shift = true;
    } else if (mod === 'meta' || mod === 'cmd' || mod === 'command') {
      if (meta) return cacheNull(trimmed);
      meta = true;
    } else {
      return cacheNull(trimmed);
    }
  }
  if (!ctrl && !alt && !meta) return cacheNull(trimmed);
  const code = parts[parts.length - 1];
  if (!Object.hasOwn(CODE_LABELS, code)) return cacheNull(trimmed);
  const canonical = buildCanonical(ctrl, alt, shift, meta, code);
  const parsed: ParsedVoiceHotkey = { ctrl, alt, shift, meta, code, canonical };
  parsedCache.set(trimmed, parsed);
  if (canonical !== trimmed) parsedCache.set(canonical, parsed);
  return parsed;
}

function cacheNull(key: string): null {
  parsedCache.set(key, null);
  return null;
}

/** Formats a canonical shortcut for the person (`Alt+Q` on Windows/Linux, `Option+Q` on macOS). */
export function formatVoiceHotkey(raw: string | null | undefined, mac = false): string {
  if (!raw || raw === VOICE_HOTKEY_OFF) return 'Выключено';
  const parsed = parseVoiceHotkey(raw);
  if (!parsed) return raw;
  const parts: string[] = [];
  if (parsed.ctrl) parts.push('Ctrl');
  if (parsed.alt) parts.push(mac ? 'Option' : 'Alt');
  if (parsed.shift) parts.push('Shift');
  if (parsed.meta) parts.push(mac ? 'Cmd' : 'Win');
  parts.push(CODE_LABELS[parsed.code] ?? parsed.code);
  return parts.join('+');
}

/** Formats currently held modifiers while capturing a custom shortcut (`Ctrl+Shift+…`). */
export function formatVoiceHotkeyModifiers(
  e: Pick<VoiceHotkeyEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>,
  mac = false,
): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.altKey) parts.push(mac ? 'Option' : 'Alt');
  if (e.shiftKey) parts.push('Shift');
  if (e.metaKey) parts.push(mac ? 'Cmd' : 'Win');
  return parts.length ? `${parts.join('+')}+…` : '';
}

/** True when `canonical` is one of the built-in presets. */
export function isVoiceHotkeyPreset(canonical: string | null | undefined): canonical is VoiceHotkeyPreset {
  return typeof canonical === 'string' && (VOICE_HOTKEY_PRESETS as readonly string[]).includes(canonical);
}

/** Returns why `hotkey` conflicts with QED, text editing, browser or OS, or null when it is safe. */
export function voiceHotkeyConflict(hotkey: string | ParsedVoiceHotkey, mac = false): string | null {
  const parsed = typeof hotkey === 'string' ? parseVoiceHotkey(hotkey) : hotkey;
  if (!parsed) return 'неверное сочетание клавиш → выбери из списка или задай с Ctrl или Alt';
  const reason = Object.hasOwn(CONFLICTS, parsed.canonical) ? CONFLICTS[parsed.canonical] : null;
  if (!reason) return null;
  return `${formatVoiceHotkey(parsed.canonical, mac)} ${reason} → выбери другое сочетание`;
}

/**
 * Validates a setting value for `PATCH /api/voice` or custom capture.
 * `null`, `''` and `'off'` disable the shortcut (`value: null`); otherwise returns canonical string or refusal text.
 */
export function validateVoiceHotkey(
  raw: unknown,
  mac = false,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === '' || raw === VOICE_HOTKEY_OFF) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'сочетание клавиш должно быть строкой или выключено' };
  const parsed = parseVoiceHotkey(raw);
  if (!parsed) {
    return {
      ok: false,
      error: mac
        ? 'нужно сочетание с Ctrl, Option или Cmd и буквой, цифрой или пробелом'
        : 'нужно сочетание с Ctrl или Alt и буквой, цифрой или пробелом',
    };
  }
  const conflict = voiceHotkeyConflict(parsed, mac);
  if (conflict) return { ok: false, error: conflict };
  return { ok: true, value: parsed.canonical };
}

/** Converts a live `keydown` event during custom shortcut capture into a validated hotkey, modifier wait, or refusal. */
export function captureVoiceHotkey(
  e: VoiceHotkeyEvent,
  mac = false,
): { kind: 'modifier' } | { kind: 'hotkey'; parsed: ParsedVoiceHotkey } | { kind: 'invalid'; reason: string } {
  if (e.isComposing || e.keyCode === 229) {
    return { kind: 'invalid', reason: 'заверши ввод символа и нажми сочетание снова' };
  }
  if (isModifierKeyEvent(e)) return { kind: 'modifier' };
  const code = resolveVoiceKeyCode(e);
  if (!code) {
    return {
      kind: 'invalid',
      reason: mac
        ? 'эта клавиша не подходит → нажми букву, цифру или пробел с Ctrl, Option или Cmd'
        : 'эта клавиша не подходит → нажми букву, цифру или пробел с Ctrl или Alt',
    };
  }
  if (!e.ctrlKey && !e.altKey && !e.metaKey) {
    return {
      kind: 'invalid',
      reason: mac
        ? 'добавь Ctrl, Option или Cmd → клавиша без модификатора мешает набору текста'
        : 'добавь Ctrl или Alt → клавиша без модификатора мешает набору текста',
    };
  }
  const canonical = buildCanonical(e.ctrlKey, e.altKey, e.shiftKey, e.metaKey, code);
  const parsed = parseVoiceHotkey(canonical);
  if (!parsed) return { kind: 'invalid', reason: 'сочетание не распознано → нажми другое' };
  const conflict = voiceHotkeyConflict(parsed, mac);
  if (conflict) return { kind: 'invalid', reason: conflict };
  return { kind: 'hotkey', parsed };
}

/**
 * Checks whether `e` matches the configured canonical voice hotkey.
 * Ignores IME composition and matches by physical `e.code` so RU and EN layouts work identically.
 */
export function matchesVoiceHotkey(e: VoiceHotkeyEvent, canonical: string | null | undefined): boolean {
  if (!canonical || canonical === VOICE_HOTKEY_OFF) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  const parsed = parseVoiceHotkey(canonical);
  if (!parsed) return false;
  if (e.ctrlKey !== parsed.ctrl || e.altKey !== parsed.alt || e.shiftKey !== parsed.shift || e.metaKey !== parsed.meta) {
    return false;
  }
  const code = resolveVoiceKeyCode(e);
  return code === parsed.code;
}
