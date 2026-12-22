/**
 * The entries of a feed — the session's or an agent's. Each is memoized by its item: a new item, a call that ended,
 * an agent that took a step re-render that entry only. Off screen an entry is not laid out (`content-visibility`).
 */
import { memo } from 'react';
import type { ChatAgent, ChatItem } from '@shared/api';
import { AgentCall, AgentGroup } from './Agents';
import { PlanCard, QuestionCard } from './Cards';
import { agentOf, type FeedEntry } from './feed';
import { LocalBubble, NoteLine, TextBlock, UserMessage } from './Messages';
import { ToolGroup, ToolRow } from './Tools';

function ItemView({ item, agent, inAgent }: { item: ChatItem; agent?: ChatAgent; inAgent: boolean }) {
  switch (item.kind) {
    case 'user':
      return <UserMessage item={item} task={inAgent} />;
    case 'text':
      return <TextBlock item={item} inAgent={inAgent} />;
    case 'tool':
      return <ToolRow item={item} />;
    case 'agent':
      return <AgentCall item={item} agent={agent} />;
    case 'question':
      return <QuestionCard item={item} />;
    case 'plan':
      return <PlanCard item={item} />;
    case 'note':
      return <NoteLine item={item} />;
  }
}

function kindClass(e: FeedEntry): string {
  if (e.k === 'local') return 'user';
  if (e.k === 'tools') return 'tool';
  if (e.k === 'agents') return 'agent';
  return e.item.kind;
}

function same(a: FeedEntry, b: FeedEntry): boolean {
  if (a.k !== b.k || a.gap !== b.gap || a.id !== b.id) return false;
  if (a.k === 'item') return a.item === (b as typeof a).item;
  if (a.k === 'local') return a.msg === (b as typeof a).msg;
  const bi: readonly unknown[] = (b as typeof a).items;
  const ai: readonly unknown[] = a.items;
  return ai.length === bi.length && ai.every((x, i) => x === bi[i]);
}

const sameList = (a: readonly unknown[] | undefined, b: readonly unknown[] | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));

function EntryBody({ entry, agent, agentList, inAgent }: { entry: FeedEntry; agent?: ChatAgent; agentList?: (ChatAgent | undefined)[]; inAgent: boolean }) {
  switch (entry.k) {
    case 'item':
      return <ItemView item={entry.item} agent={agent} inAgent={inAgent} />;
    case 'tools':
      return <ToolGroup items={entry.items} />;
    case 'agents':
      return <AgentGroup items={entry.items} agents={agentList ?? []} />;
    case 'local':
      return <LocalBubble msg={entry.msg} />;
  }
}

const Entry = memo(
  function Entry(p: { entry: FeedEntry; agent?: ChatAgent; agentList?: (ChatAgent | undefined)[]; inAgent: boolean }) {
    return (
      <div className={`ce ${kindClass(p.entry)}`} data-id={p.entry.id} style={p.entry.gap ? { marginTop: p.entry.gap } : undefined}>
        <EntryBody {...p} />
      </div>
    );
  },
  (a, b) => a.agent === b.agent && a.inAgent === b.inAgent && sameList(a.agentList, b.agentList) && same(a.entry, b.entry),
);

/** `inAgent` — an agent's conversation: its «user» lines are Claude's task for it, not the person's words. */
export function FeedList({ entries, agents, inAgent = false }: { entries: readonly FeedEntry[]; agents: readonly ChatAgent[]; inAgent?: boolean }) {
  return (
    <>
      {entries.map((e) => (
        <Entry
          key={e.id}
          entry={e}
          inAgent={inAgent}
          agent={e.k === 'item' && e.item.kind === 'agent' ? agentOf(e.item, agents) : undefined}
          agentList={e.k === 'agents' ? e.items.map((it) => agentOf(it, agents)) : undefined}
        />
      ))}
    </>
  );
}
