/**
 * The row of keys under the terminal on a touch screen (ui/design/phone.md §«Ввод на телефоне»). Typing goes straight into Claude Code's input
 * through the terminal's hidden field (typing.ts): a tap on its input line opens the on-screen keyboard there, and so
 * does the keyboard button at the right end of the row — when a tap finds no input line, and again to put the keyboard
 * away. The keys send what an on-screen keyboard lacks; the last one opens the screen and history as plain text to
 * select and copy («Текст»). A press never takes the focus: an open keyboard stays open.
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react';
import { agentOf, type AgentCaps, type SessionInfo } from '@shared/api';
import {
  IcArrowDown,
  IcArrowLeft,
  IcArrowRight,
  IcArrowUp,
  IcBackspace,
  IcChevronsDown,
  IcChevronsUp,
  IcCopy,
  IcEnter,
  IcKeyboard,
  IcTab,
  IcTabBack,
  type IconProps,
} from '../icons2';
import { agentProgram, sessionCaps } from '../lib/agent';
import { REPEAT_DELAY_MS, REPEAT_KEYS, REPEAT_MS, keySequence, type TermKey } from '../lib/mobile';
import { clearAttention, isLive } from '../store';
import { terminals } from '../terminals';
import { TerminalText } from './TerminalText';

/**
 * In the order of use in Claude Code: stop it (Esc), switch the mode (Shift+Tab), pick an answer of a question (↑ ↓
 * Enter), erase, complete (Tab); the rest is further along the row — it scrolls sideways on a phone. PgUp / PgDn scroll
 * the conversation by half a screen. A key shows its glyph; a word only where there is none (esc, ^C).
 */
const KEYS: ReadonlyArray<{ key: TermKey; title: string; icon?: ComponentType<IconProps>; text?: string }> = [
  { key: 'esc', text: 'esc', title: 'Esc — прервать или закрыть' },
  { key: 'shift-tab', icon: IcTabBack, title: 'Shift+Tab — сменить режим' },
  { key: 'up', icon: IcArrowUp, title: 'Стрелка вверх' },
  { key: 'down', icon: IcArrowDown, title: 'Стрелка вниз' },
  { key: 'enter', icon: IcEnter, title: 'Enter' },
  { key: 'backspace', icon: IcBackspace, title: 'Стереть знак' },
  { key: 'tab', icon: IcTab, title: 'Tab' },
  { key: 'left', icon: IcArrowLeft, title: 'Стрелка влево' },
  { key: 'right', icon: IcArrowRight, title: 'Стрелка вправо' },
  { key: 'pgup', icon: IcChevronsUp, title: 'PgUp — пол-экрана вверх' },
  { key: 'pgdn', icon: IcChevronsDown, title: 'PgDn — пол-экрана вниз' },
  { key: 'ctrl-c', text: '^C', title: 'Ctrl+C — прервать' },
];

/** Claude Code's own keys (T-229): an agent with no modes to switch by Shift+Tab (`AGENT_CAPS.shift_tab`) — not in its row. */
const CLAUDE_ONLY: ReadonlySet<TermKey> = new Set<TermKey>(['shift-tab']);

/** The keys of the row for a session's agent: Claude Code's whole row, another's without Claude Code's own keys. */
export function keysFor(caps: Pick<AgentCaps, 'shift_tab'>): typeof KEYS {
  return caps.shift_tab ? KEYS : KEYS.filter((k) => !CLAUDE_ONLY.has(k.key));
}

/** Keeps the focus (and the on-screen keyboard) where it is when a button of the row is pressed. */
const keepFocus = (e: React.PointerEvent | React.MouseEvent): void => e.preventDefault();

/** The focus moves on the page: whether the keyboard types into a terminal's hidden field may have changed. */
function onFocusMove(onChange: () => void): () => void {
  document.addEventListener('focusin', onChange);
  document.addEventListener('focusout', onChange);
  return () => {
    document.removeEventListener('focusin', onChange);
    document.removeEventListener('focusout', onChange);
  };
}

export function TerminalKeys({ session }: { session: SessionInfo }) {
  const id = session.session_id;
  const live = isLive(session);
  const [note, setNote] = useState<string | null>(null);
  const [textOpen, setTextOpen] = useState(false);
  /** the on-screen keyboard types into this terminal (its hidden field has the focus) */
  const typing = useSyncExternalStore(onFocusMove, () => terminals.typing(id), () => false);

  // a note belongs to the session it was about
  useEffect(() => setNote(null), [id]);

  const press = (key: TermKey): void => {
    if (!live) return;
    const seq = keySequence(key, terminals.modes(id) ?? { applicationCursorKeysMode: false });
    if (!terminals.input(id, seq)) {
      setNote('Нет связи с ПК: клавиша не дошла');
      return;
    }
    setNote(null);
    clearAttention(id);
  };

  const caps = sessionCaps(session);
  const keyboard = typing ? 'Убрать клавиатуру' : `Клавиатура — набор в строку ${agentProgram(agentOf(session))}`;

  return (
    <div className="term-keys">
      {/* floats over the terminal: the row keeps its height, and the terminal its rows */}
      {note && (
        <div className="tk-note" role="status">
          {note}
        </div>
      )}
      <div className="tk-scroll" role="toolbar" aria-label="Клавиши терминала">
        {keysFor(caps).map((k) => (
          <KeyButton key={k.key} k={k.key} title={k.title} disabled={!live} onPress={press}>
            {k.icon ? <k.icon /> : k.text}
          </KeyButton>
        ))}
        <button
          type="button"
          className="tk-key"
          tabIndex={-1}
          title="Текст экрана и истории — выделить и скопировать"
          aria-label="Текст экрана и истории — выделить и скопировать"
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => setTextOpen(true)}
        >
          <IcCopy />
        </button>
      </div>
      {/* outside the scrolling keys: the way to the keyboard is always in reach */}
      <div className="tk-side">
        <button
          type="button"
          className={`tk-key tk-kbd${typing ? ' on' : ''}`}
          tabIndex={-1}
          disabled={!live}
          title={keyboard}
          aria-label="Клавиатура"
          aria-pressed={typing}
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => {
            if (typing) terminals.closeKeyboard(id);
            else if (terminals.openKeyboard(id)) setNote(null);
          }}
        >
          <IcKeyboard />
        </button>
      </div>
      {textOpen && <TerminalText id={id} onClose={() => setTextOpen(false)} />}
    </div>
  );
}

/**
 * A key of the row: a tap sends it once; ⌫, the arrows and the pages repeat while held, as on a keyboard. The row
 * scrolls sideways: a press that turns into a swipe sends nothing (the browser cancels the pointer, no click follows).
 */
function KeyButton({ k, title, disabled, onPress, children }: { k: TermKey; title: string; disabled: boolean; onPress: (k: TermKey) => void; children: React.ReactNode }) {
  const wait = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tick = useRef<ReturnType<typeof setInterval> | null>(null);
  /** the key already repeated while held: the click of its release is not one more press */
  const repeated = useRef(false);
  const stop = (): void => {
    if (wait.current) clearTimeout(wait.current);
    if (tick.current) clearInterval(tick.current);
    wait.current = null;
    tick.current = null;
  };
  useEffect(() => stop, []);
  return (
    <button
      type="button"
      className="tk-key"
      tabIndex={-1}
      disabled={disabled}
      title={title}
      aria-label={title}
      onPointerDown={(e) => {
        keepFocus(e);
        repeated.current = false;
        stop();
        if (!REPEAT_KEYS.has(k)) return;
        wait.current = setTimeout(() => {
          repeated.current = true;
          onPress(k);
          tick.current = setInterval(() => onPress(k), REPEAT_MS);
        }, REPEAT_DELAY_MS);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onMouseDown={keepFocus}
      onClick={() => {
        if (repeated.current) {
          repeated.current = false;
          return;
        }
        onPress(k);
      }}
    >
      {children}
    </button>
  );
}
