/**
 * Graph for the UI (SPEC §«HTTP/WS API»): task nodes (+ record nodes on demand), edges from cards and records.
 * Edge direction: parent child→parent; depends_on dependent→dependency; related card→target;
 * decision record→task; supersedes new record→old record. Edges to unknown nodes are dropped.
 */
import type { Graph, GraphEdge, GraphNode, SessionInfo } from '../shared/api.js';
import type { RecordStatus, SessionState, Task } from '../shared/schema.js';

// a stop on the limit (T-100) calls no one, but Claude no longer works: above the background, below «ждёт тебя»
const LIVE_PRIORITY: Record<SessionState, number> = { needs_input: 6, waiting: 5, limit: 4, background: 3, running: 2, starting: 1, ended: 0, crashed: 0 };

export function isLiveState(s: SessionState): boolean {
  return LIVE_PRIORITY[s] > 0;
}

/** Most attention-demanding live state among the task's sessions, or null. */
export function liveStateFor(task: string, sessions: SessionInfo[]): SessionState | null {
  let best: SessionState | null = null;
  for (const s of sessions) {
    if (s.task !== task || !isLiveState(s.state)) continue;
    if (!best || LIVE_PRIORITY[s.state] > LIVE_PRIORITY[best]) best = s.state;
  }
  return best;
}

/** The subset of a record the graph needs. */
export interface GraphRecord {
  id: string;
  task: string;
  title: string;
  status: RecordStatus;
  supersedes: string[];
}

export function buildGraph(tasks: Task[], records: GraphRecord[], sessions: SessionInfo[], withRecords: boolean): Graph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const ids = new Set<string>();
  const decisionsOf = new Map<string, number>();
  for (const r of records) decisionsOf.set(r.task, (decisionsOf.get(r.task) ?? 0) + 1);

  for (const t of tasks) {
    ids.add(t.id);
    nodes.push({ id: t.id, kind: 'task', label: t.title, status: t.status, live: liveStateFor(t.id, sessions), decisions: decisionsOf.get(t.id) ?? 0 });
  }
  if (withRecords) {
    for (const r of records) {
      ids.add(r.id);
      nodes.push({ id: r.id, kind: 'record', label: r.title, status: r.status, live: null, decisions: 0 });
    }
  }
  const seen = new Set<string>();
  const push = (from: string, to: string, kind: GraphEdge['kind']) => {
    if (from === to || !ids.has(from) || !ids.has(to)) return;
    const key = `${kind}|${from}|${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind });
  };
  for (const t of tasks) {
    if (t.parent) push(t.id, t.parent, 'parent');
    for (const d of t.depends_on) push(t.id, d, 'depends_on');
    for (const r of t.related) push(t.id, r, 'related');
  }
  if (withRecords) {
    for (const r of records) {
      push(r.id, r.task, 'decision');
      for (const old of r.supersedes) push(r.id, old, 'supersedes');
    }
  }
  return { nodes, edges };
}
