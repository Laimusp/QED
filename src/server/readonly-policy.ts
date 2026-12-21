/**
 * Strict read-only policy for `--mode plan` live subagents (T-306, T-313):
 * allows safe code-inspection tools and allowlisted read-only shell commands (git status/diff/log,
 * Get-Content, Select-String, rg, ls, cat, head, tail, etc.) while denying writes, edits, deletions,
 * file redirections, command substitutions, scriptblocks, and non-allowlisted executables.
 */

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
function splitSafeSegments(script: string): string[][] | null {
  if (!script.trim() || script.includes('\0')) return null;
  const segments: string[][] = [];
  let seg: string[] = [];
  let cur = '';
  let has = false;
  let quote: "'" | '"' | null = null;

  const pushTok = () => {
    if (has) {
      seg.push(cur);
      cur = '';
      has = false;
    }
  };
  const pushSeg = () => {
    pushTok();
    if (seg.length) {
      segments.push(seg);
      seg = [];
    }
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
      pushSeg();
      continue;
    }
    if (ch === '|') {
      pushSeg();
      if (next === '|') i++;
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        pushSeg();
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
  pushSeg();
  return segments.length ? segments : null;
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

/** agy PreToolUse sends toolCall.{name,args}. Never infer permission from a generic ACP kind here. */
export function isReadOnlyAgyTool(body: unknown): boolean {
  const event = asObj(body);
  if (event.hookEventName !== undefined && event.hookEventName !== 'PreToolUse') return false;
  const call = asObj(event.toolCall);
  if (typeof call.name !== 'string') return false;
  if (AGY_READ_TOOLS.has(call.name)) return true;
  if (call.name !== 'run_command') return false;
  const args = asObj(call.args);
  return typeof args.CommandLine === 'string' && isReadOnlyShellCommand(args.CommandLine);
}

/** True iff an Antigravity ACP `session/request_permission` payload is safe to allow in `--mode plan` (read-only). */
export function isReadOnlyAgyPermission(params: unknown): boolean {
  const p = asObj(params);
  const tc = asObj(p.toolCall);
  if (!Object.keys(tc).length) return false;
  const name = typeof tc.name === 'string' ? tc.name.trim().toLowerCase() : '';
  const kind = typeof tc.kind === 'string' ? tc.kind.trim().toLowerCase() : '';

  if (name && AGY_DENIED_TOOLS.has(name)) return false;
  if (kind === 'edit' || kind === 'write' || kind === 'delete') return false;

  if (name === 'run_command' || kind === 'execute') {
    const args = asObj(tc.args);
    const rawInput = asObj(tc.rawInput);
    const cmd =
      (typeof args.CommandLine === 'string' && args.CommandLine) ||
      (typeof args.command === 'string' && args.command) ||
      (typeof rawInput.CommandLine === 'string' && rawInput.CommandLine) ||
      (typeof rawInput.command === 'string' && rawInput.command) ||
      '';
    return cmd ? isReadOnlyShellCommand(cmd) : false;
  }

  if (name && AGY_READ_TOOLS.has(name)) return true;
  if (kind === 'read' || kind === 'search') return true;
  return false;
}

/** True iff a Codex `item/commandExecution/requestApproval` or `execCommandApproval` payload is safe in `--mode plan`. */
export function isReadOnlyCodexCommand(params: unknown): boolean {
  const p = asObj(params);
  const cmd = p.command;
  if (typeof cmd === 'string') return isReadOnlyShellCommand(cmd);
  if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((x) => typeof x === 'string')) {
    const list = cmd as string[];
    const unwrapped = unwrapOuterShellTokens(list);
    if (unwrapped !== null) return isReadOnlyShellCommand(unwrapped);
    if (['powershell', 'pwsh', 'cmd', 'sh', 'bash', 'zsh', 'dash', 'ash'].includes(shellWrapperBase(list[0]))) {
      return false;
    }
    return isReadOnlySegment(list);
  }
  return false;
}

/** Evaluates a Claude Code `PreToolUse` / `PermissionRequest` payload for a read-only (`mode: 'plan'`) child subagent (T-313). */
export function isReadOnlyClaudeTool(body: unknown): { allow: true } | { allow: false; reason: string } {
  const b = asObj(body);
  const name = typeof b.tool_name === 'string' ? b.tool_name.trim().toLowerCase() : '';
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
  if (CLAUDE_SHELL_TOOL_SET.has(name)) {
    const input = asObj(b.tool_input);
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (isReadOnlyShellCommand(cmd)) return { allow: true };
    return {
      allow: false,
      reason:
        'Субагент запущен в режиме только чтения: эта команда не входит в белый список безопасного чтения. Используй Read, Grep, Glob или безопасные команды чтения.',
    };
  }
  if (['read', 'grep', 'glob', 'askuserquestion', 'toolsearch'].includes(name)) return { allow: true };
  return { allow: false, reason: 'Этот инструмент не разрешён в режиме чтения. Используй Read, Grep или Glob.' };
}
