/**
 * An agent's conversation over the chat (ui/design/chat.md): what it was asked, its steps and its answer — the same feed,
 * read only. «←», Esc and Back on a phone return to the session (the layer is a `.menu` for the board: one Esc — one
 * layer, `App.tsx`, `boot.ts`).
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { ChatAgent } from '@shared/api';
import { toolLabel } from '@shared/labels';
import type { AgentConversation } from '../../chat/types';
import { IcArrowLeft, IcSpinner } from '../../icons2';
import { useStore } from '../../store';
import { AgentGlyph, AgentMeta } from './Agents';
import { QuickAnswersContext } from './env';
import { agentTime, buildFeed, duration } from './feed';
import { deriveQuickQuestionStates } from './quick';
import { Scroller } from './Scroller';
import { FloatingChatVoice } from './Voice';
import { useAgentEscape } from './useAgentEscape';
import { useNow } from './useNow';

/** `nested` — over another agent's conversation: «Назад» leads there, not to the chat. */
export function AgentLayer({ id, agent, chat, agents, onBack, focus, nested = false }: { id: string; agent?: ChatAgent; chat?: AgentConversation; agents: readonly ChatAgent[]; onBack: () => void; focus: boolean; nested?: boolean }) {
  const back = useRef<HTMLButtonElement>(null);
  const items = chat?.items;
  const entries = useMemo(() => buildFeed(items ?? []), [items]);
  const quickStates = useMemo(
    () => deriveQuickQuestionStates(items ?? [], [], { canSend: false, inAgent: true }),
    [items],
  );
  const running = agent?.state === 'running';
  const now = useNow(running);
  const ms = agent ? agentTime(agent, now) : 0;
  const statsOpen = useStore((s) => s.statsOpen);
  const [voiceReserve, setVoiceReserve] = useState(0);

  const layer = useAgentEscape(onBack);
  useEffect(() => {
    if (focus) back.current?.focus({ preventScroll: true });
  }, [focus, id]);

  const sub = agent ? (
    <>
      <AgentMeta state={agent.state} type={agent.type} background={agent.background} steps={agent.steps} />
      {ms ? ` · ${duration(ms)}` : ''}
    </>
  ) : (
    toolLabel('Agent')
  );

  return (
    // `menu`: the board finds open layers by this class — Esc and Back close the top one (see the file header)
    <div
      ref={layer}
      className="menu chat-layer"
      style={voiceReserve > 0 ? ({ '--reserve': `${voiceReserve}px` } as CSSProperties) : undefined}
      role="dialog"
      aria-label={`Разговор агента: ${agent?.description ?? ''}`}
    >
      <div className="cl-head">
        {/* with words: on a phone the dock's own «←» (to the board) stands right above */}
        <button ref={back} type="button" className="btn ghost cl-back" title={`${nested ? 'Назад' : 'Назад к чату'} (Esc)`} onClick={onBack}>
          <IcArrowLeft size={16} />
          {nested ? 'Назад' : 'Чат'}
        </button>
        {agent && (
          <span className="cl-glyph">
            <AgentGlyph state={agent.state} />
          </span>
        )}
        <div className="cl-title">
          <span className="cl-desc">{agent?.description ?? 'Агент'}</span>
          <span className="cl-sub">{sub}</span>
        </div>
      </div>
      <QuickAnswersContext.Provider value={quickStates}>
        <Scroller
          resetKey={id}
          inAgent
          entries={entries}
          agents={agents}
          top={chat?.more ? <div className="cs quiet">Показаны последние шаги агента</div> : null}
          empty={items == null ? <div className="chat-empty">Загружаю разговор агента…</div> : null}
          tail={
            running ? (
              <div className="cw">
                <span className="cw-ic">
                  <IcSpinner size={14} className="spin" />
                </span>
                <span className="cw-word">Агент работает</span>
                <span className="cw-time">{duration(ms)}</span>
              </div>
            ) : (
              <div className="cw idle" aria-hidden="true" />
            )
          }
          overlay={!statsOpen ? <FloatingChatVoice onReserve={setVoiceReserve} /> : null}
        />
      </QuickAnswersContext.Provider>
    </div>
  );
}
