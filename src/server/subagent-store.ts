/**
 * Disk persistence for `parent -> child` live inter-environment subagent metadata (T-306):
 * keeps plaque metadata (`ChatAgent`, bound `tool_use`, `codex_thread`, `agy_session`, `transcript`, `cwd`, model)
 * under `<settingsDir>/subagents/` (never `.qed/sessions/` — preserves strict isolation from top-level tabs/cards/pastChats)
 * so plaques remain visible and clickable after QED server restarts and when reopening past chats.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgyEffort, ChatAgent, CodexEffort, ProfileLevel, SubagentAccessLevel, SubagentPhase, SubagentStatus, SubagentWakePolicy } from '../shared/api.js';
import { writeFileAtomic } from '../shared/store.js';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_CHILDREN_PER_PARENT = 200;

export interface PersistedSubagent {
  parent: string;
  agent: ChatAgent;
  /** Unlike a plaque, a wait distinguishes interruption by the user from a closed session. */
  status?: SubagentStatus;
  /** T-391: internal lifecycle phase (`waiting_children`, `waiting_parent`, `finalizing`, etc.). */
  phase?: SubagentPhase;
  /** T-391: wake policy (`barrier`, `each`, `manual`) and wave grouping id. */
  wake_policy?: SubagentWakePolicy;
  wave_id?: string;
  turn_gen?: number;
  /** T-391 (P1-19): original full report length when `agent.result` was truncated at `AGENT_RESULT_MAX` (full text stored in `report-<childId>.txt`). */
  full_result_chars?: number;
  pending_question?: { kind: 'question' | 'blocker'; message: string; at: string };
  request_id?: string;
  /** All parent tool_use ids bound to this child (initial launch + resumed calls, T-307). */
  tool_uses?: string[];
  cwd: string;
  root?: string;
  transcript?: string;
  codex_thread?: string;
  agy_session?: string;
  profile?: string;
  codex_model?: string;
  codex_effort?: CodexEffort;
  codex_provider?: string;
  agy_model?: string;
  agy_effort?: AgyEffort;
  agy_provider?: string;
  account_id?: string;
  /** T-408: explicit Claude model / effort / no_prompt preserved across idle sleep and restart. */
  claude_model?: string;
  claude_effort?: ProfileLevel;
  no_prompt?: boolean;
  subagent_depth?: number;
  choice_name?: string;
  instructions?: boolean;
  /** Whether the child was launched in a restricted (`read-only` or `sandbox`) mode (T-313, T-393). */
  read_only?: boolean;
  /** T-393: exact access level (`full`, `read-only`, `sandbox`); legacy `read_only: true` without this field fails closed to `sandbox`. */
  access_level?: SubagentAccessLevel;
  /** T-349: whether owner policy was `full` at launch (never escalate a `safe`-launched child across restarts). */
  read_full_access?: boolean;
  updated: string;
}

interface ParentFile {
  v: 1;
  parent: string;
  children: PersistedSubagent[];
}

interface IndexFile {
  v: 1;
  /** childId -> parentId */
  byChild: Record<string, string>;
}

function isSafeId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

function readJsonSafe<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

export class SubagentStore {
  private readonly dir: string;
  private readonly parents = new Map<string, Map<string, PersistedSubagent>>();
  private index: Map<string, string> | null = null;
  private readonly log?: (line: string) => void;

  constructor(settingsFile: string, log?: (line: string) => void) {
    this.dir = path.join(path.dirname(settingsFile), 'subagents');
    this.log = log;
  }

  private parentFile(parent: string): string {
    return path.join(this.dir, `${parent}.json`);
  }

  private indexFile(): string {
    return path.join(this.dir, 'index.json');
  }

  private fullReportFile(childId: string): string {
    return path.join(this.dir, `report-${childId}.txt`);
  }

  /** Persists a full UTF-8 child report (> `AGENT_RESULT_MAX`) separately from the plaque summary (T-391, P1-19). */
  saveFullReport(childId: string, text: string): void {
    if (!isSafeId(childId)) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileAtomic(this.fullReportFile(childId), text);
    } catch (e) {
      this.log?.(`субагенты: не удалось сохранить полный отчёт ${childId}: ${(e as Error).message}`);
    }
  }

  /** Reads a persisted full child report if present (`null` when not stored separately). */
  readFullReport(childId: string): string | null {
    if (!isSafeId(childId)) return null;
    try {
      return fs.readFileSync(this.fullReportFile(childId), 'utf8');
    } catch {
      return null;
    }
  }

  private loadIndex(): Map<string, string> {
    if (this.index) return this.index;
    const map = new Map<string, string>();
    const raw = readJsonSafe<Partial<IndexFile>>(this.indexFile());
    if (raw?.byChild && typeof raw.byChild === 'object' && !Array.isArray(raw.byChild)) {
      for (const [cid, pid] of Object.entries(raw.byChild)) {
        if (isSafeId(cid) && typeof pid === 'string' && isSafeId(pid)) map.set(cid, pid);
      }
    }
    this.index = map;
    return map;
  }

  private loadParent(parent: string): Map<string, PersistedSubagent> {
    const cached = this.parents.get(parent);
    if (cached) return cached;
    const map = new Map<string, PersistedSubagent>();
    if (!isSafeId(parent)) return map;
    const raw = readJsonSafe<Partial<ParentFile>>(this.parentFile(parent));
    if (Array.isArray(raw?.children)) {
      for (const item of raw.children) {
        if (!item || typeof item !== 'object') continue;
        const a = item.agent;
        if (!a || typeof a.id !== 'string' || !isSafeId(a.id)) continue;
        map.set(a.id, { ...item, parent, agent: { ...a } });
      }
    }
    this.parents.set(parent, map);
    return map;
  }

  private saveParent(parent: string, map: Map<string, PersistedSubagent>): void {
    if (!isSafeId(parent)) return;
    const list = [...map.values()];
    if (list.length > MAX_CHILDREN_PER_PARENT) {
      // A slow active branch must not lose its launch policy or its bindings to newer finished calls.
      const active = (r: PersistedSubagent) => Number(r.agent.state === 'running' || r.agent.state === 'needs_input');
      list.sort((a, b) => active(a) - active(b) || String(a.agent.started).localeCompare(String(b.agent.started)));
      const dropped = list.splice(0, list.length - MAX_CHILDREN_PER_PARENT);
      const idx = this.loadIndex();
      let indexDirty = false;
      for (const d of dropped) {
        map.delete(d.agent.id);
        if (idx.get(d.agent.id) === parent) {
          idx.delete(d.agent.id);
          indexDirty = true;
        }
      }
      if (indexDirty) this.saveIndex(idx);
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const body: ParentFile = { v: 1, parent, children: list };
      writeFileAtomic(this.parentFile(parent), JSON.stringify(body, null, 2));
    } catch (e) {
      this.log?.(`субагенты: не удалось сохранить историю ${parent}: ${(e as Error).message}`);
    }
  }

  private saveIndex(idx: Map<string, string>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const body: IndexFile = { v: 1, byChild: Object.fromEntries(idx) };
      writeFileAtomic(this.indexFile(), JSON.stringify(body));
    } catch (e) {
      this.log?.(`субагенты: не удалось сохранить индекс: ${(e as Error).message}`);
    }
  }

  /** Saves or updates a child subagent record under its parent. */
  upsert(rec: PersistedSubagent): void {
    if (!isSafeId(rec.parent) || !isSafeId(rec.agent.id)) return;
    const map = this.loadParent(rec.parent);
    const prev = map.get(rec.agent.id);
    // Keep any previously discovered tool_use / thread / session id if the new snapshot omits them
    const toolUses = new Set<string>();
    for (const tid of [...(prev?.tool_uses ?? []), ...(rec.tool_uses ?? [])]) if (tid) toolUses.add(tid);
    if (prev?.agent.tool_use) toolUses.add(prev.agent.tool_use);
    if (rec.agent.tool_use) toolUses.add(rec.agent.tool_use);
    const mergedAgent: ChatAgent = {
      ...rec.agent,
      ...(rec.agent.tool_use || prev?.agent.tool_use ? { tool_use: rec.agent.tool_use || prev?.agent.tool_use } : {}),
    };
    const merged: PersistedSubagent = {
      ...prev,
      ...rec,
      agent: mergedAgent,
      ...(toolUses.size ? { tool_uses: [...toolUses] } : {}),
      ...(rec.transcript || prev?.transcript ? { transcript: rec.transcript || prev?.transcript } : {}),
      ...(rec.codex_thread || prev?.codex_thread ? { codex_thread: rec.codex_thread || prev?.codex_thread } : {}),
      ...(rec.agy_session || prev?.agy_session ? { agy_session: rec.agy_session || prev?.agy_session } : {}),
    };
    if (rec.read_only === false) {
      delete merged.read_only;
      if (rec.access_level === 'full') delete merged.access_level;
    }
    map.set(rec.agent.id, merged);
    this.saveParent(rec.parent, map);
    const idx = this.loadIndex();
    if (idx.get(rec.agent.id) !== rec.parent) {
      idx.set(rec.agent.id, rec.parent);
      this.saveIndex(idx);
    }
  }

  /** Records the parent's `tool_use` id bound to `childId` once discovered by `ChatHub`. */
  patchToolUse(parent: string, childId: string, toolUse: string): void {
    if (!isSafeId(parent) || !isSafeId(childId) || !toolUse) return;
    const map = this.loadParent(parent);
    const cur = map.get(childId);
    if (!cur) return;
    const list = new Set<string>(cur.tool_uses ?? []);
    if (cur.agent.tool_use) list.add(cur.agent.tool_use);
    const alreadyHad = list.has(toolUse) && cur.agent.tool_use === toolUse;
    if (alreadyHad) return;
    list.add(toolUse);
    map.set(childId, {
      ...cur,
      tool_uses: [...list],
      agent: { ...cur.agent, tool_use: cur.agent.tool_use || toolUse },
    });
    this.saveParent(parent, map);
  }

  /** All persisted child subagents of `parent`, oldest first. */
  listForParent(parent: string): PersistedSubagent[] {
    if (!isSafeId(parent)) return [];
    return [...this.loadParent(parent).values()].map((r) => ({ ...r, agent: { ...r.agent } }));
  }

  /** Looks up a persisted child subagent by its `session_id` (using index, with directory fallback if index is stale). */
  getChild(childId: string): PersistedSubagent | null {
    if (!isSafeId(childId)) return null;
    const idx = this.loadIndex();
    const parent = idx.get(childId);
    if (parent) {
      const hit = this.loadParent(parent).get(childId);
      if (hit) return { ...hit, agent: { ...hit.agent } };
    }
    // Fallback scan if index.json was missing or out of sync
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (!name.endsWith('.json') || name === 'index.json' || name.startsWith('mailbox-')) continue;
      const pid = name.slice(0, -5);
      if (!isSafeId(pid)) continue;
      const hit = this.loadParent(pid).get(childId);
      if (hit) {
        idx.set(childId, pid);
        this.saveIndex(idx);
        return { ...hit, agent: { ...hit.agent } };
      }
    }
    return null;
  }
}
