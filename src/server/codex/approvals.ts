/**
 * Codex approval protocol parsing, formatting, dedupe keys and wire responses (T-348).
 *
 * Covers both current v2 server requests (`item/commandExecution/requestApproval`,
 * `item/fileChange/requestApproval`, `item/permissions/requestApproval`) and legacy v1 requests
 * (`execCommandApproval`, `applyPatchApproval`).
 *
 * Distinguishes explicit user denial (`user_denied`), policy denial (`policy_denied`), cancellation (`cancelled`),
 * timeout (`timed_out`), unavailable/non-approvable requests (`unavailable`), transport failures (`failed`),
 * external resolution (`resolved_elsewhere`), and single-use approval (`approved`).
 */
import type { SessionPermission } from '../../shared/api.js';
import { checkCodexApprovalWrite, type HomeGuardContext, type HomeGuardResult } from '../../shared/homeguard.js';
import { shorten } from '../../shared/labels.js';
import { TITLE_MAX, clip, relPath, toolTitle } from '../chat/parse.js';
import { isReadOnlyCodexCommand, isSafeCodexReadOnlyCommand, isSafeExternalReadPath, type RestrictedSubagentAccess } from '../readonly-policy.js';
import { unwrapShell } from './items.js';
import type { CodexSandbox } from './policy.js';
import type { ServerRequest } from './rpc.js';

export const CODEX_APPROVAL_METHODS = [
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'execCommandApproval',
  'applyPatchApproval',
] as const;

export type CodexApprovalMethod = (typeof CODEX_APPROVAL_METHODS)[number];

export type CodexApprovalOutcome =
  | 'approved'
  | 'user_denied'
  | 'policy_denied'
  | 'cancelled'
  | 'timed_out'
  | 'unavailable'
  | 'failed'
  | 'resolved_elsewhere';

export type CodexApprovalWireAction =
  | { kind: 'respond'; result: Record<string, unknown> }
  | { kind: 'fail'; code: number; message: string }
  | { kind: 'none' };

export interface CachedFileChange {
  path: string;
  kind: 'add' | 'delete' | 'update';
  movePath?: string;
  diff?: string;
}

const APPROVAL_METHOD_SET = new Set<string>(CODEX_APPROVAL_METHODS);

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function isCodexApprovalMethod(method: string): method is CodexApprovalMethod {
  return APPROVAL_METHOD_SET.has(method);
}

/** Thread / conversation id attached to a Codex approval request; null when absent. */
export function approvalThreadId(params: unknown): string | null {
  const p = obj(params);
  return str(p.threadId) || str(p.conversationId) || null;
}

/** Turn id attached to a v2 Codex approval request; null when absent. */
export function approvalTurnId(params: unknown): string | null {
  return str(obj(params).turnId) || null;
}

/** Item / call id attached to a Codex approval request; null when absent. */
export function approvalItemId(params: unknown): string | null {
  const p = obj(params);
  return str(p.itemId) || str(p.callId) || null;
}

/**
 * Stable logical deduplication key for a Codex approval request across redeliveries and reconnects.
 * Disambiguates multiple callbacks belonging to one `itemId` using `approvalId` and `kind`.
 */
export function approvalDedupeKey(req: Pick<ServerRequest, 'id' | 'method' | 'params'>): string {
  const p = obj(req.params);
  const thread = str(p.threadId) || str(p.conversationId);
  const turn = str(p.turnId);
  const item = str(p.itemId) || str(p.callId);
  const approval = str(p.approvalId);
  const kind = str(p.kind);
  if (item || approval) {
    return `${req.method}|${thread}|${turn}|${item}|${approval}|${kind}`;
  }
  return `req|${req.method}|${String(req.id)}`;
}

/**
 * True when `availableDecisions` is absent or explicitly includes single-use `'accept'`.
 * Never falls back to `'acceptForSession'` or policy amendment variants.
 */
export function hasAcceptDecision(params: unknown): boolean {
  const list = obj(params).availableDecisions;
  if (!Array.isArray(list)) return true;
  return list.includes('accept');
}

function sanitizeFileSystemPath(raw: unknown): Record<string, unknown> | null {
  const p = obj(raw);
  if (p.type === 'path' && typeof p.path === 'string' && p.path) return { type: 'path', path: p.path };
  if (p.type === 'glob_pattern' && typeof p.pattern === 'string' && p.pattern) return { type: 'glob_pattern', pattern: p.pattern };
  if (p.type === 'special' && typeof p.value === 'string' && p.value) return { type: 'special', value: p.value };
  return null;
}

function sanitizeFileSystemPermissions(raw: unknown): Record<string, unknown> | null {
  const fs = obj(raw);
  const read = Array.isArray(fs.read) ? fs.read.filter((x): x is string => typeof x === 'string' && x.length > 0) : null;
  const write = Array.isArray(fs.write) ? fs.write.filter((x): x is string => typeof x === 'string' && x.length > 0) : null;
  const entries = Array.isArray(fs.entries)
    ? fs.entries
        .map((e) => {
          const eo = obj(e);
          const pathObj = sanitizeFileSystemPath(eo.path);
          const access = eo.access === 'read' || eo.access === 'write' || eo.access === 'deny' ? eo.access : null;
          return pathObj && access ? { path: pathObj, access } : null;
        })
        .filter((x): x is { path: Record<string, unknown>; access: 'read' | 'write' | 'deny' } => x !== null)
    : [];
  const depth = typeof fs.globScanMaxDepth === 'number' && Number.isInteger(fs.globScanMaxDepth) && fs.globScanMaxDepth >= 0 ? fs.globScanMaxDepth : undefined;

  const hasRead = !!(read && read.length > 0);
  const hasWrite = !!(write && write.length > 0);
  const hasEntries = entries.length > 0;
  if (!hasRead && !hasWrite && !hasEntries && depth === undefined) return null;

  const out: Record<string, unknown> = {
    read: hasRead ? read : null,
    write: hasWrite ? write : null,
  };
  if (hasEntries) out.entries = entries;
  if (depth !== undefined) out.globScanMaxDepth = depth;
  return out;
}

/**
 * Validates and copies only recognized requested permissions (`network`, `fileSystem`) into a `GrantedPermissionProfile`.
 * Never synthesizes permissions that were not requested.
 */
export function sanitizeGrantedPermissions(raw: unknown): { granted: Record<string, unknown>; empty: boolean } {
  const p = obj(raw);
  const granted: Record<string, unknown> = {};
  if (p.network === true) {
    granted.network = { enabled: true };
  } else if (p.network && typeof p.network === 'object' && !Array.isArray(p.network)) {
    const net = obj(p.network);
    if (net.enabled === true) granted.network = { enabled: true };
  }
  const fs = sanitizeFileSystemPermissions(p.fileSystem);
  if (fs) granted.fileSystem = fs;
  return { granted, empty: Object.keys(granted).length === 0 };
}

/**
 * Checks a Codex approval request against QED's home-root/OS-system write guard (T-376).
 * Returns `{ allow: true }` when homeguard is disabled or the target is allowed; otherwise `{ allow: false, ... }`
 * so `CodexSession` can immediately settle the approval as `policy_denied`.
 */
export function checkCodexApprovalHomeGuard(
  method: CodexApprovalMethod,
  params: unknown,
  cachedFiles: readonly CachedFileChange[] | undefined,
  cwd: string,
  homeGuard: HomeGuardContext | null | undefined,
): HomeGuardResult {
  if (!homeGuard) return { allow: true };
  return checkCodexApprovalWrite(method, params, cachedFiles, { ...homeGuard, cwd });
}

/**
 * Strict read-only auto-approval check (Level 3 `sandbox` / legacy `plan`): only allowlisted read-only commands
 * inside `cwd` (when provided) without stdin input, network escalation, or additional permissions may pass.
 */
export function canAutoApproveInReadOnly(
  method: CodexApprovalMethod,
  params: unknown,
  opts: { cwd?: string } = {},
): boolean {
  if (method !== 'item/commandExecution/requestApproval' && method !== 'execCommandApproval') return false;
  const p = obj(params);
  if (method === 'item/commandExecution/requestApproval') {
    const kind = str(p.kind);
    if (kind && kind !== 'command') return false;
    if (p.networkApprovalContext) return false;
    if (p.additionalPermissions && !sanitizeGrantedPermissions(p.additionalPermissions).empty) return false;
    if (!hasAcceptDecision(p)) return false;
  }
  return isReadOnlyCodexCommand(p, opts.cwd);
}

/** True when a requested `PermissionProfile` (`additionalPermissions` / `permissions`) only asks for safe non-sensitive read access. */
function isReadOnlyPermissionProfile(raw: unknown, cwd?: string): { allowed: boolean; empty: boolean } {
  const { granted, empty } = sanitizeGrantedPermissions(raw);
  if (empty) return { allowed: true, empty: true };
  if (granted.network !== undefined) return { allowed: false, empty: false };
  const fs = obj(granted.fileSystem);
  if (Array.isArray(fs.write) && fs.write.length > 0) return { allowed: false, empty: false };
  const reads = Array.isArray(fs.read) ? (fs.read as string[]) : [];
  for (const r of reads) {
    if (!isSafeExternalReadPath(r, cwd, { allowGlob: true })) return { allowed: false, empty: false };
  }
  const entries = Array.isArray(fs.entries) ? (fs.entries as Array<Record<string, unknown>>) : [];
  for (const e of entries) {
    if (e.access === 'write') return { allowed: false, empty: false };
    if (e.access === 'read') {
      const po = obj(e.path);
      const target = po.type === 'path' ? str(po.path) : po.type === 'glob_pattern' ? str(po.pattern) : '';
      if (!target || !isSafeExternalReadPath(target, cwd, { allowGlob: true })) return { allowed: false, empty: false };
    }
  }
  return { allowed: true, empty: false };
}

/**
 * Evaluates a Codex approval request under a restricted subagent level (T-393):
 * - Level 3 (`sandbox`): allows ONLY clean allowlisted read-only commands inside `cwd`; denies everything else.
 * - Level 2 (`read-only`): ALWAYS denies `apply_patch` / file changes, write/network permissions, and commands
 *   targeting sensitive secret files; allows Python/analysis commands and non-sensitive read permissions automatically
 *   when owner policy is `full` (`allowFull: true`), or holds them for human approval (`ask`) in `safe` mode.
 */
export function classifyCodexReadOnlyApproval(
  method: CodexApprovalMethod,
  params: unknown,
  opts: { level: RestrictedSubagentAccess; cwd?: string; allowFull: boolean },
): 'approve' | 'ask' | 'deny' {
  if (opts.level === 'sandbox') {
    return canAutoApproveInReadOnly(method, params, { cwd: opts.cwd }) ? 'approve' : 'deny';
  }
  // Level 2 (`read-only`): direct file edits / apply_patch are unconditionally blocked.
  if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
    return 'deny';
  }
  const p = obj(params);
  if (method === 'item/permissions/requestApproval') {
    const check = isReadOnlyPermissionProfile(p.permissions, opts.cwd);
    if (check.empty || !check.allowed) return 'deny';
    return opts.allowFull ? 'approve' : 'ask';
  }
  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    if (method === 'item/commandExecution/requestApproval') {
      const kind = str(p.kind);
      if (kind && kind !== 'command') return 'deny';
      if (p.networkApprovalContext) return 'deny';
      if (p.additionalPermissions) {
        const extra = isReadOnlyPermissionProfile(p.additionalPermissions, opts.cwd);
        if (!extra.allowed) return 'deny';
      }
      if (!hasAcceptDecision(p)) return 'deny';
    }
    if (!isSafeCodexReadOnlyCommand(p, opts.cwd)) return 'deny';
    return opts.allowFull ? 'approve' : 'ask';
  }
  return 'deny';
}

/** Extracts file paths and diffs from a v2 `fileChange` item or `item/fileChange/patchUpdated` changes array. */
export function extractFileChangesFromItem(changesRaw: unknown): CachedFileChange[] {
  if (!Array.isArray(changesRaw)) return [];
  const out: CachedFileChange[] = [];
  for (const raw of changesRaw) {
    const c = obj(raw);
    const filePath = str(c.path);
    if (!filePath) continue;
    const k = obj(c.kind);
    const kType = typeof c.kind === 'string' ? c.kind : str(k.type);
    const kind: CachedFileChange['kind'] = kType === 'add' ? 'add' : kType === 'delete' ? 'delete' : 'update';
    const movePath = str(k.move_path) || str(k.movePath) || undefined;
    const diff = str(c.diff) || undefined;
    out.push({ path: filePath, kind, ...(movePath ? { movePath } : {}), ...(diff ? { diff } : {}) });
  }
  return out;
}

/** Extracts file paths and diffs from a legacy v1 `applyPatchApproval` `fileChanges` map. */
export function extractFileChangesFromLegacy(fileChangesRaw: unknown): CachedFileChange[] {
  const map = obj(fileChangesRaw);
  const out: CachedFileChange[] = [];
  for (const [filePath, raw] of Object.entries(map)) {
    if (!filePath) continue;
    const c = obj(raw);
    const kind: CachedFileChange['kind'] = c.type === 'add' ? 'add' : c.type === 'delete' ? 'delete' : 'update';
    const movePath = str(c.move_path) || str(c.movePath) || undefined;
    const diff = str(c.unified_diff) || str(c.content) || undefined;
    out.push({ path: filePath, kind, ...(movePath ? { movePath } : {}), ...(diff ? { diff } : {}) });
  }
  return out;
}

function formatLegacyCommand(raw: unknown): string {
  if (typeof raw === 'string') return unwrapShell(raw);
  if (!Array.isArray(raw)) return '';
  const argv = raw.filter((x): x is string => typeof x === 'string');
  if (!argv.length) return '';
  if (argv.length >= 3) {
    const exe = (argv[0].split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
    if ((exe === 'powershell' || exe === 'pwsh') && /^-(?:c|command)$/i.test(argv[1])) return argv.slice(2).join(' ');
    if ((exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash') && /^-[a-z]*c[a-z]*$/.test(argv[1])) return argv.slice(2).join(' ');
    if (exe === 'cmd' && /^\/c$/i.test(argv[1])) return argv.slice(2).join(' ');
  }
  return argv.join(' ');
}

function formatPermissionsSummary(raw: unknown, cwd: string): { title: string; lines: string[] } {
  const { granted } = sanitizeGrantedPermissions(raw);
  const titleParts: string[] = [];
  const lines: string[] = [];
  if (obj(granted.network).enabled === true) {
    titleParts.push('доступ в сеть');
    lines.push('сеть: разрешить');
  }
  const fs = obj(granted.fileSystem);
  const reads = Array.isArray(fs.read) ? (fs.read as string[]) : [];
  const writes = Array.isArray(fs.write) ? (fs.write as string[]) : [];
  if (reads.length) {
    const shown = reads.map((p) => relPath(p, cwd));
    titleParts.push(`чтение ${shown[0]}${shown.length > 1 ? ` и ещё ${shown.length - 1}` : ''}`);
    lines.push(`чтение:\n${shown.map((p) => `  ${p}`).join('\n')}`);
  }
  if (writes.length) {
    const shown = writes.map((p) => relPath(p, cwd));
    titleParts.push(`запись ${shown[0]}${shown.length > 1 ? ` и ещё ${shown.length - 1}` : ''}`);
    lines.push(`запись:\n${shown.map((p) => `  ${p}`).join('\n')}`);
  }
  const entries = Array.isArray(fs.entries) ? (fs.entries as Array<Record<string, unknown>>) : [];
  if (entries.length) {
    const labels = entries.map((e) => {
      const po = obj(e.path);
      const target = po.type === 'path' ? relPath(str(po.path), cwd) : po.type === 'glob_pattern' ? str(po.pattern) : str(po.value);
      const access = e.access === 'write' ? 'запись' : e.access === 'read' ? 'чтение' : 'запрет';
      return `${access}: ${target}`;
    });
    if (!titleParts.length) titleParts.push(labels[0] + (labels.length > 1 ? ` и ещё ${labels.length - 1}` : ''));
    lines.push(...labels);
  }
  return { title: shorten(titleParts.join(', ') || 'дополнительные права', TITLE_MAX), lines };
}

function formatFileChangesView(
  changes: readonly CachedFileChange[],
  cwd: string,
  reason: string,
  grantRoot: string,
): { tool: string; title: string; detail?: string } {
  const allAdd = changes.length > 0 && changes.every((c) => c.kind === 'add');
  const tool = allAdd ? 'Write' : 'Edit';
  const rels = changes.map((c) => {
    const from = relPath(c.path, cwd);
    return c.movePath && c.movePath !== c.path ? `${from} → ${relPath(c.movePath, cwd)}` : from;
  });
  const title =
    rels.length === 1
      ? shorten(rels[0], TITLE_MAX)
      : rels.length > 1
        ? shorten(`${rels[0]} и ещё ${rels.length - 1}`, TITLE_MAX)
        : grantRoot
          ? shorten(relPath(grantRoot, cwd), TITLE_MAX)
          : 'изменение файлов';

  const parts: string[] = [];
  if (reason) parts.push(reason);
  if (grantRoot) parts.push(`папка: ${relPath(grantRoot, cwd)}`);
  if (changes.length) {
    for (let i = 0; i < changes.length; i++) {
      const c = changes[i];
      const mark = c.kind === 'add' ? 'новый файл' : c.kind === 'delete' ? 'удаление' : 'правка';
      const headLine = `${mark}: ${rels[i]}`;
      parts.push(c.diff ? `${headLine}\n${c.diff}` : headLine);
    }
  }
  const detail = parts.length ? clip(parts.join('\n\n')) : undefined;
  return { tool, title, ...(detail ? { detail } : {}) };
}

/** Builds the board's `SessionPermission` view shown in `<PermissionAsk>` for any Codex approval request. */
export function buildApprovalView(opts: {
  ask: string;
  method: CodexApprovalMethod;
  params: unknown;
  cwd: string;
  cachedFiles?: readonly CachedFileChange[];
  agent?: string;
}): SessionPermission {
  const p = obj(opts.params);
  const reason = str(p.reason).trim();
  const baseAgent = opts.agent !== undefined ? { agent: opts.agent } : {};

  if (opts.method === 'item/commandExecution/requestApproval' || opts.method === 'execCommandApproval') {
    const rawCmd =
      opts.method === 'execCommandApproval'
        ? formatLegacyCommand(p.command)
        : unwrapShell(str(p.command));
    const parsed = (Array.isArray(p.commandActions) ? p.commandActions : [])
      .map((a) => str(obj(a).command).trim())
      .filter(Boolean);
    const kind = str(p.kind);
    const shown = parsed.length === 1 ? parsed[0] : rawCmd;
    const title =
      kind === 'writeStdin'
        ? shorten(reason || shown || 'ввод в запущенную команду', TITLE_MAX)
        : toolTitle('Bash', { command: shown || reason || 'команда' }, opts.cwd);

    const lines: string[] = [];
    if (kind === 'writeStdin') lines.push('Ввод в запущенную команду');
    if (reason) lines.push(reason);
    if (rawCmd) lines.push(rawCmd);
    const reqCwd = str(p.cwd);
    if (reqCwd) {
      const rel = relPath(reqCwd, opts.cwd);
      if (rel && rel !== '.') lines.push(`в ${rel}`);
    }
    const net = obj(p.networkApprovalContext);
    if (str(net.host)) {
      const proto = str(net.protocol);
      lines.push(`сеть: ${proto ? `${proto} ` : ''}${str(net.host)}`);
    }
    if (p.additionalPermissions) {
      const extra = formatPermissionsSummary(p.additionalPermissions, opts.cwd);
      if (extra.lines.length) lines.push(...extra.lines);
    }
    const detail = lines.length ? clip(lines.join('\n\n')) : undefined;
    return { ask: opts.ask, tool: 'Bash', title, ...(detail ? { detail } : {}), ...baseAgent };
  }

  if (opts.method === 'item/fileChange/requestApproval' || opts.method === 'applyPatchApproval') {
    const files =
      opts.method === 'applyPatchApproval'
        ? extractFileChangesFromLegacy(p.fileChanges)
        : (opts.cachedFiles ?? []);
    const grantRoot = str(p.grantRoot).trim();
    const view = formatFileChangesView(files, opts.cwd, reason, grantRoot);
    return { ask: opts.ask, ...view, ...baseAgent };
  }

  // item/permissions/requestApproval
  const summary = formatPermissionsSummary(p.permissions, opts.cwd);
  const lines: string[] = [];
  if (reason) lines.push(reason);
  lines.push(...summary.lines);
  const reqCwd = str(p.cwd);
  if (reqCwd) {
    const rel = relPath(reqCwd, opts.cwd);
    if (rel && rel !== '.') lines.push(`в ${rel}`);
  }
  const detail = lines.length ? clip(lines.join('\n\n')) : undefined;
  return { ask: opts.ask, tool: 'Permissions', title: summary.title, ...(detail ? { detail } : {}), ...baseAgent };
}

/**
 * Exact wire response for `(method, outcome)`.
 * - Explicit denials (`user_denied`, `policy_denied`) send clean protocol decline/denied/empty-permissions.
 * - Cancellation sends protocol `cancel` / `abort` (or RPC error for permissions).
 * - Timeout and unavailable send distinct JSON-RPC errors (`rpc.fail`) so they are never confused with explicit user denial.
 * - Approval grants single-use `accept` / `approved` (and `turn` scope for permissions outside verified full mode).
 */
export function approvalWireResponse(
  method: CodexApprovalMethod,
  params: unknown,
  outcome: CodexApprovalOutcome,
  sandbox: CodexSandbox = 'workspace-write',
): CodexApprovalWireAction {
  if (outcome === 'failed' || outcome === 'resolved_elsewhere') return { kind: 'none' };

  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    switch (outcome) {
      case 'approved':
        return { kind: 'respond', result: { decision: 'accept' } };
      case 'user_denied':
      case 'policy_denied':
        return { kind: 'respond', result: { decision: 'decline' } };
      case 'cancelled':
        return { kind: 'respond', result: { decision: 'cancel' } };
      case 'timed_out':
        return { kind: 'fail', code: -32000, message: 'QED: approval timed out' };
      case 'unavailable':
        return { kind: 'fail', code: -32000, message: 'QED: approval unavailable in current mode' };
    }
  }

  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    switch (outcome) {
      case 'approved':
        return { kind: 'respond', result: { decision: 'approved' } };
      case 'user_denied':
      case 'policy_denied':
        return { kind: 'respond', result: { decision: 'denied' } };
      case 'cancelled':
        return { kind: 'respond', result: { decision: 'abort' } };
      case 'timed_out':
        return { kind: 'fail', code: -32000, message: 'QED: approval timed out' };
      case 'unavailable':
        return { kind: 'fail', code: -32000, message: 'QED: approval unavailable in current mode' };
    }
  }

  // item/permissions/requestApproval
  switch (outcome) {
    case 'approved': {
      const { granted } = sanitizeGrantedPermissions(obj(params).permissions);
      return { kind: 'respond', result: { permissions: granted, scope: sandbox === 'danger-full-access' ? 'session' : 'turn' } };
    }
    case 'user_denied':
    case 'policy_denied':
      return { kind: 'respond', result: { permissions: {}, scope: 'turn' } };
    case 'cancelled':
      return { kind: 'fail', code: -32000, message: 'QED: permission request cancelled' };
    case 'timed_out':
      return { kind: 'fail', code: -32000, message: 'QED: permission request timed out' };
    case 'unavailable':
      return { kind: 'fail', code: -32000, message: 'QED: permission request unavailable' };
  }
}

/** User-facing Russian HTTP 409 explanation when a board answers an already-settled Codex approval. */
export function approvalClosedMessage(outcome: CodexApprovalOutcome | undefined): string {
  switch (outcome) {
    case 'approved':
      return 'это уже разрешили';
    case 'user_denied':
      return 'это уже запретили';
    case 'policy_denied':
      return 'запрос запрещён политикой сессии';
    case 'cancelled':
      return 'запрос отменён';
    case 'timed_out':
      return 'время ожидания разрешения истекло';
    case 'unavailable':
      return 'разрешение недоступно в этом режиме';
    case 'failed':
      return 'связь с Codex прервалась — дождись повторного запроса';
    case 'resolved_elsewhere':
      return 'на запрос уже ответили в терминале';
    default:
      return 'разрешение уже не нужно: Codex его больше не ждёт';
  }
}

/** Short Russian log label for diagnostics (never conflates policy/cancel/timeout/failure with user denial). */
export function approvalOutcomeLog(outcome: CodexApprovalOutcome): string {
  switch (outcome) {
    case 'approved':
      return 'разрешено';
    case 'user_denied':
      return 'отклонено пользователем';
    case 'policy_denied':
      return 'запрещено политикой';
    case 'cancelled':
      return 'отменено';
    case 'timed_out':
      return 'истекло ожидание';
    case 'unavailable':
      return 'недоступно в этом режиме';
    case 'failed':
      return 'сбой связи';
    case 'resolved_elsewhere':
      return 'решено в другом клиенте';
  }
}
