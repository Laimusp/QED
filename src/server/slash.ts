/**
 * The slash commands of a session's folder (T-078, GET /api/sessions/:id/commands) — what Claude Code takes after «/»,
 * for the chat's list under a typed «/». Asked from Claude Code itself, as the model list (models.ts): a `-p` run over
 * stream-json answers `initialize` with `commands` — names, descriptions, argument hints, aliases — before any prompt,
 * no model call (~0.5 s on 2.1.312, 78 commands). The person's and the project's skills and commands are in it, so the
 * run goes in the session's folder; a skill added on disk shows up with the next read.
 *
 * Not in it: commands that only open a window of Claude Code (`/resume`, `/status`, `/rewind`) — the answer lists those
 * that run without its screen (`supportsNonInteractive`); MCP prompts — the answer comes before MCP servers connect
 * (2.1.312: 78 commands with them and without), so the run starts none. Rows Claude Code hides in its own list come
 * too (`isHidden` is not in the answer): names with a leading «_» and the «(removed)» / «Renamed to /…» rows are
 * dropped here; `heapdump` and `workflow-launch-exec` have no such mark and stay.
 *
 * Kept per folder (the last COMMANDS_FOLDERS used): after COMMANDS_TTL_MS the next request gets the kept list at once
 * and starts a new read in the background; a failed read keeps the last list and is not repeated sooner than
 * COMMANDS_RETRY_MS. One read per folder at a time, shared by all who ask.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMMANDS_RETRY_MS, COMMANDS_TTL_MS, type CommandsResponse, type ModelsProblem, type SlashCommand } from '../shared/api.js';
import { oneLine } from '../shared/labels.js';
import { readInitialize, type ReadProblem } from './models.js';

/** As the model list, but with skills and commands: no MCP servers, no hooks, no transcript (models.ts, MODELS_ARGS). */
export const COMMANDS_ARGS = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--settings',
  JSON.stringify({ disableAllHooks: true }),
  '--no-session-persistence',
];

/** Folders whose lists are kept; the one used longest ago goes first. */
export const COMMANDS_FOLDERS = 16;
/** A skill's description is a paragraph; the list shows one line of it. */
const DESCRIPTION_MAX = 400;
const HINT_MAX = 160;

export type CommandsOutcome = { commands: SlashCommand[] } | ReadProblem;

/** A name as typed after «/»: no spaces, no slash at its start. */
const isName = (v: unknown): v is string => typeof v === 'string' && /^[^\s/]\S{0,99}$/.test(v);

/** A row Claude Code keeps out of its own list: an internal command, or one that only says it is gone. */
function hidden(name: string, description: string): boolean {
  return name.startsWith('_') || /^\(removed\)/i.test(description) || /^Renamed to \//.test(description);
}

/**
 * `commands` of the `initialize` answer → the list; null when it is not a list. Malformed rows are skipped, hidden ones
 * dropped (see the head). Rows may share a name: `/name` runs Claude Code's own one when there is one, else the first —
 * that row stays, in the place of the first.
 */
export function parseCommands(raw: unknown): SlashCommand[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SlashCommand[] = [];
  const at = new Map<string, number>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (!isName(o.name)) continue;
    const name = o.name;
    const description = typeof o.description === 'string' ? oneLine(o.description).slice(0, DESCRIPTION_MAX) : '';
    if (hidden(name, description)) continue;
    const hint = typeof o.argumentHint === 'string' ? oneLine(o.argumentHint).slice(0, HINT_MAX) : '';
    const aliases = Array.isArray(o.aliases) ? [...new Set((o.aliases as unknown[]).filter(isName).filter((a) => a !== name))] : [];
    const cmd: SlashCommand = { name, description, hint, aliases, builtin: o.builtin === true };
    const seen = at.get(name);
    if (seen === undefined) {
      at.set(name, out.length);
      out.push(cmd);
    } else if (cmd.builtin && !out[seen].builtin) out[seen] = cmd;
  }
  return out;
}

/** The `initialize` answer (`control_response.response`) → the outcome. */
export function outcomeOfCommands(response: unknown): CommandsOutcome {
  const r = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  if (r.subtype === 'error') return { problem: 'failed', detail: `Claude Code отказал: ${oneLine(String(r.error ?? '')).slice(0, 200) || 'без объяснения'}` };
  const body = (r.response && typeof r.response === 'object' ? r.response : {}) as Record<string, unknown>;
  const commands = parseCommands(body.commands);
  return commands ? { commands } : { problem: 'old-claude', detail: 'в ответе Claude Code нет списка команд' };
}

const STAGE_MAX_FILES = 200;
const STAGE_MAX_BYTES = 256 * 1024;
const STAGE_MAX_DEPTH = 4;

function isRealDir(p: string): boolean {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function copyRealMd(src: string, dst: string): boolean {
  try {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || !st.isFile() || st.size > STAGE_MAX_BYTES) return false;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return true;
  } catch {
    return false;
  }
}

/**
 * Isolated temp cwd for `readClaudeCommands` (T-279 H2): copies ONLY regular `.md` files from `.claude/commands/**`
 * and `.claude/skills/<name>/SKILL.md` (skipping symlinks), never `.claude/settings.json`, `settings.local.json`, or `.mcp.json`.
 */
export function stageCommandsDir(cwd: string): string {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-cmds-'));
  const claudeDir = path.join(cwd, '.claude');
  if (!isRealDir(claudeDir)) return stage;
  let copied = 0;
  const walkCommands = (src: string, dst: string, depth: number) => {
    if (depth > STAGE_MAX_DEPTH || copied >= STAGE_MAX_FILES || !isRealDir(src)) return;
    let names: string[];
    try {
      names = fs.readdirSync(src);
    } catch {
      return;
    }
    for (const name of names) {
      if (copied >= STAGE_MAX_FILES) return;
      const from = path.join(src, name);
      const to = path.join(dst, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(from);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walkCommands(from, to, depth + 1);
      else if (st.isFile() && name.toLowerCase().endsWith('.md') && copyRealMd(from, to)) copied++;
    }
  };
  walkCommands(path.join(claudeDir, 'commands'), path.join(stage, '.claude', 'commands'), 0);
  const skillsDir = path.join(claudeDir, 'skills');
  if (isRealDir(skillsDir)) {
    try {
      for (const name of fs.readdirSync(skillsDir)) {
        if (copied >= STAGE_MAX_FILES) break;
        const skillSub = path.join(skillsDir, name);
        if (!isRealDir(skillSub)) continue;
        if (copyRealMd(path.join(skillSub, 'SKILL.md'), path.join(stage, '.claude', 'skills', name, 'SKILL.md'))) copied++;
      }
    } catch {
      /* unreadable skills dir */
    }
  }
  return stage;
}

/** Starts Claude Code in an isolated staging dir (never directly in `cwd` — T-279 H2), sends `initialize`, takes `commands`. Never rejects. */
export function readClaudeCommands(o: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<CommandsOutcome> {
  const stage = stageCommandsDir(o.cwd);
  return readInitialize({
    ...o,
    cwd: stage,
    args: COMMANDS_ARGS,
    onExit: () => {
      try {
        fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* OS sweeps temp folder */
      }
    },
  }).then((r) => ('response' in r ? outcomeOfCommands(r.response) : r));
}

export interface CommandsOptions {
  /** reads a folder's list; tests inject a fake */
  read?: (cwd: string) => Promise<CommandsOutcome>;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
}

interface Kept {
  cwd: string;
  commands: SlashCommand[];
  /** when the last good read ended; null = none yet */
  fetchedAt: number | null;
  problem?: ModelsProblem;
  /** when the last read (good or not) started; null = never */
  triedAt: number | null;
  inflight: Promise<CommandsResponse> | null;
}

/** A folder as the key: resolved, and without case on Windows (`C:\Repo` and `c:\repo\` are one folder). */
function folderKey(cwd: string): string {
  const p = path.resolve(cwd);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export class CommandsService {
  private readonly read: (cwd: string) => Promise<CommandsOutcome>;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly log: (line: string) => void;
  /** in the order of use: the last used — last */
  private readonly kept = new Map<string, Kept>();

  constructor(opts: CommandsOptions = {}) {
    this.read = opts.read ?? ((cwd) => readClaudeCommands({ cwd }));
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.ttlMs ?? COMMANDS_TTL_MS;
    this.retryMs = opts.retryMs ?? COMMANDS_RETRY_MS;
    this.log = opts.log ?? (() => {});
  }

  /** Drops cached slash-command lists (e.g. after built-in skills are toggled in settings, T-351). */
  clear(): void {
    this.kept.clear();
  }

  /**
   * The list of folder `cwd`: the kept one at once (a read starts in the background when it is due); with none kept —
   * waits for the read, one shared by all callers.
   */
  get(cwd: string): Promise<CommandsResponse> {
    const key = folderKey(cwd);
    let k = this.kept.get(key);
    if (k) this.kept.delete(key);
    else k = { cwd, commands: [], fetchedAt: null, triedAt: null, inflight: null };
    this.kept.set(key, k);
    this.trim(key);
    const age = k.triedAt == null ? Infinity : this.now() - k.triedAt;
    // a clock set back would otherwise hold the old list (or the old failure) for that long
    const due = age < 0 || age >= (k.problem ? this.retryMs : this.ttlMs);
    if (due && !k.inflight) this.start(k);
    if (k.fetchedAt == null && k.inflight) return k.inflight;
    return Promise.resolve(snapshot(k));
  }

  /**
   * Folders past COMMANDS_FOLDERS go, the one used longest ago first; one being read stays (its callers wait), and so
   * does `keep` — the one asked now.
   */
  private trim(keep: string): void {
    for (const [key, k] of this.kept) {
      if (this.kept.size <= COMMANDS_FOLDERS) return;
      if (!k.inflight && key !== keep) this.kept.delete(key);
    }
  }

  private start(k: Kept): void {
    k.triedAt = this.now();
    const p = this.read(k.cwd)
      .catch((e: unknown): CommandsOutcome => ({ problem: 'failed', detail: (e as Error)?.message ?? String(e) }))
      .then((o) => this.apply(k, o))
      .finally(() => {
        k.inflight = null;
      });
    k.inflight = p;
  }

  private apply(k: Kept, o: CommandsOutcome): CommandsResponse {
    if ('commands' in o) {
      if (k.problem) this.log(`команды Claude Code в ${k.cwd}: список снова получен, в нём ${o.commands.length}`);
      k.commands = o.commands;
      k.fetchedAt = this.now();
      k.problem = undefined;
    } else {
      if (o.problem !== k.problem) this.log(`команды Claude Code в ${k.cwd}: список не получен — ${o.detail}`);
      k.problem = o.problem;
    }
    return snapshot(k);
  }
}

function snapshot(k: Kept): CommandsResponse {
  const r: CommandsResponse = { commands: k.commands, fetched_at: k.fetchedAt == null ? null : new Date(k.fetchedAt).toISOString() };
  if (k.problem) r.problem = k.problem;
  return r;
}
