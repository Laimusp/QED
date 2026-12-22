/**
 * Agents (ui/design/chat.md): where Claude started one, a light card in the feed — what it does, how long, its last step;
 * a click shows its result in place and leads to its conversation. All agents of the session — the list over the field
 * («Агенты · 2 работают»): working ones first.
 */
import { memo, useState } from 'react';
import type { AgentKind, ChatAgent, ChatAgentItem, ChatAgentState } from '@shared/api';
import { AGENT_LABEL, CHAT_AGENT_STATE_LABEL, plural, toolLabel } from '@shared/labels';
import { IcCheck, IcChevronRight, IcSpinner, IcStateNeedsInput, IcStop } from '../../icons2';
import { ChatMarkdown } from './ChatMarkdown';
import { ChatFiles } from './Files';
import { useChatEnv } from './env';
import { agentCounts, agentRows, agentTime, duration } from './feed';
import { useNow } from './useNow';

/** The state of an agent as a small glyph: a turning ring, an attention mark, a check, a red dot, a square. */
export function AgentGlyph({ state }: { state: ChatAgentState }) {
  const title = CHAT_AGENT_STATE_LABEL[state];
  switch (state) {
    case 'running':
      return <IcSpinner size={14} className="spin ag-glyph" title={title} />;
    case 'needs_input':
      return <IcStateNeedsInput size={16} className="ag-glyph needs" title={title} />;
    case 'done':
      return <IcCheck size={16} className="ag-glyph done" title={title} />;
    case 'failed':
      return (
        <span className="ag-glyph dotwrap" title={title}>
          <span className="dot8 err" />
        </span>
      );
    case 'stopped':
      return <IcStop size={16} className="ag-glyph stopped" title={title} />;
  }
}

/** Short redacted permission/wait summary shown on the parent plaque when a live child waits for confirmation (T-349). */
export function agentPermissionSummary(agent: ChatAgent | undefined): string {
  if (!agent || agent.state !== 'needs_input') return '';
  if (agent.permission) {
    const label = toolLabel(agent.permission.tool);
    return agent.permission.title ? `${label}: ${agent.permission.title}` : label;
  }
  return agent.needs_input_reason || 'подтверди действие';
}

/** Claude Code's ordinary agent: its type says nothing to the person — only a special one (Explore, Plan…) is named. */
const PLAIN_TYPE = 'general-purpose';

/**
 * «закончил · Explore · в фоне · 14 шагов»: the state word first — it never wraps away at the end of a long line;
 * the type only when it is a special one, in Claude's terracotta as the agent's glyph («Глина»).
 */
export function AgentMeta({
  state,
  type,
  background,
  steps,
  program,
  model,
}: {
  state: ChatAgentState;
  type: string;
  background: boolean;
  steps: number | undefined;
  program?: AgentKind;
  model?: string;
}) {
  const envLabel = program ? AGENT_LABEL[program] : '';
  const modelText = model && model !== envLabel ? model : '';
  const rest = [modelText, background ? 'в фоне' : '', steps ? `${steps} ${plural(steps, ['шаг', 'шага', 'шагов'])}` : ''].filter(Boolean);
  return (
    <>
      {CHAT_AGENT_STATE_LABEL[state]}
      {envLabel && (
        <>
          {' · '}
          <span className="ag-type">{envLabel}</span>
        </>
      )}
      {type && type !== PLAIN_TYPE && (
        <>
          {' · '}
          <span className="ag-type">{type}</span>
        </>
      )}
      {rest.map((s) => ` · ${s}`).join('')}
    </>
  );
}

/** The role a live subagent was called by (T-293, `qed agent --role`): a badge before its description. */
export function RoleBadge({ role }: { role: string }) {
  return (
    <span className="chip ag-role" title={`Роль «${role}» из настроек доски`}>
      {role}
    </span>
  );
}

/** The state of an Agent call when the agent itself is not known yet (the journal names it a moment later). */
function stateOf(item: ChatAgentItem, agent: ChatAgent | undefined): ChatAgentState {
  if (agent) return agent.state;
  return item.status === 'running' ? 'running' : item.status === 'error' ? 'failed' : 'done';
}

/** An Agent call in the feed: a card of its own, or a row of the card of agents started together (`flat`). */
export const AgentCall = memo(function AgentCall({ item, agent, defaultOpen = false, flat = false }: { item: ChatAgentItem; agent?: ChatAgent; defaultOpen?: boolean; flat?: boolean }) {
  const { openAgent } = useChatEnv();
  const [open, setOpen] = useState(defaultOpen);
  const state = stateOf(item, agent);
  const running = state === 'running';
  const needsInput = state === 'needs_input';
  const now = useNow(running || needsInput);
  const ms = agent ? agentTime(agent, now) : 0;
  const desc = agent?.description || item.description;
  const isLiveChild = !!agent?.session_id;
  const expandable = !isLiveChild && (!running || !!agent);
  const expanded = expandable && open;
  const permLine = needsInput ? agentPermissionSummary(agent) : '';
  const files = state === 'done' ? (item.files?.length ? item.files : agent?.files) : undefined;
  return (
    <div className={`ca${expanded ? ' open' : ''}${flat ? ' flat' : ''}${isLiveChild ? ' live-child' : ''} st-${state}`} data-rw={item.id}>
      <button
        type="button"
        className="ca-row"
        disabled={!isLiveChild && !expandable}
        aria-expanded={expandable ? expanded : undefined}
        onClick={() => (isLiveChild && agent ? openAgent(agent.id) : setOpen((v) => !v))}
      >
        <span className="ca-glyph">
          <AgentGlyph state={state} />
        </span>
        <span className="ca-main">
          <span className="ca-desc">
            {agent?.role && <RoleBadge role={agent.role} />}
            {desc}
          </span>
          <span className="ca-meta">
            <AgentMeta state={state} type={agent?.type ?? item.type} background={agent?.background ?? item.background} steps={agent?.steps} program={agent?.program} model={agent?.model} />
            {running && agent?.last && (
              <>
                {' · '}
                <span className="ca-last">{agent.last}</span>
              </>
            )}
          </span>
          {needsInput && (
            <span className="ca-need">
              {permLine}
              {isLiveChild ? ' · открой для подтверждения' : ''}
            </span>
          )}
        </span>
        <span className="ca-time">{ms ? duration(ms) : ''}</span>
        {isLiveChild && (
          <span className="ca-open" aria-hidden="true">
            <IcChevronRight size={16} />
          </span>
        )}
      </button>
      {files && files.length > 0 && <ChatFiles files={files} itemId={item.id} />}
      {expanded && (
        <div className="ca-body">
          {agent?.result ? (
            <div className="ca-result">
              <ChatMarkdown text={agent.result} small />
            </div>
          ) : !running && (
            <div className="ca-none">Агент не оставил итога</div>
          )}
          {agent && (
            <button type="button" className="btn sm" onClick={() => openAgent(agent.id)}>
              Разговор агента
              <IcChevronRight size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** Agents Claude started one after another: one card, a row each, parted by lines. */
export const AgentGroup = memo(
  function AgentGroup({ items, agents }: { items: ChatAgentItem[]; agents: (ChatAgent | undefined)[] }) {
    return (
      <div className="ca-group">
        {items.map((it, i) => (
          <AgentCall key={it.id} item={it} agent={agents[i]} flat />
        ))}
      </div>
    );
  },
  (a, b) => a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i] && a.agents[i] === b.agents[i]),
);

/** «Агенты · 1 ждёт ответа» / «Агенты · 2 работают» / «Агенты · 5» — the words of the button over the field; `short` — a narrow field. */
export function agentsWords(agents: readonly ChatAgent[]): { needsInput: number; running: number; text: string; short: string } {
  const c = agentCounts(agents);
  if (c.needsInput) {
    return {
      needsInput: c.needsInput,
      running: c.running,
      text: `Агенты · ${c.needsInput} ${plural(c.needsInput, ['ждёт ответа', 'ждут ответа', 'ждут ответа'])}`,
      short: `Агенты · ${c.needsInput}`,
    };
  }
  if (c.running) return { needsInput: 0, running: c.running, text: `Агенты · ${c.running} ${plural(c.running, ['работает', 'работают', 'работают'])}`, short: `Агенты · ${c.running}` };
  return { needsInput: 0, running: 0, text: `Агенты · ${agents.length}`, short: `Агенты · ${agents.length}` };
}

export function AgentListRow({ agent, depth, onOpen }: { agent: ChatAgent; depth: number; onOpen: (id: string) => void }) {
  const running = agent.state === 'running';
  const needsInput = agent.state === 'needs_input';
  const now = useNow(running || needsInput);
  const ms = agentTime(agent, now);
  const permLine = needsInput ? agentPermissionSummary(agent) : '';
  return (
    <button type="button" className={`item al-row st-${agent.state}`} style={depth ? { paddingLeft: 10 + depth * 20 } : undefined} onClick={() => onOpen(agent.id)}>
      <span className="ca-glyph">
        <AgentGlyph state={agent.state} />
      </span>
      <span className="main">
        <span className="al-desc">
          {agent.role && <RoleBadge role={agent.role} />}
          {agent.description}
        </span>
        <span className="sub al-sub">
          <AgentMeta state={agent.state} type={agent.type} background={agent.background} steps={agent.steps} program={agent.program} model={agent.model} />
          {needsInput && permLine ? ` · ${permLine}` : running && agent.last ? ` · ${agent.last}` : ''}
        </span>
      </span>
      <span className="al-time">{ms ? duration(ms) : ''}</span>
    </button>
  );
}

/** The verb of a state for several agents: the labels are for one («закончил»), a count needs its plural. */
const STATE_MANY: Record<ChatAgentState, string> = {
  needs_input: 'ждут ответа',
  running: 'работают',
  done: 'закончили',
  failed: 'упали',
  stopped: 'остановлены',
};

/** «1 нужен твой ответ · 2 работают · 3 закончили · 1 упал» — the head of the list. */
export function agentStateCounts(agents: readonly ChatAgent[]): string {
  const order: ChatAgentState[] = ['needs_input', 'running', 'done', 'failed', 'stopped'];
  return order
    .map((st) => {
      const n = agents.filter((a) => a.state === st).length;
      return n ? `${n} ${n % 10 === 1 && n % 100 !== 11 ? CHAT_AGENT_STATE_LABEL[st] : STATE_MANY[st]}` : '';
    })
    .filter(Boolean)
    .join(' · ');
}

/** The list of all agents of the session, over the field; a row opens the agent's conversation. */
export function AgentsMenu({ agents, onOpen }: { agents: readonly ChatAgent[]; onOpen: (id: string) => void }) {
  const rows = agentRows(agents);
  return (
    <div className="menu chat-agents" role="menu" aria-label="Агенты">
      <div className="al-head">
        <span>Агенты</span>
        <span className="al-count">{agentStateCounts(agents)}</span>
      </div>
      <div className="al-list">
        {rows.map((r) => (
          <AgentListRow key={r.agent.id} agent={r.agent} depth={r.depth} onOpen={onOpen} />
        ))}
      </div>
    </div>
  );
}
