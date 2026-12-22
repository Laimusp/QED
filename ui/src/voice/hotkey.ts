/**
 * Runtime coordination for the chat voice recording hotkey (T-346):
 * - tracks whether «Настройки → Голосовой ввод» is currently capturing a custom shortcut so global board shortcuts
 *   (`App.tsx`) and modal Esc dismissal (`Settings.tsx`) yield to the capture box;
 * - pure decision logic (`chatVoiceHotkeyAction`) for when a matching keydown in an open chat starts, stops, cancels
 *   or ignores recording without interfering with external inputs, modals, menus or terminals.
 */

let capturing = false;

/** True while the settings hotkey row is waiting for the person to press a custom combination. */
export function isVoiceHotkeyCapturing(): boolean {
  return capturing;
}

export function setVoiceHotkeyCapturing(on: boolean): void {
  capturing = on;
}

export type ChatVoicePhase = 'idle' | 'starting' | 'recording' | 'busy';

export interface ChatVoiceHotkeyGuard {
  /** This chat view is currently on screen and not covered by an agent layer (or terminal). */
  active: boolean;
  /** The composer field is shown (not ended / crashed / needs_input). */
  shown: boolean;
  /** The session accepts messages or a question/plan answer right now. */
  can: boolean;
  /** The server supports voice input (`s.voice !== null`). */
  voiceEnabled: boolean;
  /** Current voice recorder phase for this chat. */
  phase: ChatVoicePhase;
  /** Custom shortcut capture in Settings is active. */
  capturing: boolean;
  /** A modal `<dialog open>` is currently open over the board. */
  dialogOpen: boolean;
  /** Focus or event target is inside an xterm terminal. */
  inTerminal: boolean;
  /** Focus or event target is inside an input/textarea/select/contenteditable outside this chat composer. */
  inExternalInput: boolean;
  /** A menu dropdown outside or inside the composer (other than an ancestor `.chat-layer`) is open. */
  hasOtherMenu: boolean;
  /** Rewind confirmation overlay is open over the composer. */
  rewinding: boolean;
}

export type ChatVoiceHotkeyAction = 'ignore' | 'start' | 'stop' | 'cancel' | 'swallow';

/**
 * Decides what pressing the configured voice hotkey should do for an open chat composer.
 * Pure function so every edge case (modals, external fields, terminals, menus, active recording) is unit-tested in node.
 */
export function chatVoiceHotkeyAction(g: ChatVoiceHotkeyGuard): ChatVoiceHotkeyAction {
  if (!g.active || g.capturing || g.dialogOpen || g.inTerminal || g.inExternalInput) return 'ignore';
  if (g.phase === 'recording') return 'stop';
  if (g.phase === 'starting') return 'cancel';
  if (g.phase === 'busy') return 'swallow';
  if (!g.shown || !g.can || !g.voiceEnabled || g.hasOtherMenu || g.rewinding) return 'ignore';
  return 'start';
}

/** True when `target` is a text input / editable control outside `composer`. */
export function isExternalEditableTarget(target: EventTarget | null, composer: HTMLElement | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const editable =
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable ||
    !!target.closest('[contenteditable="true"], [contenteditable=""]');
  if (!editable) return false;
  return !composer || !composer.contains(target);
}
