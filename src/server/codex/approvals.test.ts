import { describe, expect, it } from 'vitest';
import {
  CODEX_APPROVAL_METHODS,
  approvalClosedMessage,
  approvalDedupeKey,
  approvalOutcomeLog,
  approvalWireResponse,
  buildApprovalView,
  canAutoApproveInReadOnly,
  classifyCodexReadOnlyApproval,
  extractFileChangesFromItem,
  extractFileChangesFromLegacy,
  hasAcceptDecision,
  sanitizeGrantedPermissions,
  type CodexApprovalOutcome,
} from './approvals.js';
import {
  allowedCodexSandbox,
  approvalPolicyOf,
  liveThreadExceedsSandbox,
  narrowSandbox,
  parseSessionFlagsPolicy,
  reconcileAdoptedSandbox,
  reconcileLiveServerSandbox,
  sandboxPolicyOf,
  type CodexSandbox,
} from './policy.js';

describe('codex/policy (T-348)', () => {
  it('narrowSandbox enforces strict monotonic ordering read-only < workspace-write < danger-full-access', () => {
    const modes: CodexSandbox[] = ['read-only', 'workspace-write', 'danger-full-access'];
    for (const a of modes) {
      for (const b of modes) {
        const expected = a === 'read-only' || b === 'read-only' ? 'read-only' : a === 'workspace-write' || b === 'workspace-write' ? 'workspace-write' : 'danger-full-access';
        expect(narrowSandbox(a, b)).toBe(expected);
      }
    }
  });

  it('allowedCodexSandbox respects readOnly override above owner full setting', () => {
    expect(allowedCodexSandbox({ agent_permissions: 'full' }, true)).toBe('read-only');
    expect(allowedCodexSandbox({ agent_permissions: 'safe' }, true)).toBe('read-only');
    expect(allowedCodexSandbox({ agent_permissions: 'full' }, false)).toBe('danger-full-access');
    expect(allowedCodexSandbox({ agent_permissions: 'safe' }, false)).toBe('workspace-write');
  });

  it('approvalPolicyOf and sandboxPolicyOf match all three modes', () => {
    expect(approvalPolicyOf('danger-full-access')).toBe('never');
    expect(approvalPolicyOf('workspace-write')).toBe('on-request');
    expect(approvalPolicyOf('read-only')).toBe('on-request');
    expect(sandboxPolicyOf('danger-full-access')).toEqual({ type: 'dangerFullAccess' });
    expect(sandboxPolicyOf('read-only')).toEqual({ type: 'readOnly', networkAccess: false });
    expect(sandboxPolicyOf('workspace-write')).toMatchObject({
      type: 'workspaceWrite',
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    });
  });

  it('parseSessionFlagsPolicy reads only immutable sessionFlags layer and ignores mutable user/project config.toml', () => {
    expect(parseSessionFlagsPolicy(null)).toEqual({ known: false, hasSessionFlags: false });
    expect(parseSessionFlagsPolicy({})).toEqual({ known: false, hasSessionFlags: false });

    // Mutable user & project layers claim danger-full-access, but no sessionFlags layer exists:
    expect(
      parseSessionFlagsPolicy({
        layers: [
          { name: { type: 'user', file: '/cfg/dev/.codex/config.toml' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
          { name: { type: 'project', dotCodexFolder: '/repo/.codex' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
        ],
      }),
    ).toEqual({ known: true, hasSessionFlags: false });

    // Immutable sessionFlags layer is extracted accurately:
    expect(
      parseSessionFlagsPolicy({
        layers: [
          { name: { type: 'user', file: '/cfg/dev/.codex/config.toml' }, config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } },
          { name: { type: 'sessionFlags' }, config: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' } },
        ],
      }),
    ).toEqual({
      known: true,
      hasSessionFlags: true,
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
    });
  });

  it('reconcileAdoptedSandbox restores full only when trusted + allowed, tightens on owner safe, never escalates or widens on missing metadata', () => {
    expect(reconcileAdoptedSandbox({ trusted: 'danger-full-access', ownerCap: 'danger-full-access' })).toBe('danger-full-access');
    expect(reconcileAdoptedSandbox({ trusted: 'danger-full-access', ownerCap: 'workspace-write' })).toBe('workspace-write');
    expect(reconcileAdoptedSandbox({ trusted: 'danger-full-access', ownerCap: 'danger-full-access', readOnly: true })).toBe('read-only');

    // Limited and read-only never escalate even when owner switched to full:
    expect(reconcileAdoptedSandbox({ trusted: 'workspace-write', ownerCap: 'danger-full-access' })).toBe('workspace-write');
    expect(reconcileAdoptedSandbox({ trusted: 'read-only', ownerCap: 'danger-full-access' })).toBe('read-only');

    // Missing or invalid metadata fails closed:
    expect(reconcileAdoptedSandbox({ trusted: undefined, ownerCap: 'danger-full-access' })).toBe('workspace-write');
    expect(reconcileAdoptedSandbox({ trusted: 'bogus', ownerCap: 'danger-full-access' })).toBe('workspace-write');
    expect(reconcileAdoptedSandbox({ trusted: undefined, ownerCap: 'read-only' })).toBe('read-only');
  });

  it('reconcileLiveServerSandbox verifies full against sessionFlags + thread state and avoids Windows workspace-write -> read-only false downgrade', () => {
    // Confirmed full:
    expect(
      reconcileLiveServerSandbox({
        current: 'danger-full-access',
        ownerCap: 'danger-full-access',
        sessionFlags: { known: true, hasSessionFlags: true, sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
        threadSandbox: { type: 'dangerFullAccess' },
        threadApprovalPolicy: 'never',
      }),
    ).toBe('danger-full-access');

    // Layers known, but sessionFlags absent (only config.toml had full): tighten to workspace-write!
    expect(
      reconcileLiveServerSandbox({
        current: 'danger-full-access',
        ownerCap: 'danger-full-access',
        sessionFlags: { known: true, hasSessionFlags: false },
        threadSandbox: { type: 'dangerFullAccess' },
        threadApprovalPolicy: 'never',
      }),
    ).toBe('workspace-write');

    // sessionFlags has full sandbox but approval_policy is on-request: tighten!
    expect(
      reconcileLiveServerSandbox({
        current: 'danger-full-access',
        ownerCap: 'danger-full-access',
        sessionFlags: { known: true, hasSessionFlags: true, sandboxMode: 'danger-full-access', approvalPolicy: 'on-request' },
      }),
    ).toBe('workspace-write');

    // Live thread sandbox is workspaceWrite or approvalPolicy is on-request: tighten!
    expect(
      reconcileLiveServerSandbox({
        current: 'danger-full-access',
        ownerCap: 'danger-full-access',
        threadSandbox: { type: 'workspaceWrite' },
        threadApprovalPolicy: 'on-request',
      }),
    ).toBe('workspace-write');

    // Windows trap: fresh workspace-write thread reports sandbox.type === 'readOnly' before first turn -> MUST stay workspace-write!
    expect(
      reconcileLiveServerSandbox({
        current: 'workspace-write',
        ownerCap: 'workspace-write',
        sessionFlags: { known: true, hasSessionFlags: true, sandboxMode: 'workspace-write', approvalPolicy: 'on-request' },
        threadSandbox: { type: 'readOnly', networkAccess: false },
        threadApprovalPolicy: 'on-request',
      }),
    ).toBe('workspace-write');

    // Genuine read-only sessionFlags DOES tighten to read-only:
    expect(
      reconcileLiveServerSandbox({
        current: 'workspace-write',
        ownerCap: 'danger-full-access',
        sessionFlags: { known: true, hasSessionFlags: true, sandboxMode: 'read-only', approvalPolicy: 'on-request' },
        threadSandbox: { type: 'readOnly', networkAccess: false },
      }),
    ).toBe('read-only');
  });

  it('liveThreadExceedsSandbox detects when live thread needs thread/settings/update tightening', () => {
    expect(liveThreadExceedsSandbox('workspace-write', { type: 'dangerFullAccess' }, 'never')).toBe(true);
    expect(liveThreadExceedsSandbox('workspace-write', { type: 'workspaceWrite' }, 'never')).toBe(true);
    expect(liveThreadExceedsSandbox('read-only', { type: 'workspaceWrite' }, 'on-request')).toBe(true);
    expect(liveThreadExceedsSandbox('workspace-write', { type: 'workspaceWrite' }, 'on-request')).toBe(false);
    expect(liveThreadExceedsSandbox('workspace-write', { type: 'readOnly' }, 'on-request')).toBe(false);
    expect(liveThreadExceedsSandbox('danger-full-access', { type: 'dangerFullAccess' }, 'never')).toBe(false);
  });
});

describe('codex/approvals (T-348)', () => {
  it('approvalDedupeKey stays stable across req.id changes and disambiguates approvalId & kind', () => {
    const k1 = approvalDedupeKey({
      id: 1,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1', approvalId: 'a1', kind: 'command' },
    });
    const k2 = approvalDedupeKey({
      id: 99,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1', approvalId: 'a1', kind: 'command' },
    });
    const kOtherApproval = approvalDedupeKey({
      id: 100,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1', approvalId: 'a2', kind: 'command' },
    });
    const kStdin = approvalDedupeKey({
      id: 101,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 't1', turnId: 'u1', itemId: 'i1', approvalId: 'a1', kind: 'writeStdin' },
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kOtherApproval);
    expect(k1).not.toBe(kStdin);
    expect(approvalDedupeKey({ id: 7, method: 'execCommandApproval', params: {} })).toBe('req|execCommandApproval|7');
  });

  it('hasAcceptDecision requires explicit single-use accept when availableDecisions is present', () => {
    expect(hasAcceptDecision({})).toBe(true);
    expect(hasAcceptDecision({ availableDecisions: ['accept', 'decline', 'cancel'] })).toBe(true);
    expect(hasAcceptDecision({ availableDecisions: ['acceptForSession', 'decline'] })).toBe(false);
    expect(hasAcceptDecision({ availableDecisions: ['decline', 'cancel'] })).toBe(false);
  });

  it('canAutoApproveInReadOnly allows only clean allowlisted read commands and rejects escalation or mutations', () => {
    expect(
      canAutoApproveInReadOnly('item/commandExecution/requestApproval', {
        kind: 'command',
        command: 'git status -s',
        availableDecisions: ['accept', 'decline', 'cancel'],
      }),
    ).toBe(true);
    expect(
      canAutoApproveInReadOnly('execCommandApproval', {
        command: ['powershell.exe', '-Command', 'Get-Content package.json'],
      }),
    ).toBe(true);
    // writeStdin / humanCommand / network / additionalPermissions / mutations / files MUST be rejected:
    expect(canAutoApproveInReadOnly('item/commandExecution/requestApproval', { kind: 'writeStdin', command: 'git status -s' })).toBe(false);
    expect(canAutoApproveInReadOnly('item/commandExecution/requestApproval', { kind: 'humanCommand', command: 'git status -s' })).toBe(false);
    expect(
      canAutoApproveInReadOnly('item/commandExecution/requestApproval', {
        kind: 'command',
        command: 'git status -s',
        networkApprovalContext: { host: 'example.test', protocol: 'https' },
      }),
    ).toBe(false);
    expect(
      canAutoApproveInReadOnly('item/commandExecution/requestApproval', {
        kind: 'command',
        command: 'git status -s',
        additionalPermissions: { fileSystem: { read: null, write: ['/repo'] } },
      }),
    ).toBe(false);
    expect(canAutoApproveInReadOnly('item/commandExecution/requestApproval', { kind: 'command', command: 'qed device put report.txt --to here' })).toBe(false);
    expect(canAutoApproveInReadOnly('item/commandExecution/requestApproval', { kind: 'command', command: 'git status -s', availableDecisions: ['decline'] })).toBe(false);
    expect(canAutoApproveInReadOnly('item/fileChange/requestApproval', { itemId: 'fc1' })).toBe(false);
    expect(canAutoApproveInReadOnly('applyPatchApproval', { callId: 'p1' })).toBe(false);
    expect(canAutoApproveInReadOnly('item/permissions/requestApproval', { permissions: { network: { enabled: true } } })).toBe(false);
  });

  it('sanitizeGrantedPermissions copies only valid requested network and filesystem permissions', () => {
    expect(sanitizeGrantedPermissions({})).toEqual({ granted: {}, empty: true });
    expect(sanitizeGrantedPermissions({ network: { enabled: false }, fileSystem: { read: [], write: [] } })).toEqual({ granted: {}, empty: true });
    expect(sanitizeGrantedPermissions({ network: true })).toEqual({ granted: { network: { enabled: true } }, empty: false });
    expect(
      sanitizeGrantedPermissions({
        network: { enabled: true },
        fileSystem: {
          read: ['/repo/docs', 123],
          write: ['/repo/out'],
          entries: [
            { path: { type: 'path', path: '/repo/src' }, access: 'write' },
            { path: { type: 'path', path: '/bad' }, access: 'invalid' },
          ],
          globScanMaxDepth: 3,
        },
        injected: 'ignored',
      }),
    ).toEqual({
      granted: {
        network: { enabled: true },
        fileSystem: {
          read: ['/repo/docs'],
          write: ['/repo/out'],
          entries: [{ path: { type: 'path', path: '/repo/src' }, access: 'write' }],
          globScanMaxDepth: 3,
        },
      },
      empty: false,
    });
  });

  it('buildApprovalView formats commands, v2 file changes, legacy patches, and extra permissions clearly', () => {
    const cmdView = buildApprovalView({
      ask: 'ask-1',
      method: 'item/commandExecution/requestApproval',
      params: {
        kind: 'command',
        command: '"powershell.exe" -Command "qed device put notes.txt --to here"',
        cwd: '/repo/sub',
        reason: 'Нужно отправить файл на устройство',
        networkApprovalContext: { host: 'example.test', protocol: 'https' },
      },
      cwd: '/repo',
    });
    expect(cmdView.tool).toBe('Bash');
    expect(cmdView.title).toContain('qed device put');
    expect(cmdView.detail).toContain('Нужно отправить файл на устройство');
    expect(cmdView.detail).toContain('в sub');
    expect(cmdView.detail).toContain('сеть: https example.test');

    const cached = extractFileChangesFromItem([
      { path: '/repo/hello.txt', kind: { type: 'add' }, diff: '+hello\n' },
    ]);
    const addView = buildApprovalView({
      ask: 'ask-2',
      method: 'item/fileChange/requestApproval',
      params: { itemId: 'fc-1', reason: 'Создание файла' },
      cwd: '/repo',
      cachedFiles: cached,
    });
    expect(addView.tool).toBe('Write');
    expect(addView.title).toBe('hello.txt');
    expect(addView.detail).toContain('новый файл: hello.txt');
    expect(addView.detail).toContain('+hello');

    const legacyPatch = extractFileChangesFromLegacy({
      '/repo/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new', move_path: '/repo/b.ts' },
    });
    expect(legacyPatch).toEqual([{ path: '/repo/a.ts', kind: 'update', movePath: '/repo/b.ts', diff: '@@ -1 +1 @@\n-old\n+new' }]);
    const patchView = buildApprovalView({
      ask: 'ask-3',
      method: 'applyPatchApproval',
      params: {
        fileChanges: {
          '/repo/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new', move_path: '/repo/b.ts' },
        },
      },
      cwd: '/repo',
      agent: 'Проверить патч',
    });
    expect(patchView.tool).toBe('Edit');
    expect(patchView.title).toBe('a.ts → b.ts');
    expect(patchView.agent).toBe('Проверить патч');

    const permView = buildApprovalView({
      ask: 'ask-4',
      method: 'item/permissions/requestApproval',
      params: {
        reason: 'Доступ к папке сборки',
        permissions: { network: { enabled: true }, fileSystem: { read: null, write: ['/repo/dist'] } },
      },
      cwd: '/repo',
    });
    expect(permView.tool).toBe('Permissions');
    expect(permView.title).toContain('доступ в сеть');
    expect(permView.detail).toContain('сеть: разрешить');
    expect(permView.detail).toContain('dist');
  });

  it('approvalWireResponse distinguishes approve, user_denied/policy_denied, cancelled, timed_out, unavailable, and failed across all 5 methods', () => {
    const permParams = { permissions: { network: { enabled: true } } };

    for (const m of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'] as const) {
      expect(approvalWireResponse(m, {}, 'approved', 'workspace-write')).toEqual({ kind: 'respond', result: { decision: 'accept' } });
      expect(approvalWireResponse(m, {}, 'user_denied')).toEqual({ kind: 'respond', result: { decision: 'decline' } });
      expect(approvalWireResponse(m, {}, 'policy_denied')).toEqual({ kind: 'respond', result: { decision: 'decline' } });
      expect(approvalWireResponse(m, {}, 'cancelled')).toEqual({ kind: 'respond', result: { decision: 'cancel' } });
      expect(approvalWireResponse(m, {}, 'timed_out')).toMatchObject({ kind: 'fail', message: expect.stringContaining('timed out') });
      expect(approvalWireResponse(m, {}, 'unavailable')).toMatchObject({ kind: 'fail', message: expect.stringContaining('unavailable') });
      expect(approvalWireResponse(m, {}, 'failed')).toEqual({ kind: 'none' });
      expect(approvalWireResponse(m, {}, 'resolved_elsewhere')).toEqual({ kind: 'none' });
    }

    for (const m of ['execCommandApproval', 'applyPatchApproval'] as const) {
      expect(approvalWireResponse(m, {}, 'approved')).toEqual({ kind: 'respond', result: { decision: 'approved' } });
      expect(approvalWireResponse(m, {}, 'user_denied')).toEqual({ kind: 'respond', result: { decision: 'denied' } });
      expect(approvalWireResponse(m, {}, 'policy_denied')).toEqual({ kind: 'respond', result: { decision: 'denied' } });
      expect(approvalWireResponse(m, {}, 'cancelled')).toEqual({ kind: 'respond', result: { decision: 'abort' } });
      expect(approvalWireResponse(m, {}, 'timed_out')).toMatchObject({ kind: 'fail', message: expect.stringContaining('timed out') });
      expect(approvalWireResponse(m, {}, 'unavailable')).toMatchObject({ kind: 'fail', message: expect.stringContaining('unavailable') });
    }

    // item/permissions/requestApproval grants turn scope in workspace-write and session scope only in verified full mode:
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'approved', 'workspace-write')).toEqual({
      kind: 'respond',
      result: { permissions: { network: { enabled: true } }, scope: 'turn' },
    });
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'approved', 'danger-full-access')).toEqual({
      kind: 'respond',
      result: { permissions: { network: { enabled: true } }, scope: 'session' },
    });
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'user_denied')).toEqual({
      kind: 'respond',
      result: { permissions: {}, scope: 'turn' },
    });
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'cancelled')).toMatchObject({ kind: 'fail', message: expect.stringContaining('cancelled') });
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'timed_out')).toMatchObject({ kind: 'fail', message: expect.stringContaining('timed out') });
    expect(approvalWireResponse('item/permissions/requestApproval', permParams, 'unavailable')).toMatchObject({ kind: 'fail', message: expect.stringContaining('unavailable') });

    expect(CODEX_APPROVAL_METHODS).toHaveLength(5);
  });

  it('approvalClosedMessage and approvalOutcomeLog produce distinct non-empty Russian labels without anglicisms', () => {
    const outcomes: CodexApprovalOutcome[] = [
      'approved',
      'user_denied',
      'policy_denied',
      'cancelled',
      'timed_out',
      'unavailable',
      'failed',
      'resolved_elsewhere',
    ];
    const msgs = new Set(outcomes.map((o) => approvalClosedMessage(o)));
    const logs = new Set(outcomes.map((o) => approvalOutcomeLog(o)));
    expect(msgs.size).toBe(outcomes.length);
    expect(logs.size).toBe(outcomes.length);
    for (const s of [...msgs, ...logs, approvalClosedMessage(undefined)]) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toMatch(/таймаут|мерж|хук|деплой/i);
    }
  });

  it('T-393: classifyCodexReadOnlyApproval separates Level 2 (read-only) from Level 3 (sandbox) and respects full vs safe', () => {
    const pyReq = {
      kind: 'command',
      command: 'python -c "print(42)"',
      availableDecisions: ['accept', 'decline', 'cancel'],
    };
    const secretReq = {
      kind: 'command',
      command: 'python -c "print(open(\'.env\').read())"',
      availableDecisions: ['accept', 'decline', 'cancel'],
    };
    const gitStatusReq = {
      kind: 'command',
      command: 'git status -s',
      availableDecisions: ['accept', 'decline', 'cancel'],
    };
    const extReadPerm = { permissions: { fileSystem: { read: ['C:/Users/dev/Desktop/notes.txt'], write: null } } };
    const writePerm = { permissions: { fileSystem: { read: null, write: ['/repo/out'] } } };
    const secretReadPerm = { permissions: { fileSystem: { read: ['/repo/.env'], write: null } } };
    const netPerm = { permissions: { network: { enabled: true } } };

    // Level 2 (read-only): always denies file edits, apply_patch, writes, network, and secrets
    expect(classifyCodexReadOnlyApproval('item/fileChange/requestApproval', { itemId: 'fc1' }, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('applyPatchApproval', { callId: 'p1' }, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', secretReq, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', { ...pyReq, kind: 'writeStdin' }, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', writePerm, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', secretReadPerm, { level: 'read-only', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', netPerm, { level: 'read-only', allowFull: true })).toBe('deny');

    // Level 2 (read-only): auto-approves Python & external read permissions when allowFull=true, asks in safe mode (allowFull=false)
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', pyReq, { level: 'read-only', allowFull: true })).toBe('approve');
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', pyReq, { level: 'read-only', allowFull: false })).toBe('ask');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', extReadPerm, { level: 'read-only', allowFull: true })).toBe('approve');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', extReadPerm, { level: 'read-only', allowFull: false })).toBe('ask');

    // Level 3 (sandbox): denies Python and external read permissions, approves only allowlisted in-scope reads
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', pyReq, { level: 'sandbox', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/permissions/requestApproval', extReadPerm, { level: 'sandbox', allowFull: true })).toBe('deny');
    expect(classifyCodexReadOnlyApproval('item/commandExecution/requestApproval', gitStatusReq, { level: 'sandbox', allowFull: true })).toBe('approve');
  });
});
