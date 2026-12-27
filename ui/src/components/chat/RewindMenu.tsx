/**
 * The rewind of the conversation (T-078, T-212, ui/design/chat.md §«Откат разговора», ui/design/chat-rewind.md) over the
 * field: the person's messages, the newest at the bottom with the cursor on it; ↑/↓ and Enter or a press — the message;
 * then what goes: «Откатить» (the conversation), «Откатить и вернуть файлы» when Claude changed files after it. Opened
 * from the feed by the right button (`start`) — right at the confirmation for that item, the person's message or one of
 * Claude's (it stays, all after it goes; the files stay as they are). The server rewinds by Claude Code's keys to a
 * message of the person (~1 s), and starts Claude Code again on the cut conversation for an item of Claude's (a few
 * seconds); what went leaves the chat on every board, a message's text comes back into the field.
 * Esc — a step back (the confirmation → the list → closed; opened from the feed — closed), as Back on a phone; a press
 * outside closes it. The keys are the page's while it is open: the field keeps its focus.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AGENT_CAPS, type ChatItem, type DraftPaste } from '@shared/api';
import { IcSpinner } from '../../icons2';
import { agentProgram } from '../../lib/agent';
import { clock } from '../../lib/time';
import { useAgentWho, useChatEnv } from './env';
import { canRewindTo, commandsAfter, currentConversation, filesAfter, isClaudeItem, rewindQuote, rewindRows } from './rewind';

export function RewindMenu({
  items,
  start = null,
  available,
  onClose,
  onDone,
}: {
  items: readonly ChatItem[];
  /** opened from the feed (T-212): the confirmation for this item, no list */
  start?: ChatItem | null;
  available: boolean;
  onClose: () => void;
  onDone: (text: string, pastes?: DraftPaste[]) => void;
}) {
  const { actions, agent } = useChatEnv();
  const who = useAgentWho();
  const program = agentProgram(agent);
  /**
   * what the agent's rewind is (`AGENT_CAPS`): Claude Code starts again on the cut journal; Codex (T-229, T-326) reloads
   * on mid-turn cuts; Antigravity (T-254, T-326) cuts without a restart; Codex and Antigravity undo edits by diffs (T-233)
   */
  const caps = AGENT_CAPS[agent];
  const conv = currentConversation(items);
  const rows = rewindRows(items);
  const [pick, setPick] = useState(() => Math.max(0, rows.length - 1));
  const [chosen, setChosen] = useState<ChatItem | null>(start);
  const [busy, setBusy] = useState<'talk' | 'files' | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const at = Math.max(0, Math.min(pick, rows.length - 1));
  // UI1: the item chosen left the current conversation meanwhile (another board rewound or /clear started anew)
  const target = chosen && conv.some((i) => i.id === chosen.id) && canRewindTo(chosen, { turns: caps.rewind === 'turns', items }) ? chosen : null;
  const claude = !!target && isClaudeItem(target);
  // Claude Code's checkpoints cover person messages only; diff-based agents (Codex, Antigravity) revert edits after agent items too (T-326)
  const files = !!target && (!claude || caps.rewind_files === 'diffs') && filesAfter(conv, target.id);
  // what commands changed comes back for neither: the window says so where they ran
  const commands = files && commandsAfter(conv, target.id);
  const back = () => {
    if (start) onClose();
    else setChosen(null);
  };

  const go = async (withFiles: boolean) => {
    if (!target || busy) return;
    setBusy(withFiles ? 'files' : 'talk');
    const r = await actions.rewind(target.id, withFiles);
    setBusy(null);
    if (r) onDone(r.text, r.pastes);
    else onClose();
  };

  // Claude began working (a notification, another board's message): nothing to rewind now; the item opened from the
  // feed went (another board rewound past it)
  useEffect(() => {
    if (busy) return;
    if (!available || (start && !target)) onClose();
  }, [available, busy, start, target]);

  const state = useRef({ rows, at, target, busy, go, back });
  state.current = { rows, at, target, busy, go, back };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = state.current;
      if (!['Escape', 'Enter', 'ArrowUp', 'ArrowDown'].includes(e.key) || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (s.busy) return;
      if (e.key === 'Escape') {
        if (s.target) s.back();
        else onClose();
      } else if (s.target) {
        if (e.key === 'Enter') void s.go(false);
      } else if (e.key === 'Enter') {
        if (s.rows[s.at]) setChosen(s.rows[s.at]);
      } else if (s.rows.length) setPick((s.at + (e.key === 'ArrowDown' ? 1 : -1) + s.rows.length) % s.rows.length);
    };
    const onDown = (e: PointerEvent) => {
      if (!state.current.busy && box.current && !box.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [onClose]);

  // the row of ↑/↓ stays in sight; the newest at the bottom is in sight when the list opens
  useLayoutEffect(() => {
    box.current?.querySelector('.is-hover')?.scrollIntoView({ block: 'nearest' });
  }, [at, target]);

  if (target) {
    const quote = rewindQuote(target, who) || 'Сообщение из одних картинок';
    return (
      <div className="menu chat-rewind" role="dialog" aria-label="Откатить разговор" ref={box}>
        <div className="rw-head">{claude ? 'Откатить разговор до этого места?' : 'Откатить разговор до этого сообщения?'}</div>
        <div className={`rw-quote${target.kind === 'user' && target.command ? ' cmd' : ''}`}>{quote}</div>
        <div className="rw-note">
          {claude
            ? files
              ? `Всё после него уйдёт из разговора и из памяти ${who}.`
              : `Всё после него уйдёт из разговора и из памяти ${who}. Файлы останутся как есть.`
            : `Оно и всё после него уйдут из разговора и из памяти ${who}, текст вернётся в поле.`}
        </div>
        {caps.rewind_restarts &&
          (caps.rewind_files === 'diffs' ? (
            <div className="rw-note">{`При откате в середину хода ${program} ненадолго перезапустится; фоновая работа остановится.`}</div>
          ) : claude ? (
            <div className="rw-note">{`${program} перезапустится — несколько секунд; его фоновая работа остановится.`}</div>
          ) : null)}
        {commands && <div className="rw-note">{`Вернуть файлы — только правки ${who}; что менялось командами, останется как есть.`}</div>}
        <div className="rw-actions">
          <button type="button" className="btn primary sm" disabled={!!busy} onPointerDown={(e) => e.preventDefault()} onClick={() => void go(false)}>
            {busy === 'talk' && <IcSpinner size={16} className="spin" />}
            Откатить
          </button>
          {files && (
            <button
              type="button"
              className="btn sm"
              disabled={!!busy}
              title={
                claude
                  ? `Файлы, которые ${who} правил после этого места, станут такими, какими были в тот момент`
                  : `Файлы, которые ${who} правил после этого сообщения, станут такими, какими были до него`
              }
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => void go(true)}
            >
              {busy === 'files' && <IcSpinner size={16} className="spin" />}
              Откатить и вернуть файлы
            </button>
          )}
          <button type="button" className="btn ghost sm" disabled={!!busy} onPointerDown={(e) => e.preventDefault()} onClick={back}>
            {start ? 'Отмена' : 'Назад'}
          </button>
        </div>
      </div>
    );
  }
  if (!rows.length) {
    return (
      <div className="menu chat-rewind" role="dialog" aria-label="Откатить разговор" ref={box}>
        <div className="cm-note">Откатывать пока нечего</div>
      </div>
    );
  }
  return (
    <div className="menu chat-rewind" role="dialog" aria-label="Откатить разговор" ref={box}>
      <div className="rw-head">
        Откатить разговор
        <span className="rw-sub">выбери сообщение — оно и всё после него уйдут</span>
      </div>
      <div className="rw-list" role="listbox" aria-label="Сообщения">
        {rows.map((r, i) => (
          <button
            key={r.id}
            type="button"
            role="option"
            aria-selected={i === at}
            className={`item rw-row${i === at ? ' is-hover' : ''}`}
            onPointerDown={(e) => e.preventDefault()}
            onPointerMove={() => i !== at && setPick(i)}
            onClick={() => setChosen(r)}
          >
            <span className={`rw-text${r.command ? ' cmd' : ''}`}>{r.text || 'Сообщение из одних картинок'}</span>
            <span className="rw-time">{clock(r.at)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
