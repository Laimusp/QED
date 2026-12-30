/**
 * Live interactive chat layer for a child inter-environment subagent (T-274, D-2026-11-23-T269, T-302):
 * Mounts a real `<ChatView>` for the child session (with input Composer, Esc stop, model menu, questions and
 * nested subagent layers) while subscribing via `chatHub.watchLive(sessionId)` without creating a dock tab.
 * For Claude Code children (live PTY), also offers a «Чат | Терминал» switch (`ViewSwitch`) so interactive TUI prompts
 * are reachable directly inside the layer.
 */
import { useEffect, useRef, useState } from 'react';
import { agentOf, type ChatAgent, type ChatAgentState } from '@shared/api';
import { chatHub } from '../../chat/store';
import { useChat } from '../../chat/useChat';
import { IcArrowLeft, IcSpinner } from '../../icons2';
import { terminals } from '../../terminals';
import { useStore } from '../../store';
import { AgentGlyph, AgentMeta, RoleBadge } from './Agents';
import { ChatView } from './ChatView';
import { ViewSwitch, type SessionView } from './ViewSwitch';
import { FloatingChatVoice } from './Voice';
import { agentTime, duration } from './feed';
import { useAgentEscape } from './useAgentEscape';
import { useNow } from './useNow';

function stateFromSession(state: string | undefined, fallback: ChatAgentState): ChatAgentState {
  if (!state) return fallback;
  if (state === 'needs_input') return 'needs_input';
  if (state === 'starting' || state === 'running' || state === 'background') return 'running';
  if (state === 'crashed') return 'failed';
  if (state === 'ended') return fallback === 'failed' ? 'failed' : fallback === 'stopped' ? 'stopped' : 'done';
  return fallback === 'running' || fallback === 'needs_input' ? 'done' : fallback;
}

function LiveAgentTerminal({ sessionId }: { sessionId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    terminals.mount(sessionId, el);
    return () => terminals.unmount(sessionId, el);
  }, [sessionId]);
  return <div ref={ref} className="cl-term" aria-label="Терминал субагента" />;
}

export function LiveAgentLayer({
  sessionId,
  agent,
  onBack,
  phone,
  touch,
  nested = false,
}: {
  sessionId: string;
  agent?: ChatAgent;
  onBack: () => void;
  phone: boolean;
  touch: boolean;
  nested?: boolean;
}) {
  const [view, setView] = useState<SessionView>('chat');
  useEffect(() => setView('chat'), [sessionId]);
  useEffect(() => chatHub.watchLive(sessionId), [sessionId]);
  const chat = useChat(sessionId);

  const sessionState = chat?.model.session.state;
  const state = stateFromSession(sessionState, agent?.state ?? 'running');
  const running = state === 'running' || state === 'needs_input';
  const canStop = sessionState === 'running';
  const now = useNow(running);
  const ms = agent ? agentTime(agent, now) : 0;

  const desc = agent?.description || chat?.model.session.subagent_desc || 'Субагент';
  const role = agent?.role ?? chat?.model.session.subagent_role;
  const program = agent?.program ?? (chat ? agentOf(chat.model.session) : undefined);
  const model = agent?.model ?? chat?.model.model ?? chat?.model.session.codex_model ?? chat?.model.session.agy_model;
  // Only live Claude Code child subagents run in an interactive PTY; ended/historical and Codex/Antigravity children have no terminal
  const hasTerminal = program === 'claude' && sessionState !== 'ended' && sessionState !== 'crashed';
  const showTerm = hasTerminal && view === 'term';
  const statsOpen = useStore((s) => s.statsOpen);

  const layerRef = useAgentEscape(onBack, canStop ? chat?.actions.stop : undefined, showTerm);

  return (
    <div ref={layerRef} className="menu chat-layer live" role="dialog" aria-label={`Чат субагента: ${desc}`}>
      <div className="cl-head">
        <button type="button" className="btn ghost cl-back" title={`${nested ? 'Назад' : 'Назад к чату'} (Esc)`} onClick={onBack}>
          <IcArrowLeft size={16} />
          {nested ? 'Назад' : 'Чат'}
        </button>
        <span className="cl-glyph">
          <AgentGlyph state={state} />
        </span>
        <div className="cl-title">
          <span className="cl-desc">
            {role && <RoleBadge role={role} />}
            {desc}
          </span>
          <span className="cl-sub">
            <AgentMeta state={state} type={agent?.type ?? ''} background={agent?.background ?? false} steps={agent?.steps} program={program} model={model} />
            {ms ? ` · ${duration(ms)}` : ''}
          </span>
        </div>
        {hasTerminal && <ViewSwitch view={view} compact={phone} onChange={setView} />}
      </div>
      <div className="cl-live">
        <div className="cl-chat" hidden={showTerm}>
          {chat ? (
            <ChatView model={chat.model} actions={chat.actions} phone={phone} touch={touch} visible={!showTerm} inLayer onLayerBack={onBack} />
          ) : (
            <div className="chat-empty">
              <IcSpinner size={14} className="spin" />
              Загружаю чат субагента…
            </div>
          )}
        </div>
        {showTerm && <LiveAgentTerminal sessionId={sessionId} />}
        {showTerm && !statsOpen && <FloatingChatVoice className="in-term" />}
      </div>
    </div>
  );
}
