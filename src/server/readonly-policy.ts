/**
 * Read-only and sandbox access policies for live QED subagents (T-306, T-313, T-349, T-393):
 * - Level 2 (`read-only`, «только чтение»): denies file-writing/editing/deleting tools, allows reading paths outside
 *   `cwd` (preserving sensitive secret-file protection) and running analysis scripts like Python.
 * - Level 3 (`sandbox` / legacy `plan`, «только своя папка»): strict `cwd` isolation (`isPathWithinScope`) and
 *   allowlisted simple read-only shell commands only (no Python, no paths outside `cwd`, no redirections/scriptblocks).
 */
import fs from 'node:fs';
import path from 'node:path';
import { realUserHome } from '../shared/homeguard.js';

export type RestrictedSubagentAccess = 'read-only' | 'sandbox';

/** Interactive plan-mode tools denied for every child Claude Code subagent (T-313): never hang waiting for plan approval. */
export const CLAUDE_SUBAGENT_DENY_TOOLS = ['EnterPlanMode', 'ExitPlanMode'] as const;

/** Additional mutating tools denied for `--mode plan` (read-only) child Claude Code subagents (T-313). */
export const CLAUDE_READONLY_DENY_TOOLS = [
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
] as const;

/** Shell tools checked via `PreToolUse` allowlist in live `--mode plan` Claude Code subagents (T-313). */
export const CLAUDE_READONLY_SHELL_TOOLS = ['Bash', 'PowerShell'] as const;

/** Deny list for offline `claude -p --mode plan` (no QED server PreToolUse hook available to filter shell commands). */
export const CLAUDE_OFFLINE_READONLY_DENY_TOOLS = [
  ...CLAUDE_SUBAGENT_DENY_TOOLS,
  ...CLAUDE_READONLY_DENY_TOOLS,
  ...CLAUDE_READONLY_SHELL_TOOLS,
] as const;

const CLAUDE_PLAN_DENY_SET = new Set<string>(CLAUDE_SUBAGENT_DENY_TOOLS.map((t) => t.toLowerCase()));
const CLAUDE_READONLY_DENY_SET = new Set<string>(CLAUDE_READONLY_DENY_TOOLS.map((t) => t.toLowerCase()));
const CLAUDE_SHELL_TOOL_SET = new Set<string>(CLAUDE_READONLY_SHELL_TOOLS.map((t) => t.toLowerCase()));

const AGY_DENIED_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'remove_file',
  'create_file',
  'apply_patch',
  'send_command_input',
  'manage_task',
  'write',
  'edit',
  'notebook_edit',
]);

const AGY_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'view_content_chunk',
  'list_dir',
  'find_by_name',
  'grep_search',
  'read_resource',
  'list_resources',
  'search_web',
  'read',
  'glob',
  'grep',
  'ls',
  'read_notebook',
  'command_status',
  'read_terminal',
]);

/** Strictly upward-only QED MCP child tool names permitted even in restricted (`read-only` / `sandbox`) child subagents (T-391). */
const QED_CHILD_REPLY_TOOLS = new Set([
  'mcp_qed_reply_to_parent',
  'mcp__qed__reply_to_parent',
  'mcp_qed_message_parent',
  'mcp__qed__message_parent',
]);

const READONLY_COMMANDS = new Set([
  // PowerShell read-only cmdlets & aliases
  'get-content',
  'gc',
  'type',
  'get-childitem',
  'gci',
  'select-string',
  'sls',
  'select-object',
  'select',
  'measure-object',
  'measure',
  'sort-object',
  'group-object',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'out-string',
  'get-item',
  'gi',
  'get-itemproperty',
  'gp',
  'test-path',
  'resolve-path',
  'split-path',
  'get-location',
  'gl',
  'write-output',
  'write-host',
  'get-command',
  'gcm',
  'compare-object',
  'get-filehash',
  'get-date',
  'get-help',
  'where-object',
  // Directory navigation within a read-only command chain
  'cd',
  'set-location',
  'sl',
  'push-location',
  'pushd',
  // Common POSIX / Windows inspection utilities
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'dir',
  'tree',
  'stat',
  'file',
  'pwd',
  'uniq',
  'cut',
  'tr',
  'diff',
  'fc',
  'comm',
  'nl',
  'od',
  'xxd',
  'hexdump',
  'strings',
  'echo',
  'printf',
  'which',
  'where',
  'whoami',
  'hostname',
  'uname',
  'date',
  'true',
  'false',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'findstr',
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'annotate',
  'grep',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'rev-list',
  'merge-base',
  'describe',
  'shortlog',
  'cat-file',
  'diff-tree',
  'diff-files',
  'diff-index',
  'name-rev',
  'for-each-ref',
  'count-objects',
  'check-ignore',
  'check-attr',
  'symbolic-ref',
  'version',
  'help',
  'whatchanged',
  'show-ref',
  'show-branch',
  'cherry',
]);

const GIT_SAFE_GLOBAL_FLAGS_NO_VAL = new Set([
  '--no-pager',
  '-p',
  '--paginate',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--bare',
  '--version',
  '-v',
  '--help',
  '-h',
]);

const SAFE_ENV_PREFIXES = new Set(['PAGER', 'GIT_PAGER', 'LC_ALL', 'LANG', 'NO_COLOR', 'TERM']);

const SAFE_STDERR_REDIRECT_RE = /^2>\s*(?:&1|\$null|\/dev\/null|nul)(?=$|[\s;|&])/i;

const SED_SAFE_PRINT_RE = /^(?:[0-9$,+\s]+|\/[^/\\]*(?:\\.[^/\\]*)*\/(?:,[0-9$]+|,\/[^/\\]*(?:\\.[^/\\]*)*\/)?)p(?:\s*;\s*[0-9$]+q)?$/;

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function baseCommandName(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  // Disallow path-qualified binaries inside segments (prevents `./cat.exe` spoofing)
  if (s.includes('/') || s.includes('\\')) return null;
  return s.toLowerCase().replace(/\.exe$/, '');
}

function shellWrapperBase(raw: string): string {
  const clean = raw.trim().replace(/^["']|["']$/g, '');
  const parts = clean.split(/[/\\]/);
  return (parts[parts.length - 1] ?? '').toLowerCase().replace(/\.exe$/, '');
}

/**
 * Splits a single shell command line into tokens respecting single/double quotes without consuming Windows backslashes
 * except `\"` inside double quotes. Returns null on unclosed quotes or control characters.
 */
function tokenizeSimple(input: string): string[] | null {
  if (input.includes('\0')) return null;
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && input[i + 1] === '"') {
        cur += '"';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push(cur);
        cur = '';
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (quote) return null;
  if (has) out.push(cur);
  return out;
}

/** Unwraps one outermost shell invocation (`powershell -Command`, `cmd /c`, `bash -lc`, `/bin/sh -c`) if present. */
function unwrapOuterShellTokens(tokens: readonly string[]): string | null {
  if (!tokens.length) return null;
  let idx = 0;
  let base = shellWrapperBase(tokens[idx]);
  if (base === 'env' && tokens.length > 1) {
    idx = 1;
    while (idx < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[idx])) idx++;
    if (idx >= tokens.length) return null;
    base = shellWrapperBase(tokens[idx]);
  }
  if (base === 'powershell' || base === 'pwsh') {
    let i = idx + 1;
    while (i < tokens.length) {
      const f = tokens[i].toLowerCase();
      if (f === '-command' || f === '-c') {
        const rest = tokens.slice(i + 1).join(' ').trim();
        return rest || null;
      }
      if (f === '-noprofile' || f === '-nop' || f === '-noninteractive' || f === '-noni' || f === '-nologo' || f === '-sta' || f === '-mta') {
        i++;
        continue;
      }
      if (f === '-executionpolicy' || f === '-ep' || f === '-inputformat' || f === '-outputformat' || f === '-windowstyle') {
        i += 2;
        continue;
      }
      return null; // Reject -EncodedCommand, -File, unknown flags
    }
    return null;
  }
  if (base === 'cmd') {
    let i = idx + 1;
    while (i < tokens.length) {
      const f = tokens[i].toLowerCase();
      if (f === '/c') {
        const rest = tokens.slice(i + 1).join(' ').trim();
        return rest || null;
      }
      if (f === '/q' || f === '/d' || f === '/s' || f === '/u' || f === '/a' || f === '/e:on' || f === '/v:off') {
        i++;
        continue;
      }
      return null;
    }
    return null;
  }
  if (base === 'sh' || base === 'bash' || base === 'zsh' || base === 'dash' || base === 'ash') {
    let i = idx + 1;
    while (i < tokens.length) {
      const f = tokens[i];
      if (f === '-c' || f === '-lc' || f === '-cl') {
        const rest = tokens.slice(i + 1).join(' ').trim();
        return rest || null;
      }
      if (f === '-l' || f === '--login' || f === '--noprofile' || f === '--norc') {
        i++;
        continue;
      }
      return null;
    }
    return null;
  }
  return null;
}

/**
 * Splits a shell script into command segments on `;`, `&&`, `||`, `|`, and newlines, while rejecting unsafe shell
 * constructs: command substitution (`$(`, backtick), parameter braces (`${`), subshells/scriptblocks (`(`, `)`, `{`, `}`),
 * background/call `&`, and any unquoted redirection other than benign stderr redirects (`2>&1`, `2>$null`, `2>/dev/null`, `2>nul`).
 */
interface ParsedSegment {
  tokens: string[];
  piped: boolean;
}

function splitSafeSegmentsDetailed(script: string): ParsedSegment[] | null {
  if (!script.trim() || script.includes('\0')) return null;
  const segments: ParsedSegment[] = [];
  let seg: string[] = [];
  let cur = '';
  let has = false;
  let quote: "'" | '"' | null = null;
  let pipedFromPrev = false;

  const pushTok = () => {
    if (has) {
      seg.push(cur);
      cur = '';
      has = false;
    }
  };
  const pushSeg = (nextPiped: boolean) => {
    pushTok();
    if (seg.length) {
      segments.push({ tokens: seg, piped: pipedFromPrev || nextPiped });
      seg = [];
    }
    pipedFromPrev = nextPiped;
  };

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    const next = script[i + 1] ?? '';

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === '`' || (ch === '$' && (next === '(' || next === '{'))) return null;
      if (ch === '\\' && next === '"') {
        cur += '"';
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    // Unquoted state
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (ch === '`') return null;
    if (ch === '$' && (next === '(' || next === '{')) return null;
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return null;

    // Safe stderr redirects: 2>&1, 2>$null, 2>/dev/null, 2>nul
    if (ch === '2' && next === '>' && !has) {
      const m = SAFE_STDERR_REDIRECT_RE.exec(script.slice(i));
      if (!m) return null;
      i += m[0].length - 1;
      continue;
    }
    if (ch === '>' || ch === '<') return null;

    // Segment separators: ;, &&, ||, |, newline
    if (ch === ';' || ch === '\n' || ch === '\r') {
      pushSeg(false);
      continue;
    }
    if (ch === '|') {
      if (next === '|') {
        pushSeg(false);
        i++;
      } else {
        pushSeg(true);
      }
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        pushSeg(false);
        i++;
        continue;
      }
      // Single `&` (backgrounding or PowerShell call operator) is rejected
      return null;
    }

    if (/\s/.test(ch)) {
      pushTok();
      continue;
    }
    cur += ch;
    has = true;
  }

  if (quote) return null;
  pushSeg(false);
  return segments.length ? segments : null;
}

function splitSafeSegments(script: string): string[][] | null {
  const detailed = splitSafeSegmentsDetailed(script);
  return detailed ? detailed.map((s) => s.tokens) : null;
}

function isReadOnlyGit(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const f = args[i];
    if (f === '-C') {
      i += 2;
      continue;
    }
    if (f.startsWith('-C') && f.length > 2) {
      i++;
      continue;
    }
    if (GIT_SAFE_GLOBAL_FLAGS_NO_VAL.has(f)) {
      i++;
      continue;
    }
    // Reject -c, --config-env, --exec-path, --upload-pack, and any unknown global option
    return false;
  }
  if (i >= args.length) return args.some((a) => a === '--version' || a === '-v' || a === '--help' || a === '-h');
  const sub = args[i].toLowerCase();
  const rest = args.slice(i + 1);

  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    const low = a.toLowerCase();
    if (
      low === '--ext-diff' ||
      low === '--textconv' ||
      low === '--output' ||
      low.startsWith('--output=') ||
      low === '--exec' ||
      low.startsWith('--exec=') ||
      low === '--upload-pack' ||
      low.startsWith('--upload-pack=') ||
      low === '--receive-pack' ||
      low.startsWith('--receive-pack=')
    ) {
      return false;
    }
  }

  if (GIT_READONLY_SUBCOMMANDS.has(sub)) {
    if (sub === 'diff' || sub === 'log' || sub === 'show') {
      if (rest.some((a) => a === '-o' || a.startsWith('-o'))) return false;
    }
    return true;
  }

  if (sub === 'branch') {
    const readValFlags = new Set(['--contains', '--no-contains', '--merged', '--no-merged', '--sort', '--format', '--points-at', '--list', '-l']);
    let sawListFlag = false;
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j];
      if (!a.startsWith('-')) {
        if (!sawListFlag) return false; // Positional arg without --list would create a branch
        continue;
      }
      if (
        a === '-a' ||
        a === '--all' ||
        a === '-r' ||
        a === '--remotes' ||
        a === '-v' ||
        a === '-vv' ||
        a === '--verbose' ||
        a === '--show-current' ||
        a === '--abbrev' ||
        a === '--no-color' ||
        a === '--color'
      ) {
        continue;
      }
      if (a === '-l' || a === '--list') {
        sawListFlag = true;
        continue;
      }
      if (readValFlags.has(a)) {
        j++;
        continue;
      }
      if (/^--(?:contains|no-contains|merged|no-merged|sort|format|points-at|color|abbrev)=/.test(a)) {
        continue;
      }
      return false;
    }
    return true;
  }

  if (sub === 'tag') {
    if (!rest.length) return true;
    const allowedFlag = (a: string) =>
      a === '-l' ||
      a === '--list' ||
      a === '-n' ||
      /^-n\d+$/.test(a) ||
      a === '-v' ||
      a === '--verify' ||
      /^--(?:contains|no-contains|merged|no-merged|sort|format|points-at)(?:=|$)/.test(a);
    let sawList = false;
    for (let j = 0; j < rest.length; j++) {
      const a = rest[j];
      if (a.startsWith('-')) {
        if (!allowedFlag(a)) return false;
        if (a === '-l' || a === '--list') sawList = true;
        if (/^--(?:contains|no-contains|merged|no-merged|sort|format|points-at)$/.test(a)) j++;
      } else if (!sawList) {
        return false; // Positional arg without -l/--list creates a tag
      }
    }
    return true;
  }

  if (sub === 'remote') {
    if (!rest.length) return true;
    if (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) return true;
    return rest[0] === 'show' || rest[0] === 'get-url';
  }

  if (sub === 'stash') {
    return rest.length > 0 && (rest[0] === 'list' || rest[0] === 'show');
  }

  if (sub === 'reflog') {
    return rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-');
  }

  if (sub === 'config') {
    let readOp = false;
    for (const a of rest) {
      if (a === '--list' || a === '-l' || a === '--get' || a === '--get-all' || a === '--get-regexp') {
        readOp = true;
        continue;
      }
      if (
        a === '--unset' ||
        a === '--unset-all' ||
        a === '--replace-all' ||
        a === '--add' ||
        a === '--remove-section' ||
        a === '--rename-section' ||
        a === '-e' ||
        a === '--edit'
      ) {
        return false;
      }
    }
    return readOp;
  }

  return false;
}

function isReadOnlyFind(args: readonly string[]): boolean {
  for (const a of args) {
    const low = a.toLowerCase();
    if (
      low === '-exec' ||
      low === '-execdir' ||
      low === '-ok' ||
      low === '-okdir' ||
      low === '-delete' ||
      low === '-fls' ||
      low === '-fprint' ||
      low === '-fprint0' ||
      low === '-fprintf'
    ) {
      return false;
    }
  }
  return true;
}

function isReadOnlySed(args: readonly string[]): boolean {
  let quiet = false;
  const scripts: string[] = [];
  let tookPositionalScript = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place=')) return false;
    if (a === '-f' || a === '--file' || a.startsWith('--file=')) return false;
    if (a === '-n' || a === '--quiet' || a === '--silent') {
      quiet = true;
      continue;
    }
    if (a === '-e' || a === '--expression') {
      const expr = args[++i];
      if (!expr) return false;
      scripts.push(expr);
      continue;
    }
    if (a.startsWith('--expression=')) {
      scripts.push(a.slice('--expression='.length));
      continue;
    }
    if (a === '-E' || a === '-r' || a === '--regexp-extended' || a === '--') continue;
    if (a.startsWith('-')) return false;
    if (!scripts.length && !tookPositionalScript) {
      scripts.push(a);
      tookPositionalScript = true;
    }
  }
  if (!quiet || !scripts.length) return false;
  return scripts.every((s) => SED_SAFE_PRINT_RE.test(s.trim()));
}

function isReadOnlySegment(tokens: readonly string[]): boolean {
  if (!tokens.length) return false;
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) {
    const key = tokens[i].slice(0, tokens[i].indexOf('='));
    if (!SAFE_ENV_PREFIXES.has(key)) return false;
    i++;
  }
  if (i >= tokens.length) return false;
  const cmd = baseCommandName(tokens[i]);
  if (!cmd) return false;
  const args = tokens.slice(i + 1);

  // Never allow PowerShell -OutFile on any command
  if (args.some((a) => a.toLowerCase() === '-outfile' || a.toLowerCase().startsWith('-outfile:'))) return false;

  if (cmd === 'git') return isReadOnlyGit(args);
  if (cmd === 'find') return isReadOnlyFind(args);
  if (cmd === 'sed') return isReadOnlySed(args);
  if (cmd === 'rg' || cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    return !args.some((a) => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob='));
  }
  if (cmd === 'sort') {
    return !args.some((a) => a === '-o' || a === '--output' || a.startsWith('--output=') || a === '--compress-program' || a.startsWith('--compress-program='));
  }
  return READONLY_COMMANDS.has(cmd);
}

/** True iff `raw` is a shell command (or wrapped PowerShell/cmd/sh command) consisting solely of safe read-only operations. */
export function isReadOnlyShellCommand(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let script = trimmed;
  // Unwrap at most ONE outer shell wrapper (`powershell -Command "..."`, `cmd /c ...`, `bash -lc ...`)
  const topTokens = tokenizeSimple(trimmed);
  if (topTokens?.length) {
    const unwrapped = unwrapOuterShellTokens(topTokens);
    if (unwrapped !== null) script = unwrapped;
    else if (['powershell', 'pwsh', 'cmd', 'sh', 'bash', 'zsh', 'dash', 'ash'].includes(shellWrapperBase(topTokens[0]))) {
      return false;
    }
  }
  const segments = splitSafeSegments(script);
  if (!segments) return false;
  return segments.every((seg) => isReadOnlySegment(seg));
}

// ---------- directory scope & secret-file protection (T-349) -----------------------------------------------

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  '.credentials.json',
  '.claude.json',
  'secrets.json',
  'service-account.json',
  'auth.json',
  'token.json',
  '.htpasswd',
  'provider-keys.json',
  'bridge-secret',
  'account-secrets.json',
]);

const SENSITIVE_DOTENV_SAFE_SUFFIXES = new Set(['example', 'sample', 'template', 'schema', 'dist']);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);

const ENV_OR_VAR_RE = /\$[A-Za-z_?*@]|%[^%\s]+%/;
const PS_PROVIDER_RE = /^[A-Za-z][A-Za-z0-9_+.-]+:/;
const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;

/** True iff `filePath` points at a known secret/credential file or directory that must never be auto-read without explicit consent. */
export function isSensitiveReadPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean).map((p) => p.toLowerCase());
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
    if (seg === '.git' && (parts[i + 1] === 'config' || parts[i + 1] === 'credentials')) return true;
    if (seg === '.qed' && parts[i + 1] === 'accounts') return true;
  }
  const qedHomeEnv = process.env.QED_HOME?.trim();
  if (qedHomeEnv && path.isAbsolute(filePath)) {
    const accountsRoot = path.join(path.resolve(qedHomeEnv), 'accounts');
    if (isWithinResolved(accountsRoot, filePath)) return true;
  }
  const base = parts[parts.length - 1] ?? '';
  if (!base) return false;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) {
    const suffix = base.slice('.env.'.length);
    if (!SENSITIVE_DOTENV_SAFE_SUFFIXES.has(suffix)) return true;
  }
  const ext = path.extname(base);
  if (ext && SENSITIVE_EXTENSIONS.has(ext)) return true;
  return false;
}

function isWithinResolved(root: string, target: string): boolean {
  const normRoot = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  const normTarget = process.platform === 'win32' ? path.resolve(target).toLowerCase() : path.resolve(target);
  const rel = path.relative(normRoot, normTarget);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

function realpathDeepest(target: string): string | null {
  let cur = path.resolve(target);
  const tail: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

/**
 * True iff `rawPath` resolves strictly inside `cwd` (lexically and after symlink/junction resolution when `cwd` exists on disk),
 * uses no shell/PowerShell variables, tilde, UNC/device/provider paths, and does not target a known sensitive secret file.
 */
export function isPathWithinScope(rawPath: string, cwd: string, opts: { allowGlob?: boolean } = {}): boolean {
  const root = cwd.trim();
  const raw = rawPath.trim();
  if (!root || !raw) return false;
  if (/[\0\r\n]/.test(raw) || /[\0\r\n]/.test(root)) return false;
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) return false;
  if (ENV_OR_VAR_RE.test(raw)) return false;
  // Reject UNC paths (`\\server\share`, `//server/share`) and Windows device/extended paths (`\\?\`, `\\.\`)
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return false;
  // Reject PowerShell provider paths (`env:`, `hklm:`, `filesystem::`, etc.) and drive-relative paths (`C:foo`)
  if (PS_PROVIDER_RE.test(raw) || WIN_DRIVE_RELATIVE_RE.test(raw)) return false;

  // Reject any glob wildcards unless explicitly allowed; when allowed, validate both full lexical path and pre-glob base
  const globIdx = raw.search(/[*?[\]]/);
  if (globIdx >= 0 && !opts.allowGlob) return false;
  const checkPath = globIdx >= 0 ? (raw.slice(0, globIdx).replace(/[^/\\]+$/, '') || '.') : raw;

  const resolvedRoot = path.resolve(root);
  const resolvedRaw = path.resolve(resolvedRoot, raw);
  const resolvedBase = path.resolve(resolvedRoot, checkPath);
  if (!isWithinResolved(resolvedRoot, resolvedRaw) || !isWithinResolved(resolvedRoot, resolvedBase)) return false;
  if (isSensitiveReadPath(raw) || isSensitiveReadPath(resolvedRaw)) return false;

  // If `cwd` exists on disk, canonicalize both `cwd` and target (via deepest existing ancestor) to defeat symlink/junction escapes
  let realRoot: string | null = null;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return false;
  }
  if (realRoot !== null) {
    const realTarget = realpathDeepest(resolvedBase);
    if (!realTarget || !isWithinResolved(realRoot, realTarget)) return false;
    if (isSensitiveReadPath(realTarget)) return false;
  }
  return true;
}

/**
 * True iff `rawPath` is safe to read in Level 2 (`read-only`) mode (T-393):
 * allows paths both inside and outside `cwd` (Desktop, `qed-files/scratch`, `reports`, other repos, `~/…`),
 * while rejecting control characters, UNC/device paths, PowerShell providers (`env:`, `hklm:`), drive-relative paths,
 * shell variable references, and any sensitive secret file or symlink pointing to one.
 */
export function isSafeExternalReadPath(
  rawPath: string,
  cwd?: string,
  opts: { allowGlob?: boolean; home?: string } = {},
): boolean {
  const raw = rawPath.trim();
  if (!raw) return false;
  if (/[\0\r\n]/.test(raw)) return false;
  if (ENV_OR_VAR_RE.test(raw)) return false;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return false;
  if (PS_PROVIDER_RE.test(raw) || WIN_DRIVE_RELATIVE_RE.test(raw)) return false;
  if (raw.startsWith('~') && raw !== '~' && !raw.startsWith('~/') && !raw.startsWith('~\\')) return false;

  const globIdx = raw.search(/[*?[\]]/);
  if (globIdx >= 0 && !opts.allowGlob) return false;

  const home = opts.home ?? realUserHome();
  const expanded =
    raw === '~'
      ? home
      : raw.startsWith('~/') || raw.startsWith('~\\')
        ? path.join(home, raw.slice(2))
        : raw;

  const checkRaw = globIdx >= 0 ? (expanded.slice(0, expanded.search(/[*?[\]]/)).replace(/[^/\\]+$/, '') || '.') : expanded;
  const baseRoot = cwd?.trim() ? path.resolve(cwd.trim()) : undefined;
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : baseRoot ? path.resolve(baseRoot, expanded) : path.resolve(expanded);
  const resolvedBase = path.isAbsolute(checkRaw) ? path.resolve(checkRaw) : baseRoot ? path.resolve(baseRoot, checkRaw) : path.resolve(checkRaw);

  if (isSensitiveReadPath(raw) || isSensitiveReadPath(expanded) || isSensitiveReadPath(resolved) || isSensitiveReadPath(resolvedBase)) {
    return false;
  }

  // Canonicalize via deepest existing ancestor so symlinks/junctions to sensitive secret files are still blocked
  const realTarget = realpathDeepest(resolvedBase);
  if (realTarget && isSensitiveReadPath(realTarget)) return false;
  return true;
}

const UNAMBIGUOUS_SENSITIVE_CMD_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  'credentials.json',
  '.credentials.json',
  '.claude.json',
  'secrets.json',
  'service-account.json',
  'auth.json',
  'token.json',
  '.htpasswd',
  'provider-keys.json',
  'bridge-secret',
  'account-secrets.json',
]);

const UNAMBIGUOUS_SENSITIVE_CMD_EXTENSIONS = new Set(['.pem', '.p12', '.pfx', '.jks', '.keystore', '.kdbx']);

const DIRECT_FILE_READ_CMDS = new Set([
  'cat',
  'type',
  'head',
  'tail',
  'get-content',
  'gc',
  'less',
  'more',
  'strings',
  'base64',
  'certutil',
  'openssl',
]);

const PS_ENV_DUMP_RE = /\b(?:get-childitem|gci|get-item|gi|get-content|gc|dir|ls|cat|type)\s+(?:-[a-z]+\s+)*env:/i;

function isSensitiveCommandCandidate(rawTok: string, directFileReader: boolean, cwd: string | undefined, home: string): boolean {
  const tok = rawTok.trim().replace(/^[,;:()[\]{}]+|[,;:()[\]{}]+$/g, '');
  if (!tok || tok.length > 512) return false;
  // Normalize Python escaped backslashes (`C:\\Users\\dev\\.env`) and Windows backslashes
  const norm = tok.replace(/\\\\/g, '/').replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean).map((p) => p.toLowerCase());
  if (!parts.length) return false;

  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
    if (seg === '.git' && (parts[i + 1] === 'config' || parts[i + 1] === 'credentials')) return true;
    if (seg === '.qed' && parts[i + 1] === 'accounts') return true;
  }
  const qedHomeEnv = process.env.QED_HOME?.trim();
  if (qedHomeEnv && path.isAbsolute(tok)) {
    const accountsRoot = path.join(path.resolve(qedHomeEnv), 'accounts');
    if (isWithinResolved(accountsRoot, tok)) return true;
  }

  const base = parts[parts.length - 1] ?? '';
  if (UNAMBIGUOUS_SENSITIVE_CMD_BASENAMES.has(base)) return true;
  if (base === 'credentials' && parts.length >= 2) return true;
  if (base.startsWith('.env.')) {
    const suffix = base.slice('.env.'.length);
    if (suffix && /^[a-z0-9._-]+$/.test(suffix) && !SENSITIVE_DOTENV_SAFE_SUFFIXES.has(suffix)) return true;
  }
  const ext = path.extname(base);
  if (ext && UNAMBIGUOUS_SENSITIVE_CMD_EXTENSIONS.has(ext)) return true;
  if (ext === '.key' && (parts.length >= 2 || base.startsWith('.') || directFileReader)) return true;

  // Catch symlinks on disk pointing to sensitive secret files
  if (cwd && !/[\0\r\n*?[\]]/.test(tok) && !PS_PROVIDER_RE.test(tok) && !tok.startsWith('\\\\') && !tok.startsWith('//')) {
    const expanded =
      tok === '~'
        ? home
        : tok.startsWith('~/') || tok.startsWith('~\\')
          ? path.join(home, tok.slice(2))
          : tok.replace(/\\\\/g, path.sep);
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
    try {
      fs.lstatSync(resolved);
      const real = realpathDeepest(resolved);
      if (real && isSensitiveReadPath(real)) return true;
    } catch {
      /* path does not exist on disk */
    }
  }
  return false;
}

/**
 * True iff a shell/script command explicitly targets sensitive secret files or PowerShell `env:` dumps (T-393).
 * Designed to protect secrets in Level 2 (`read-only`) without false positives on Python/JS attributes (`item.key`, `process.env.NODE_ENV`, `.env.example`).
 */
export function commandTargetsSensitivePath(raw: string, cwd?: string, home: string = realUserHome()): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (PS_ENV_DUMP_RE.test(trimmed)) return true;

  const firstTok = trimmed.split(/\s+/)[0] ?? '';
  const firstCmd = shellWrapperBase(firstTok);
  const directFileReader = DIRECT_FILE_READ_CMDS.has(firstCmd);

  const candidates = new Set<string>();
  // 1. Quoted substrings (preserves Windows paths with spaces and catches nested quotes like python -c "open('.env')")
  for (const re of [/'([^'\r\n]+)'/g, /"([^"\r\n]+)"/g]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(trimmed)) !== null) {
      if (m[1]) candidates.add(m[1]);
    }
  }
  // 2. Delimiter-split tokens across the entire command
  for (const part of trimmed.split(/[\s'"`(),;|&=<>[\]{}]+/)) {
    if (part) candidates.add(part);
  }

  for (const cand of candidates) {
    if (isSensitiveCommandCandidate(cand, directFileReader, cwd, home)) return true;
  }
  return false;
}

const CD_COMMANDS = new Set(['cd', 'set-location', 'sl', 'push-location', 'pushd']);
const SCOPE_DISALLOWED_AUTO_COMMANDS = new Set(['get-itemproperty', 'gp', 'where-object']);
const FILE_OPERAND_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'dir',
  'tree',
  'stat',
  'file',
  'uniq',
  'cut',
  'diff',
  'fc',
  'comm',
  'nl',
  'od',
  'xxd',
  'hexdump',
  'strings',
  'realpath',
  'readlink',
  'sort',
  'get-content',
  'gc',
  'type',
  'get-childitem',
  'gci',
  'get-item',
  'gi',
  'test-path',
  'resolve-path',
  'split-path',
  'get-filehash',
  'compare-object',
]);
const SEARCH_COMMANDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'findstr', 'select-string', 'sls']);
const VALUE_FLAGS_BY_CMD: Record<string, ReadonlySet<string>> = {
  head: new Set(['-n', '--lines', '-c', '--bytes']),
  tail: new Set(['-n', '--lines', '-c', '--bytes']),
  cut: new Set(['-d', '--delimiter', '-f', '--fields', '-b', '--bytes', '-c', '--characters']),
  sort: new Set(['-t', '--field-separator', '-k', '--key', '-s', '--buffer-size']),
  tree: new Set(['-l', '-p', '-i']),
  rg: new Set(['-e', '--regexp', '-m', '--max-count', '-a', '-b', '-c', '--after-context', '--before-context', '--context', '-g', '--glob', '--iglob', '-t', '--type', '--type-not', '--max-depth', '--max-filesize', '--color', '--encoding', '--sort', '--sortr']),
  grep: new Set(['-e', '--regexp', '-m', '--max-count', '-a', '-b', '-c', '--after-context', '--before-context', '--context', '--color', '--include', '--exclude', '--exclude-dir']),
  egrep: new Set(['-e', '--regexp', '-m', '--max-count', '-a', '-b', '-c', '--after-context', '--before-context', '--context', '--color', '--include', '--exclude', '--exclude-dir']),
  fgrep: new Set(['-e', '--regexp', '-m', '--max-count', '-a', '-b', '-c', '--after-context', '--before-context', '--context', '--color', '--include', '--exclude', '--exclude-dir']),
  'select-string': new Set(['-pattern', '-context', '-encoding', '-include', '-exclude', '-culture']),
  sls: new Set(['-pattern', '-context', '-encoding', '-include', '-exclude', '-culture']),
  'get-content': new Set(['-totalcount', '-head', '-tail', '-first', '-last', '-encoding', '-delimiter', '-readcount', '-filter', '-include', '-exclude']),
  gc: new Set(['-totalcount', '-head', '-tail', '-first', '-last', '-encoding', '-delimiter', '-readcount', '-filter', '-include', '-exclude']),
  type: new Set(['-totalcount', '-head', '-tail', '-first', '-last', '-encoding', '-delimiter', '-readcount', '-filter', '-include', '-exclude']),
  'get-childitem': new Set(['-depth', '-filter', '-include', '-exclude', '-attributes']),
  gci: new Set(['-depth', '-filter', '-include', '-exclude', '-attributes']),
  'get-item': new Set(['-filter', '-include', '-exclude']),
  gi: new Set(['-filter', '-include', '-exclude']),
  'test-path': new Set(['-pathtype', '-filter', '-include', '-exclude']),
  'resolve-path': new Set([]),
  'split-path': new Set([]),
  'get-filehash': new Set(['-algorithm']),
  'compare-object': new Set(['-property', '-syncwindow']),
};
const CASE_SENSITIVE_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  rg: new Set(['-A', '-B', '-C', '-T', '-m', '-g', '-t', '-e']),
  grep: new Set(['-A', '-B', '-C', '-m', '-e']),
  egrep: new Set(['-A', '-B', '-C', '-m', '-e']),
  fgrep: new Set(['-A', '-B', '-C', '-m', '-e']),
  tree: new Set(['-L', '-P', '-I']),
  sort: new Set(['-t', '-k', '-S']),
};
const VALUE_FLAGS_PATH = new Set([
  '-path',
  '-literalpath',
  '-file',
  '-f',
  '--file',
  '--files-from',
  '--ignore-file',
  '-referenceobject',
  '-differenceobject',
]);

function isNonPathValueFlag(cmd: string, flag: string): boolean {
  const cs = CASE_SENSITIVE_VALUE_FLAGS[cmd];
  if (cs) {
    if (flag.length === 2 && flag.startsWith('-')) return cs.has(flag);
    return VALUE_FLAGS_BY_CMD[cmd]?.has(flag.toLowerCase()) ?? false;
  }
  return VALUE_FLAGS_BY_CMD[cmd]?.has(flag.toLowerCase()) ?? false;
}

function looksLikeExplicitPath(tok: string): boolean {
  return (
    tok === '..' ||
    tok.startsWith('..') ||
    tok.includes('../') ||
    tok.includes('..\\') ||
    tok.startsWith('/') ||
    tok.startsWith('\\') ||
    tok.startsWith('~') ||
    /^[A-Za-z]:/.test(tok) ||
    PS_PROVIDER_RE.test(tok)
  );
}

function isGitSegmentInScope(args: readonly string[], currentDir: string, rootCwd: string): boolean {
  let gitDir = currentDir;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const f = args[i];
    if (f === '-C') {
      const target = args[i + 1];
      if (!target || !isPathWithinScope(target, gitDir) || !isPathWithinScope(path.resolve(gitDir, target), rootCwd)) return false;
      gitDir = path.resolve(gitDir, target);
      i += 2;
      continue;
    }
    if (f.startsWith('-C') && f.length > 2) {
      const target = f.slice(2);
      if (!isPathWithinScope(target, gitDir) || !isPathWithinScope(path.resolve(gitDir, target), rootCwd)) return false;
      gitDir = path.resolve(gitDir, target);
      i++;
      continue;
    }
    i++;
  }
  if (i >= args.length) return true;
  const sub = args[i].toLowerCase();
  // `git config` reads global ~/.gitconfig and `git remote` can expose embedded URL credentials: require explicit consent.
  if (sub === 'config' || sub === 'remote') return false;
  const rest = args.slice(i + 1);
  let afterDash = false;
  for (const a of rest) {
    if (a === '--') {
      afterDash = true;
      continue;
    }
    const low = a.toLowerCase();
    if (!afterDash && (low === '--no-index' || low.startsWith('--git-dir') || low.startsWith('--work-tree'))) return false;
    if (afterDash || sub === 'blame' || sub === 'annotate' || sub === 'check-ignore' || sub === 'check-attr') {
      if (!a.startsWith('-')) {
        if (!isPathWithinScope(a, gitDir, { allowGlob: true }) || !isPathWithinScope(path.resolve(gitDir, a), rootCwd, { allowGlob: true })) {
          return false;
        }
      }
      continue;
    }
    if (sub === 'show' && a.includes(':') && !a.startsWith('-')) {
      const filePart = a.slice(a.indexOf(':') + 1);
      if (
        filePart &&
        (isSensitiveReadPath(filePart) ||
          filePart.startsWith('/') ||
          filePart.startsWith('\\') ||
          filePart.startsWith('..') ||
          filePart.includes('../') ||
          filePart.includes('..\\'))
      ) {
        return false;
      }
      continue;
    }
    if (!a.startsWith('-') && (looksLikeExplicitPath(a) || isSensitiveReadPath(a))) {
      if (!isPathWithinScope(a, gitDir, { allowGlob: true }) || !isPathWithinScope(path.resolve(gitDir, a), rootCwd, { allowGlob: true })) {
        return false;
      }
    }
  }
  return true;
}

/**
 * True iff `raw` is a safe read-only shell command AND every path/working-directory reference stays strictly inside `cwd`
 * without variable expansion, symlink escapes, secret files, or external config inspection.
 */
export function isReadOnlyShellCommandInScope(raw: string, cwd: string): boolean {
  const root = cwd.trim();
  if (!root || !isReadOnlyShellCommand(raw)) return false;
  let script = raw.trim();
  const topTokens = tokenizeSimple(script);
  if (topTokens?.length) {
    const unwrapped = unwrapOuterShellTokens(topTokens);
    if (unwrapped !== null) script = unwrapped;
  }
  const segments = splitSafeSegmentsDetailed(script);
  if (!segments) return false;

  let currentDir = path.resolve(root);
  const checkPathInScope = (p: string, allowGlob = true): boolean => {
    if (!isPathWithinScope(p, currentDir, { allowGlob })) return false;
    const base = allowGlob && /[*?[\]]/.test(p) ? (p.slice(0, p.search(/[*?[\]]/)).replace(/[^/\\]+$/, '') || '.') : p;
    return isPathWithinScope(path.resolve(currentDir, base), root, { allowGlob: false });
  };

  for (const seg of segments) {
    const tokens = seg.tokens;
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) i++;
    if (i >= tokens.length) return false;
    const cmd = baseCommandName(tokens[i]);
    if (!cmd) return false;
    if (SCOPE_DISALLOWED_AUTO_COMMANDS.has(cmd)) return false;
    const args = tokens.slice(i + 1);

    // Reject shell/PowerShell variable expansion in any argument token (`$HOME`, `$env:KEY`, `%USERPROFILE%`)
    for (const a of args) {
      if (ENV_OR_VAR_RE.test(a)) return false;
      if (a === '~' || a.startsWith('~/') || a.startsWith('~\\')) return false;
    }

    if (CD_COMMANDS.has(cmd)) {
      if (seg.piped) return false;
      let target: string | null = null;
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        const low = a.toLowerCase();
        if (low === '-path' || low === '-literalpath') {
          target = args[++j] ?? null;
          continue;
        }
        if (a.startsWith('-')) return false;
        if (target !== null) return false;
        target = a;
      }
      if (!target || target === '-' || !checkPathInScope(target, false)) return false;
      currentDir = path.resolve(currentDir, target);
      continue;
    }

    if (cmd === 'git') {
      if (!isGitSegmentInScope(args, currentDir, root)) return false;
      continue;
    }

    if (cmd === 'find') {
      const paths: string[] = [];
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        if (a.startsWith('-') || a === '!' || a === '(') break;
        paths.push(a);
      }
      for (const p of paths) {
        if (!checkPathInScope(p, false)) return false;
      }
      continue;
    }

    if (cmd === 'sed') {
      let sawScript = false;
      const files: string[] = [];
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        if (a === '-e' || a === '--expression') {
          sawScript = true;
          j++;
          continue;
        }
        if (a.startsWith('--expression=')) {
          sawScript = true;
          continue;
        }
        if (a.startsWith('-')) continue;
        if (!sawScript) {
          sawScript = true;
          continue;
        }
        files.push(a);
      }
      for (const f of files) {
        if (!checkPathInScope(f, true)) return false;
      }
      continue;
    }

    if (SEARCH_COMMANDS.has(cmd)) {
      let hasExplicitPattern = false;
      const positionals: string[] = [];
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        const low = a.toLowerCase();
        if (low === '--hidden' || low === '-.' || low === '--no-ignore' || low === '--no-ignore-vcs' || low === '--unrestricted' || /^-u+$/.test(low)) {
          return false;
        }
        if (low === '-e' || low === '--regexp' || low === '-pattern' || low.startsWith('--regexp=')) {
          hasExplicitPattern = true;
          if (!low.includes('=')) j++;
          continue;
        }
        if (VALUE_FLAGS_PATH.has(low)) {
          const val = args[++j];
          if (!val || !checkPathInScope(val, true)) return false;
          continue;
        }
        const eqPath = low.indexOf('=');
        if (eqPath > 0 && VALUE_FLAGS_PATH.has(low.slice(0, eqPath))) {
          const val = a.slice(eqPath + 1);
          if (!val || !checkPathInScope(val, true)) return false;
          continue;
        }
        if (cmd === 'findstr' && (/^\/[gf]:/i.test(a) || low === '/g' || low === '/f')) {
          const val = a.includes(':') ? a.slice(3) : args[++j];
          if (!val || !checkPathInScope(val, true)) return false;
          continue;
        }
        if (isNonPathValueFlag(cmd, a)) {
          const val = args[++j];
          if (val !== undefined && (low === '-g' || low === '--glob' || low === '--iglob' || low === '--include')) {
            if (val.includes('..') || looksLikeExplicitPath(val) || isSensitiveReadPath(val)) return false;
          }
          continue;
        }
        if (a === '--') {
          for (let k = j + 1; k < args.length; k++) positionals.push(args[k]);
          break;
        }
        if (a.startsWith('-') && a !== '-') continue;
        positionals.push(a);
      }
      const pathArgs = hasExplicitPattern || cmd === 'select-string' || cmd === 'sls' ? positionals : positionals.slice(1);
      for (const p of pathArgs) {
        if (!checkPathInScope(p, true)) return false;
      }
      continue;
    }

    if (FILE_OPERAND_COMMANDS.has(cmd)) {
      const files: string[] = [];
      for (let j = 0; j < args.length; j++) {
        const a = args[j];
        const low = a.toLowerCase();
        if (VALUE_FLAGS_PATH.has(low)) {
          const val = args[++j];
          if (!val || !checkPathInScope(val, true)) return false;
          continue;
        }
        const eqIdx = low.indexOf('=');
        if (eqIdx > 0 && VALUE_FLAGS_PATH.has(low.slice(0, eqIdx))) {
          const val = a.slice(eqIdx + 1);
          if (!val || !checkPathInScope(val, true)) return false;
          continue;
        }
        if (isNonPathValueFlag(cmd, a)) {
          j++;
          continue;
        }
        if (a === '--') {
          for (let k = j + 1; k < args.length; k++) files.push(args[k]);
          break;
        }
        if (a.startsWith('-')) continue;
        files.push(a);
      }
      for (const f of files) {
        if (!checkPathInScope(f, true)) return false;
      }
      continue;
    }

    // Other allowlisted commands (echo, Select-Object, pwd, etc.): still reject any explicit out-of-scope or provider path token
    for (const a of args) {
      if (looksLikeExplicitPath(a) && !checkPathInScope(a, true)) return false;
    }
  }

  return true;
}

const AGY_PATH_KEYS = ['AbsolutePath', 'SearchPath', 'DirectoryPath', 'TargetFile', 'path', 'file_path', 'Path', 'cwd'] as const;

function agyToolPathsInScope(args: Record<string, unknown>, cwd: string | undefined): boolean {
  if (!cwd) return true;
  for (const key of AGY_PATH_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) {
      if (!isPathWithinScope(v, cwd, { allowGlob: key === 'SearchPath' || key === 'path' })) return false;
    }
  }
  return true;
}

function agyToolPathsSafeExternal(args: Record<string, unknown>, cwd: string | undefined): boolean {
  for (const key of AGY_PATH_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) {
      if (!isSafeExternalReadPath(v, cwd, { allowGlob: key === 'SearchPath' || key === 'path' })) return false;
    }
  }
  return true;
}

/** agy PreToolUse sends toolCall.{name,args}. Never infer permission from a generic ACP kind here. */
export function isReadOnlyAgyTool(
  body: unknown,
  cwd?: string,
  opts: { allowShell?: boolean; accessLevel?: RestrictedSubagentAccess } = {},
): boolean {
  const level: RestrictedSubagentAccess = opts.accessLevel ?? 'sandbox';
  const event = asObj(body);
  if (event.hookEventName !== undefined && event.hookEventName !== 'PreToolUse') return false;
  const call = asObj(event.toolCall);
  if (typeof call.name !== 'string') return false;
  if (QED_CHILD_REPLY_TOOLS.has(call.name.trim().toLowerCase())) return true;
  const args = asObj(call.args);
  if (AGY_READ_TOOLS.has(call.name)) {
    return level === 'read-only' ? agyToolPathsSafeExternal(args, cwd) : agyToolPathsInScope(args, cwd);
  }
  if (call.name !== 'run_command') return false;
  if (opts.allowShell === false) return false;
  if (typeof args.CommandLine !== 'string' || !args.CommandLine.trim()) return false;
  const reqCwds = [args.Cwd, args.cwd].filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim());
  if (level === 'read-only') {
    if (reqCwds.some((c) => !isSafeExternalReadPath(c, cwd))) return false;
    const effectiveCwd = reqCwds[0] ? (cwd ? path.resolve(cwd, reqCwds[0]) : reqCwds[0]) : cwd;
    return !commandTargetsSensitivePath(args.CommandLine, effectiveCwd);
  }
  if (cwd && reqCwds.some((c) => !isPathWithinScope(c, cwd))) return false;
  const effectiveCwd = reqCwds[0] ? (cwd ? path.resolve(cwd, reqCwds[0]) : reqCwds[0]) : cwd;
  return effectiveCwd ? isReadOnlyShellCommandInScope(args.CommandLine, effectiveCwd) : isReadOnlyShellCommand(args.CommandLine);
}

export interface ReadOnlyAgyPermissionOptions {
  /** Workspace root to confine read tools and shell commands to (Level 3 `sandbox`) or resolve relative paths against (Level 2 `read-only`). */
  cwd?: string;
  /** Whether owner policy (`agent_permissions === 'full'`) permits auto-approving shell commands. */
  allowShell?: boolean;
  /** Restricted subagent level: `'sandbox'` (strict cwd + simple shell allowlist, default) or `'read-only'` (external reads + Python/scripts, no writes/secrets). */
  accessLevel?: RestrictedSubagentAccess;
}

/**
 * True iff an Antigravity ACP `session/request_permission` payload is safe to allow in a restricted child (`read-only` or `sandbox`).
 * Never trusts a bare ACP `kind` without a verified read tool name, denies all write/edit/delete tools,
 * enforces directory scope in `'sandbox'` or sensitive-secret exclusion in `'read-only'`,
 * and requires explicit shell auto-approval policy (`allowShell: true`) for `run_command`.
 */
export function isReadOnlyAgyPermission(params: unknown, opts: ReadOnlyAgyPermissionOptions = {}): boolean {
  const level: RestrictedSubagentAccess = opts.accessLevel ?? 'sandbox';
  const p = asObj(params);
  const tc = asObj(p.toolCall);
  if (!Object.keys(tc).length) return false;
  const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : '';
  const kind = typeof tc.kind === 'string' ? tc.kind.trim().toLowerCase() : '';

  if (!name || AGY_DENIED_TOOLS.has(name)) return false;
  if (QED_CHILD_REPLY_TOOLS.has(name)) return true;
  if (kind === 'edit' || kind === 'write' || kind === 'delete') return false;

  const args = asObj(tc.args);
  const rawInput = asObj(tc.rawInput);
  const mergedArgs = Object.keys(args).length ? args : rawInput;

  if (name === 'run_command' || kind === 'execute') {
    if (name !== 'run_command') return false;
    if (opts.allowShell !== true) return false;
    const cmd =
      (typeof args.CommandLine === 'string' && args.CommandLine) ||
      (typeof args.command === 'string' && args.command) ||
      (typeof rawInput.CommandLine === 'string' && rawInput.CommandLine) ||
      (typeof rawInput.command === 'string' && rawInput.command) ||
      '';
    if (!cmd.trim()) return false;
    const reqCwds = [args.Cwd, args.cwd, rawInput.Cwd, rawInput.cwd]
      .filter((v): v is string => typeof v === 'string' && !!v.trim())
      .map((v) => v.trim());
    if (level === 'read-only') {
      if (reqCwds.some((c) => !isSafeExternalReadPath(c, opts.cwd))) return false;
      const effectiveCwd = reqCwds[0] ? (opts.cwd ? path.resolve(opts.cwd, reqCwds[0]) : reqCwds[0]) : opts.cwd;
      return !commandTargetsSensitivePath(cmd, effectiveCwd);
    }
    if (opts.cwd && reqCwds.some((c) => !isPathWithinScope(c, opts.cwd!))) return false;
    const effectiveCwd = reqCwds[0] ? (opts.cwd ? path.resolve(opts.cwd, reqCwds[0]) : reqCwds[0]) : opts.cwd;
    return effectiveCwd ? isReadOnlyShellCommandInScope(cmd, effectiveCwd) : isReadOnlyShellCommand(cmd);
  }

  if (AGY_READ_TOOLS.has(name)) {
    return level === 'read-only' ? agyToolPathsSafeExternal(mergedArgs, opts.cwd) : agyToolPathsInScope(mergedArgs, opts.cwd);
  }
  return false;
}

/** True iff a Codex `item/commandExecution/requestApproval` or `execCommandApproval` payload is safe in Level 3 (`sandbox` / legacy `plan`). */
export function isReadOnlyCodexCommand(params: unknown, cwd?: string): boolean {
  const p = asObj(params);
  const reqCwd = typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : '';
  if (reqCwd && cwd && !isPathWithinScope(reqCwd, cwd)) return false;
  const effectiveCwd = reqCwd ? (cwd ? path.resolve(cwd, reqCwd) : reqCwd) : cwd || '';
  const cmd = p.command;
  if (typeof cmd === 'string') {
    return effectiveCwd ? isReadOnlyShellCommandInScope(cmd, effectiveCwd) : isReadOnlyShellCommand(cmd);
  }
  if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((x) => typeof x === 'string')) {
    const list = cmd as string[];
    const unwrapped = unwrapOuterShellTokens(list);
    if (unwrapped !== null) {
      return effectiveCwd ? isReadOnlyShellCommandInScope(unwrapped, effectiveCwd) : isReadOnlyShellCommand(unwrapped);
    }
    if (['powershell', 'pwsh', 'cmd', 'sh', 'bash', 'zsh', 'dash', 'ash'].includes(shellWrapperBase(list[0]))) {
      return false;
    }
    if (!isReadOnlySegment(list)) return false;
    if (effectiveCwd) {
      const joined = list.map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(' ');
      return isReadOnlyShellCommandInScope(joined, effectiveCwd);
    }
    return true;
  }
  return false;
}

/**
 * True iff a Codex `item/commandExecution/requestApproval` or `execCommandApproval` payload is allowed in Level 2
 * (`read-only`, «только чтение»): allows Python/analysis scripts and external paths while rejecting empty commands
 * and references to sensitive secret files or directories (T-393).
 */
export function isSafeCodexReadOnlyCommand(params: unknown, cwd?: string): boolean {
  const p = asObj(params);
  const reqCwd = typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : '';
  if (reqCwd && !isSafeExternalReadPath(reqCwd, cwd)) return false;
  const effectiveCwd = reqCwd ? (cwd ? path.resolve(cwd, reqCwd) : reqCwd) : cwd || '';
  const cmd = p.command;
  if (typeof cmd === 'string') {
    return !!cmd.trim() && !commandTargetsSensitivePath(cmd, effectiveCwd || undefined);
  }
  if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((x) => typeof x === 'string')) {
    const list = cmd as string[];
    const unwrapped = unwrapOuterShellTokens(list);
    const text = unwrapped ?? list.map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(' ');
    return !!text.trim() && !commandTargetsSensitivePath(text, effectiveCwd || undefined);
  }
  return false;
}

/** Evaluates a Claude Code `PreToolUse` / `PermissionRequest` payload for a restricted (`read-only` or `sandbox`) child subagent (T-313, T-393). */
export function isReadOnlyClaudeTool(
  body: unknown,
  opts: { accessLevel?: RestrictedSubagentAccess; cwd?: string; checkReadPaths?: boolean } = {},
): { allow: true } | { allow: false; reason: string } {
  const level: RestrictedSubagentAccess = opts.accessLevel ?? 'sandbox';
  const b = asObj(body);
  const name = typeof b.tool_name === 'string' ? b.tool_name.trim().toLowerCase() : '';
  if (QED_CHILD_REPLY_TOOLS.has(name)) return { allow: true };
  if (name.startsWith('mcp__')) return { allow: false, reason: 'В режиме чтения инструменты MCP недоступны.' };
  if (CLAUDE_PLAN_DENY_SET.has(name)) {
    return {
      allow: false,
      reason: 'Дочерний субагент работает без режима плана — выполни задачу напрямую и верни итоговый ответ текстом.',
    };
  }
  if (CLAUDE_READONLY_DENY_SET.has(name)) {
    return {
      allow: false,
      reason: 'Субагент запущен в режиме только чтения: запись и изменение файлов запрещены.',
    };
  }
  const input = asObj(b.tool_input);
  if (CLAUDE_SHELL_TOOL_SET.has(name)) {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (level === 'read-only') {
      if (!cmd.trim()) {
        return { allow: false, reason: 'Команда оболочки пустая.' };
      }
      if (commandTargetsSensitivePath(cmd, opts.cwd)) {
        return { allow: false, reason: 'Чтение чувствительных секретных файлов запрещено в режиме только чтения.' };
      }
      return { allow: true };
    }
    if (isReadOnlyShellCommand(cmd)) return { allow: true };
    return {
      allow: false,
      reason:
        'Субагент запущен в режиме «только своя папка» (жёсткая песочница): эта команда не входит в белый список безопасного чтения. Используй Read, Grep, Glob или безопасные команды чтения без Python.',
    };
  }
  if (name === 'read') {
    if (opts.checkReadPaths) {
      const filePath = typeof input.file_path === 'string' ? input.file_path.trim() : '';
      if (filePath) {
        if (level === 'read-only') {
          if (!isSafeExternalReadPath(filePath, opts.cwd)) {
            return { allow: false, reason: 'Чтение чувствительных секретных файлов запрещено в режиме только чтения.' };
          }
        } else if (opts.cwd ? !isPathWithinScope(filePath, opts.cwd) : isSensitiveReadPath(filePath)) {
          return {
            allow: false,
            reason: 'Субагент запущен в режиме «только своя папка» (жёсткая песочница): чтение вне рабочей папки и секретных файлов запрещено.',
          };
        }
      }
    }
    return { allow: true };
  }
  if (name === 'grep' || name === 'glob' || name === 'ls') {
    if (name === 'ls' && level !== 'read-only') {
      return { allow: false, reason: 'Этот инструмент не разрешён в режиме чтения. Используй Read, Grep или Glob.' };
    }
    if (opts.checkReadPaths) {
      const dir = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '';
      const glob = typeof input.glob === 'string' ? input.glob : '';
      const pat = typeof input.pattern === 'string' ? input.pattern : '';
      if (level === 'read-only') {
        if (dir && !isSafeExternalReadPath(dir, opts.cwd, { allowGlob: true })) {
          return { allow: false, reason: 'Чтение чувствительных секретных файлов запрещено в режиме только чтения.' };
        }
        if ((glob && isSensitiveReadPath(glob)) || (name === 'glob' && pat && isSensitiveReadPath(pat))) {
          return { allow: false, reason: 'Чтение чувствительных секретных файлов запрещено в режиме только чтения.' };
        }
      } else {
        if (dir && (opts.cwd ? !isPathWithinScope(dir, opts.cwd, { allowGlob: true }) : isSensitiveReadPath(dir))) {
          return {
            allow: false,
            reason: 'Субагент запущен в режиме «только своя папка» (жёсткая песочница): чтение вне рабочей папки и секретных файлов запрещено.',
          };
        }
        if ((glob && isSensitiveReadPath(glob)) || (name === 'glob' && pat && isSensitiveReadPath(pat))) {
          return { allow: false, reason: 'Чтение чувствительных секретных файлов запрещено в режиме чтения.' };
        }
      }
    }
    return { allow: true };
  }
  if (name === 'askuserquestion' || name === 'toolsearch') return { allow: true };
  if (level === 'read-only' && (name === 'webfetch' || name === 'websearch')) return { allow: true };
  return { allow: false, reason: 'Этот инструмент не разрешён в режиме чтения. Используй Read, Grep или Glob.' };
}

/**
 * True iff a restricted child Claude Code `PermissionRequest` has PROVEN read permission and may be auto-allowed
 * without prompting the owner (T-349, T-393):
 * - Real policy must allow automatic execution (`allowFull === true`: owner's `agent_permissions === 'full'`
 *   both at launch and now, and caller did not explicitly request `mode: 'default'`).
 * - Tool must pass `isReadOnlyClaudeTool` for the active level (never AskUserQuestion, writes, MCP, or unknown tools).
 * - In Level 3 (`sandbox`, default): paths and shell commands must stay strictly inside `cwd` with no symlink escapes or sensitive secrets.
 * - In Level 2 (`read-only`): external read paths and Python/analysis shell commands are allowed while blocking sensitive secret files and symlinks to them.
 * Passing the shell check alone NEVER grants consent when `allowFull` is false.
 */
export function canAutoAllowReadOnlyClaudePermission(
  body: unknown,
  opts: { cwd: string; allowFull: boolean; accessLevel?: RestrictedSubagentAccess },
): boolean {
  const level: RestrictedSubagentAccess = opts.accessLevel ?? 'sandbox';
  if (!opts.allowFull || !opts.cwd.trim()) return false;
  if (!isReadOnlyClaudeTool(body, { accessLevel: level, cwd: opts.cwd }).allow) return false;
  const b = asObj(body);
  const name = typeof b.tool_name === 'string' ? b.tool_name.trim().toLowerCase() : '';
  const input = asObj(b.tool_input);

  if (name === 'read') {
    const filePath = typeof input.file_path === 'string' ? input.file_path : '';
    if (!filePath) return false;
    return level === 'read-only' ? isSafeExternalReadPath(filePath, opts.cwd) : isPathWithinScope(filePath, opts.cwd);
  }
  if (name === 'grep' || name === 'glob' || (level === 'read-only' && name === 'ls')) {
    const dir = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : '';
    const pat = typeof input.pattern === 'string' ? input.pattern : '';
    const glob = typeof input.glob === 'string' ? input.glob : '';
    if (level === 'read-only') {
      if (dir && !isSafeExternalReadPath(dir, opts.cwd, { allowGlob: true })) return false;
      if (glob && isSensitiveReadPath(glob)) return false;
      if (name === 'glob' && pat && isSensitiveReadPath(pat)) return false;
      return true;
    }
    if (dir && !isPathWithinScope(dir, opts.cwd)) return false;
    for (const s of [pat, glob]) {
      if (s && (s.includes('..') || s.startsWith('/') || s.startsWith('\\') || s.startsWith('~') || /^[A-Za-z]:/.test(s))) {
        if (name === 'glob' || s === glob) return false;
      }
    }
    if (glob && isSensitiveReadPath(glob)) return false;
    if (name === 'glob' && pat && isSensitiveReadPath(pat)) return false;
    return true;
  }
  if (name === 'toolsearch' || QED_CHILD_REPLY_TOOLS.has(name)) return true;
  if (level === 'read-only' && (name === 'webfetch' || name === 'websearch')) return true;
  if (CLAUDE_SHELL_TOOL_SET.has(name)) {
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (!cmd.trim()) return false;
    return level === 'read-only' ? !commandTargetsSensitivePath(cmd, opts.cwd) : isReadOnlyShellCommandInScope(cmd, opts.cwd);
  }
  return false;
}
