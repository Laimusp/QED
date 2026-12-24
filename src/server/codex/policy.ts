/**
 * Trusted permission policy helpers for Codex sessions (T-348).
 *
 * Security invariants:
 * - Privilege order is strictly monotonic: `read-only` < `workspace-write` < `danger-full-access`.
 * - Restoration may only keep a policy confirmed by a trusted source (ptyhost memory metadata + owner settings +
 *   live app-server `sessionFlags` / thread state) and may only tighten, never widen.
 * - Missing or unrecognized metadata fails closed to `workspace-write` (or `read-only` for read-only subagents).
 * - On Windows, a fresh `workspace-write` thread reports `sandbox.type === 'readOnly'` before its first turn,
 *   so live thread `readOnly` alone must never downgrade `workspace-write` to `read-only` unless `sessionFlags`
 *   or QED policy itself specifies `read-only`.
 */
import type { BoardSettings } from '../../shared/api.js';

export type CodexSandbox = 'read-only' | 'workspace-write' | 'danger-full-access';

const SANDBOX_RANK: Record<CodexSandbox, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
};

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function isCodexSandbox(v: unknown): v is CodexSandbox {
  return v === 'read-only' || v === 'workspace-write' || v === 'danger-full-access';
}

/** Returns the stricter (lower-privilege) of two sandbox modes. */
export function narrowSandbox(a: CodexSandbox, b: CodexSandbox): CodexSandbox {
  return SANDBOX_RANK[a] <= SANDBOX_RANK[b] ? a : b;
}

/** Maximum sandbox mode currently permitted by owner settings and read-only subagent status. */
export function allowedCodexSandbox(settings: Pick<BoardSettings, 'agent_permissions'>, readOnly: boolean): CodexSandbox {
  if (readOnly) return 'read-only';
  return settings.agent_permissions === 'full' ? 'danger-full-access' : 'workspace-write';
}

/** Approval policy sent to Codex for a given sandbox mode. */
export function approvalPolicyOf(sandbox: CodexSandbox): 'never' | 'on-request' {
  return sandbox === 'danger-full-access' ? 'never' : 'on-request';
}

/** Turn/thread `sandboxPolicy` payload sent to Codex for a given sandbox mode (T-348, T-376: adds `writableRoots` such as `artifactsDir` in `workspace-write`). */
export function sandboxPolicyOf(sandbox: CodexSandbox, writableRoots: readonly string[] = []): Record<string, unknown> {
  if (sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (sandbox === 'read-only') return { type: 'readOnly', networkAccess: false };
  const roots = [...new Set(writableRoots.map((r) => r.trim()).filter(Boolean))];
  return {
    type: 'workspaceWrite',
    writableRoots: roots,
    networkAccess: false,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  };
}

/** Parsed `-c` CLI `sessionFlags` layer from `config/read { includeLayers: true }`. */
export interface SessionFlagsPolicy {
  /** True when the server returned a `layers` array (ignores mutable user/project config layers). */
  known: boolean;
  /** True when an explicit `sessionFlags` layer was found among returned layers. */
  hasSessionFlags: boolean;
  sandboxMode?: CodexSandbox;
  approvalPolicy?: unknown;
}

/**
 * Reads ONLY the immutable `sessionFlags` CLI-override layer from `config/read { includeLayers: true }`.
 * User and project `config.toml` layers are deliberately ignored so mutable files cannot widen rights.
 */
export function parseSessionFlagsPolicy(raw: unknown): SessionFlagsPolicy {
  const root = asObj(raw);
  if (!Array.isArray(root.layers)) return { known: false, hasSessionFlags: false };
  for (const entry of root.layers) {
    const layer = asObj(entry);
    const name = asObj(layer.name);
    if (name.type !== 'sessionFlags') continue;
    const cfg = asObj(layer.config);
    const sandboxMode = isCodexSandbox(cfg.sandbox_mode) ? cfg.sandbox_mode : undefined;
    return {
      known: true,
      hasSessionFlags: true,
      ...(sandboxMode ? { sandboxMode } : {}),
      ...(cfg.approval_policy !== undefined ? { approvalPolicy: cfg.approval_policy } : {}),
    };
  }
  return { known: true, hasSessionFlags: false };
}

/**
 * Reconciles a session's sandbox mode when adopting a live PTY after a QED server restart.
 * - Read-only sessions stay `read-only`.
 * - Missing/invalid trusted metadata fails closed to `workspace-write` (capped by `ownerCap`).
 * - Trusted metadata is intersected with `ownerCap` so owner tightening applies immediately and limited sessions never escalate.
 */
export function reconcileAdoptedSandbox(input: {
  trusted: unknown;
  ownerCap: CodexSandbox;
  readOnly?: boolean;
}): CodexSandbox {
  if (input.readOnly) return 'read-only';
  if (!isCodexSandbox(input.trusted)) return narrowSandbox('workspace-write', input.ownerCap);
  return narrowSandbox(input.trusted, input.ownerCap);
}

/**
 * Reconciles `current` sandbox against owner ceiling and live app-server state (`sessionFlags` + thread resume/settings).
 * Strictly monotonic: can only tighten `current`, never widen it.
 */
export function reconcileLiveServerSandbox(input: {
  current: CodexSandbox;
  ownerCap: CodexSandbox;
  sessionFlags?: SessionFlagsPolicy;
  threadSandbox?: unknown;
  threadApprovalPolicy?: unknown;
}): CodexSandbox {
  let next = narrowSandbox(input.current, input.ownerCap);

  const flags = input.sessionFlags;
  if (flags?.known) {
    if (flags.sandboxMode) {
      next = narrowSandbox(next, flags.sandboxMode);
    } else if (next === 'danger-full-access') {
      // Server exposed config layers, yet had no sessionFlags sandbox_mode confirming full access.
      next = 'workspace-write';
    }
    if (next === 'danger-full-access' && flags.approvalPolicy !== 'never') {
      next = 'workspace-write';
    }
  }

  const ts = asObj(input.threadSandbox);
  const tsType = typeof ts.type === 'string' ? ts.type : '';
  if (tsType && next === 'danger-full-access' && tsType !== 'dangerFullAccess') {
    next = tsType === 'readOnly' && flags?.sandboxMode === 'read-only' ? 'read-only' : 'workspace-write';
  }

  if (input.threadApprovalPolicy !== undefined && input.threadApprovalPolicy !== 'never' && next === 'danger-full-access') {
    next = 'workspace-write';
  }

  return next;
}

function liveSandboxRank(threadSandbox: unknown): number | null {
  const type = typeof asObj(threadSandbox).type === 'string' ? (asObj(threadSandbox).type as string) : '';
  if (type === 'dangerFullAccess') return SANDBOX_RANK['danger-full-access'];
  if (type === 'workspaceWrite' || type === 'externalSandbox') return SANDBOX_RANK['workspace-write'];
  if (type === 'readOnly') return SANDBOX_RANK['read-only'];
  return null;
}

/**
 * True when an already-loaded live thread on `codex app-server` currently holds broader sandbox or approval
 * settings than `target` (e.g. owner tightened full -> safe before restart), so QED should push `thread/settings/update`.
 */
export function liveThreadExceedsSandbox(target: CodexSandbox, threadSandbox: unknown, threadApprovalPolicy: unknown): boolean {
  const rank = liveSandboxRank(threadSandbox);
  if (rank !== null && rank > SANDBOX_RANK[target]) return true;
  if (target !== 'danger-full-access' && threadApprovalPolicy === 'never') return true;
  return false;
}
