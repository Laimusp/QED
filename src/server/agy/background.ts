/**
 * Active background work of an Antigravity session (T-262): commands (`run_command`), subagents (`invoke_subagent`,
 * `browser_subagent`), timers/schedules (`schedule`) and workflows (`run_workflow`) that stay `in_progress`/`pending`
 * past the end of a turn and will wake Antigravity later with their result.
 *
 * Emits `background_tasks` entries in the same shape Claude Code's Stop hook uses (`src/shared/schema.ts`
 * `awaitedWork` / `backgroundEntries`), so QED's stop logic, session file diagnostics, UI labels («ждёт фоновую
 * команду», «ждёт субагентов», «ждёт таймер») and T-077/T-209/T-215 rules work identically for Antigravity:
 * - `run_command` with `IsDaemon: true` → `server` (left running, not awaited);
 * - `run_command` otherwise → `shell` with its `CommandLine` (schema.ts `opensForever` still filters dev servers);
 * - `schedule` with `IsDaemon: true` → `watch` (standing cron, not awaited); otherwise → `wakeup` («ждёт таймер»);
 * - `invoke_subagent` / `browser_subagent` → `subagent` («ждёт субагентов»). agy 1.5.14 closes a spawn's call within
 *   milliseconds with nothing in it while the subagent works on (T-271, live 23.11): with `followAgents` such a spawn
 *   stays tracked (`spawned`) until the session, reading agy's files of its subagents (subagents.ts), ends it
 *   (`agentsEnded`);
 * - `run_workflow` → `workflow` («ждёт субагентов»).
 */
import { BACKGROUND_SERVER, BACKGROUND_WAKEUP, BACKGROUND_WATCH, shorten } from '../../shared/labels.js';
import { LIMITS, awaitedWork } from '../../shared/schema.js';
import { isObj, str } from './items.js';

type Obj = Record<string, unknown>;

const MAX_COMMAND_CHARS = 1000;
const MAX_ACTIVE = 500;

export interface AgyBackgroundEntry {
  id: string;
  type: string;
  status: 'running';
  command?: string;
  description?: string;
}

export interface BackgroundChange {
  /** the update belongs to a background-capable tool */
  tracked: boolean;
  /** an active entry finished (`completed` / `failed`) */
  ended: boolean;
  /** the finished entry was work QED waited for (not a daemon/dev-server/standing cron) */
  wasAwaited: boolean;
}

interface TrackedCall {
  id: string;
  name: string;
  kind: string;
  args: Obj;
  title: string;
  /** a subagent whose spawn's call ended with nothing in it: it works on until `agentsEnded` */
  spawned?: boolean;
  /** ms of its first word */
  atMs: number;
}

/** The text a call's update brings back (`content` text parts, `rawOutput.output`). */
function resultText(u: Obj): string {
  const parts = Array.isArray(u.content) ? u.content : [];
  const text = parts
    .filter(isObj)
    .map((p) => (p.type === 'content' && isObj(p.content) ? str(p.content.text) : ''))
    .join('');
  return text || (isObj(u.rawOutput) ? str(u.rawOutput.output) : '');
}

const SUBAGENTS = new Set(['invoke_subagent', 'browser_subagent']);

function pick(o: Obj, ...keys: string[]): string {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? '';
}

export function isDaemon(args: Obj): boolean {
  return args.IsDaemon === true || args.isDaemon === true || args.is_daemon === true;
}

export function isBackgroundTool(name: string, kind: string): boolean {
  return name === 'run_command' || kind === 'execute' || SUBAGENTS.has(name) || name === 'schedule' || name === 'run_workflow';
}

function buildEntry(call: TrackedCall): AgyBackgroundEntry {
  const { id, name, kind, args, title } = call;
  if (name === 'run_command' || kind === 'execute') {
    const command = (pick(args, 'CommandLine', 'Command', 'command') || title).slice(0, MAX_COMMAND_CHARS);
    const summary = firstLine(pick(args, 'toolSummary', 'Description'));
    const entry: AgyBackgroundEntry = { id, type: isDaemon(args) ? BACKGROUND_SERVER : 'shell', status: 'running' };
    if (command.trim()) entry.command = command;
    if (summary) entry.description = shorten(summary, LIMITS.backgroundTextChars);
    return entry;
  }
  if (SUBAGENTS.has(name)) {
    const desc = firstLine(pick(args, 'Prompt', 'Task', 'Role', 'Description', 'Message', 'Instructions', 'task', 'prompt') || title);
    const entry: AgyBackgroundEntry = { id, type: 'subagent', status: 'running' };
    if (desc) entry.description = shorten(desc, LIMITS.backgroundTextChars);
    return entry;
  }
  if (name === 'schedule') {
    const dur = typeof args.DurationSeconds === 'number' && Number.isFinite(args.DurationSeconds) ? `таймер ${args.DurationSeconds} с` : '';
    const desc = firstLine(pick(args, 'Prompt', 'CronExpression') || dur || title);
    const entry: AgyBackgroundEntry = { id, type: isDaemon(args) ? BACKGROUND_WATCH : BACKGROUND_WAKEUP, status: 'running' };
    if (desc) entry.description = shorten(desc, LIMITS.backgroundTextChars);
    return entry;
  }
  const desc = firstLine(pick(args, 'Description', 'Name', 'Workflow', 'WorkflowName') || title);
  const entry: AgyBackgroundEntry = { id, type: 'workflow', status: 'running' };
  if (desc) entry.description = shorten(desc, LIMITS.backgroundTextChars);
  return entry;
}

function entryAwaited(entry: AgyBackgroundEntry): boolean {
  return awaitedWork({ background_tasks: [entry] }).length > 0;
}

export class AgyBackground {
  private readonly active = new Map<string, TrackedCall>();
  /** a spawn's call that ends with nothing in it does not end its subagent (the session follows agy's files) */
  private readonly followAgents: boolean;

  constructor(o: { followAgents?: boolean } = {}) {
    this.followAgents = o.followAgents === true;
  }

  get size(): number {
    return this.active.size;
  }

  /** Applies one `tool_call` or `tool_call_update` payload (live or replayed from the journal); `atMs` — its time. */
  onUpdate(u: Obj, atMs = Date.now()): BackgroundChange {
    const id = str(u.toolCallId);
    if (!id) return { tracked: false, ended: false, wasAwaited: false };
    const prev = this.active.get(id);
    const name = str(u.name) || prev?.name || '';
    const kind = str(u.kind) || prev?.kind || '';
    const status = str(u.status) || (prev ? 'in_progress' : '');
    if (!prev && !isBackgroundTool(name, kind)) return { tracked: false, ended: false, wasAwaited: false };
    if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'canceled') {
      if (!prev) return { tracked: true, ended: false, wasAwaited: false };
      if (prev.spawned) return { tracked: true, ended: false, wasAwaited: false };
      if (this.followAgents && SUBAGENTS.has(prev.name) && status === 'completed' && !resultText(u).trim()) {
        // the spawn returned at once: the subagent works on
        this.active.set(id, { ...prev, spawned: true });
        return { tracked: true, ended: false, wasAwaited: false };
      }
      const wasAwaited = entryAwaited(buildEntry(prev));
      this.active.delete(id);
      return { tracked: true, ended: true, wasAwaited };
    }
    const rawArgs = isObj(u.rawInput) ? u.rawInput : isObj(u.args) ? u.args : undefined;
    const args = rawArgs && Object.keys(rawArgs).length ? rawArgs : (prev?.args ?? {});
    const title = str(u.title) || prev?.title || '';
    this.active.set(id, { id, name, kind, args, title, atMs: prev?.atMs ?? atMs, ...(prev?.spawned ? { spawned: true } : {}) });
    if (this.active.size > MAX_ACTIVE) this.active.delete(this.active.keys().next().value!);
    return { tracked: true, ended: false, wasAwaited: false };
  }

  /** The subagents that work on past their spawn's call (`followAgents`), oldest first: their call ids and times. */
  spawned(): Array<{ id: string; atMs: number }> {
    return [...this.active.values()]
      .filter((c) => c.spawned)
      .map((c) => ({ id: c.id, atMs: c.atMs }))
      .sort((a, b) => a.atMs - b.atMs);
  }

  /** agy's files tell these spawned subagents ended: they are not awaited any more. */
  agentsEnded(ids: readonly string[]): BackgroundChange {
    let ended = false;
    let wasAwaited = false;
    for (const id of ids) {
      const c = this.active.get(id);
      if (!c?.spawned) continue;
      ended = true;
      wasAwaited ||= entryAwaited(buildEntry(c));
      this.active.delete(id);
    }
    return { tracked: ended, ended, wasAwaited };
  }

  /** Active background entries in Claude Code Stop `background_tasks` shape. */
  entries(): AgyBackgroundEntry[] {
    return [...this.active.values()].map(buildEntry);
  }

  /** true when at least one active task is awaited work (excludes daemons, dev servers and standing crons). */
  hasAwaited(): boolean {
    return awaitedWork({ background_tasks: this.entries() }).length > 0;
  }

  /** true when any active `schedule` call is running — one-shot timers and standing `IsDaemon: true` crons alike (T-312). */
  hasSchedule(): boolean {
    for (const c of this.active.values()) if (c.name === 'schedule') return true;
    return false;
  }

  clear(): void {
    this.active.clear();
  }
}
