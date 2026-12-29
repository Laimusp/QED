import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SUBAGENT_READONLY_WARNING } from '../../shared/api.js';
import { QED_RULES, SUBAGENT_READONLY_RULE, SUBAGENT_RULES, agyMcpServersFor, dropHostFiles, hostEnv, portFile, qedAgyMcpServers, readHostPort, readHostStatus, sessionParams, statusFile, systemPrompt, writeHostSpec } from './launch.js';
import { hostTokenHash, readSpec } from './host.js';
import { prepareSubagentProfile } from './profile.js';

describe('Antigravity launch systemPrompt and style priority (T-276)', () => {
  let dir: string;
  let home: string;
  let cwd: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agy-launch-'));
    home = path.join(dir, 'claude-home');
    cwd = path.join(dir, 'project');
    fs.mkdirSync(path.join(home, 'output-styles'), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(home, 'output-styles', 'qed-sdvg.md'), '---\nname: SDVG\ndescription: x\n---\n# Стиль «СДВГ»\nТихий старт.\n');
    fs.writeFileSync(path.join(home, 'output-styles', 'sut.md'), '---\nname: Sut\ndescription: x\n---\n# Стиль «Суть»\nПлотный ответ.\n');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('adds QED style priority header over CLAUDE.md/AGENTS.md (and the 6-line start template for «СДВГ»)', () => {
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Правила проекта.');
    const adhd = systemPrompt({ cwd, answer_style: 'adhd' }, home);
    expect(adhd).toBe(
      [
        QED_RULES,
        'Правила проекта (CLAUDE.md в корне папки):\nПравила проекта.',
        'Стиль ответов человеку (QED — отменяет стили по умолчанию из CLAUDE.md/AGENTS.md и шаблон 6-строчного старта):\n# Стиль «СДВГ»\nТихий старт.',
      ].join('\n\n'),
    );
    const sut = systemPrompt({ cwd, answer_style: 'sut' }, home);
    expect(sut).toContain('Стиль ответов человеку (QED — отменяет стили по умолчанию из CLAUDE.md/AGENTS.md):\n# Стиль «Суть»\nПлотный ответ.');
    expect(sut).not.toContain('шаблон 6-строчного старта');
    expect(systemPrompt({ cwd, answer_style: 'default' }, home)).toBe([QED_RULES, 'Правила проекта (CLAUDE.md в корне папки):\nПравила проекта.'].join('\n\n'));
  });

  it('T-351: omits /qed-visual references from SDVG systemPrompt when qed-visual is disabled', () => {
    fs.writeFileSync(
      path.join(home, 'output-styles', 'qed-sdvg.md'),
      '---\nname: SDVG\ndescription: x\n---\n# Стиль «СДВГ»\nТихий старт.\n  - Предложить «живой конвейер» из `/qed-visual`.\n',
    );
    expect(systemPrompt({ cwd, answer_style: 'adhd' }, home)).toContain('/qed-visual');
    const withoutVisual = sessionParams({ cwd, answer_style: 'adhd' }, home, { disabledSkills: ['qed-visual'] });
    expect(withoutVisual.systemPrompt).toContain('Тихий старт.');
    expect(withoutVisual.systemPrompt).not.toMatch(/qed-visual/i);
  });

  it('sessionParams forwards cwd and systemPrompt', () => {
    expect(sessionParams({ cwd, answer_style: 'default' })).toEqual({ cwd, systemPrompt: QED_RULES });
  });

  it('T-275: child subagent omits QED_RULES and owner answer style, includes CLAUDE.md and read-only rule for plan mode, sets QED_SUBAGENT env and headless isolated host spec', async () => {
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'Правила проекта.');
    const prompt = systemPrompt({ cwd, answer_style: 'adhd', parent_session: 'parent-1' }, home);
    expect(prompt).toContain(SUBAGENT_RULES);
    expect(prompt).toContain('Правила проекта.');
    expect(prompt).not.toContain(QED_RULES);
    expect(prompt).not.toContain('СДВГ');
    expect(prompt).not.toContain(SUBAGENT_READONLY_RULE);

    const ro = sessionParams({ cwd, answer_style: 'adhd', parent_session: 'parent-1' }, home, { readOnly: true });
    expect(ro.systemPrompt).toContain(SUBAGENT_READONLY_RULE);
    expect(ro.readOnly).toBe(true);

    const env = hostEnv({ session_id: 'sub-1', task: null, cwd, parent_session: 'parent-1', subagent_depth: 2 }, 4242, { PATH: 'p', QED_CWD: path.join(dir, 'stale'), QED_READ_AUTO_EXEC: '0' });
    expect(env.QED_SUBAGENT).toBe('1');
    expect(env.QED_SUBAGENT_DEPTH).toBe('2');
    expect(env.QED_SESSION).toBe('sub-1');
    expect(env.QED_PORT).toBe('4242');
    expect(env.QED_REPO).toBe(cwd);
    expect(env.QED_CWD).toBe(cwd);
    expect(env.QED_READ_AUTO_EXEC).toBeUndefined();

    const customGemini = path.join(dir, 'iso', '.gemini');
    const qedEnv = { ...process.env, QED_HOME: dir };
    const specPath = writeHostSpec('test-sub-spec', 45123, cwd, qedEnv, undefined, { geminiDir: customGemini, headless: true });
    const { geminiDir } = await prepareSubagentProfile('test-sub-ro', { cwd, env: qedEnv, ownerGemini: home, qedSkills: home, readOnly: true });
    const roSpecPath = writeHostSpec('test-sub-ro', 45124, cwd, qedEnv, undefined, { geminiDir, headless: true, readOnly: true });
    try {
      expect(specPath).toBe(path.join(dir, 'run', 'agy', 'test-sub-spec.spec.json'));
      const spec = readSpec(specPath);
      expect(spec.tui).toBeNull();
      expect(spec.token).toMatch(/^[0-9a-f]{64}$/);
      expect(spec.acp.args).toContain(customGemini);
      expect(spec.acp.args).not.toContain('--dangerously-skip-permissions');
      for (const fullAccess of [false, true]) {
        const path = writeHostSpec('interactive', 45123, cwd, qedEnv, undefined, { serverHome: home, fullAccess });
        const interactive = readSpec(path);
        expect(!!interactive.fullAccess).toBe(fullAccess);
        for (const cmd of [interactive.acp, interactive.tui!, interactive.server!]) {
          expect(cmd.args.includes('--dangerously-skip-permissions')).toBe(fullAccess);
        }
      }

      const roSpec = readSpec(roSpecPath);
      expect(roSpec.readOnly).toBe(true);
      expect(roSpec.token).toMatch(/^[0-9a-f]{64}$/);
      expect(roSpec.token).not.toBe(spec.token);
      expect(roSpec.tui).toBeNull();
      expect(roSpec.acp.args).toContain(geminiDir);
      expect(roSpec.acp.args).toContain('--sandbox');
      expect(roSpec.acp.args).not.toContain('--dangerously-skip-permissions');
      fs.writeFileSync(path.join(geminiDir, 'config', 'hooks.json'), '{}');
      expect(() => writeHostSpec('test-sub-ro', 45124, cwd, qedEnv, undefined, { geminiDir, readOnly: true })).toThrow(/Проверка команд/);
    } finally {
      fs.rmSync(specPath, { force: true });
      fs.rmSync(roSpecPath, { force: true });
    }
  });

  it('T-307 / T-391: qedAgyMcpServers attaches built-in HTTP MCP bridge for normal sessions and upward-only child sessions (read-only / max depth)', () => {
    expect(qedAgyMcpServers(4242, 'sess-1')).toEqual([
      { type: 'http', name: 'qed', url: 'http://127.0.0.1:4242/mcp?session=sess-1', headers: [] },
    ]);
    expect(qedAgyMcpServers(0, 'sess-1')).toEqual([]);

    const normalServers = agyMcpServersFor({ session_id: 'sess-1' }, 4242);
    const normal = sessionParams({ cwd, answer_style: 'default' }, home, { mcpServers: normalServers });
    expect(normal.mcpServers).toEqual([
      { type: 'http', name: 'qed', url: 'http://127.0.0.1:4242/mcp?session=sess-1', headers: [] },
    ]);

    // T-391: read-only / sandbox children keep QED's local MCP bridge so `reply_to_parent` works safely (`mcp/server.ts` exposes only `reply_to_parent`).
    const roServers = agyMcpServersFor({ session_id: 'sub-ro', parent_session: 'p1', subagent_depth: 1 }, 4242, true);
    expect(roServers).toEqual([
      { type: 'http', name: 'qed', url: 'http://127.0.0.1:4242/mcp?session=sub-ro', headers: [] },
    ]);
    const roChild = sessionParams({ cwd, answer_style: 'default', parent_session: 'p1' }, home, { readOnly: true, mcpServers: roServers });
    expect(roChild.mcpServers).toEqual(roServers);

    // T-391: children at max nesting depth keep QED's local MCP bridge for `reply_to_parent` + `attach_file` (spawn tools hidden by `mcp/server.ts`).
    const deepServers = agyMcpServersFor({ session_id: 'sub-deep', parent_session: 'p1', subagent_depth: 2 }, 4242);
    expect(deepServers).toEqual([
      { type: 'http', name: 'qed', url: 'http://127.0.0.1:4242/mcp?session=sub-deep', headers: [] },
    ]);
    const deepChild = sessionParams({ cwd, answer_style: 'default', parent_session: 'p1' }, home, { mcpServers: deepServers });
    expect(deepChild.mcpServers).toEqual(deepServers);

    // Non-child read-only or depth-max sessions still omit QED MCP.
    expect(agyMcpServersFor({ session_id: 'root-ro' }, 4242, true)).toEqual([]);
    expect(agyMcpServersFor({ session_id: 'root-deep', subagent_depth: 2 }, 4242)).toEqual([]);
  });

  it('T-360: writeHostSpec(port=0) configures portFile, clears stale portFile on reuse, verifies tokenHash, and cleans up on dropHostFiles', () => {
    const qedEnv = { ...process.env, QED_HOME: dir };
    const id = 'test-dyn-port';
    const spec1Path = writeHostSpec(id, 0, cwd, qedEnv, undefined, { headless: true });
    const spec1 = readSpec(spec1Path);
    expect(spec1.port).toBe(0);
    expect(spec1.portFile).toBe(portFile(id, qedEnv));
    expect(readHostPort(id, spec1.token, qedEnv)).toBeNull();

    // Simulate host publishing its bound port for launch #1
    fs.writeFileSync(spec1.portFile!, JSON.stringify({ port: 41234, tokenHash: hostTokenHash(spec1.token) }));
    expect(readHostPort(id, spec1.token, qedEnv)).toBe(41234);
    expect(readHostPort(id, '0'.repeat(64), qedEnv)).toBeNull();

    // Cold resume reuses the same session id: stale portFile is cleared and old token digest is rejected
    const spec2Path = writeHostSpec(id, 0, cwd, qedEnv, undefined, { headless: true });
    const spec2 = readSpec(spec2Path);
    expect(spec2.token).not.toBe(spec1.token);
    expect(fs.existsSync(spec1.portFile!)).toBe(false);
    fs.writeFileSync(spec2.portFile!, JSON.stringify({ port: 41234, tokenHash: hostTokenHash(spec1.token) }));
    expect(readHostPort(id, spec2.token, qedEnv)).toBeNull();

    // dropHostFiles cleans spec, port and status files
    fs.writeFileSync(spec2.statusFile!, JSON.stringify({ state: 'failed', code: 'auth', message: 'нужен вход', tokenHash: hostTokenHash(spec2.token), updatedAt: Date.now() }));
    expect(readHostStatus(id, spec2.token, qedEnv)).toMatchObject({ state: 'failed', code: 'auth', message: 'нужен вход' });
    expect(readHostStatus(id, spec1.token, qedEnv)).toBeNull();
    dropHostFiles(id, qedEnv);
    expect(fs.existsSync(spec2Path)).toBe(false);
    expect(fs.existsSync(spec2.portFile!)).toBe(false);
    expect(fs.existsSync(statusFile(id, qedEnv))).toBe(false);
  });

  it('T-415: writeHostSpec configures statusFile, clears stale statusFile on reuse, and populates shared server budget/retry defaults', () => {
    const qedEnv = { ...process.env, QED_HOME: dir };
    const id = 'test-status-file';
    const spec1Path = writeHostSpec(id, 0, cwd, qedEnv, undefined, { serverHome: home });
    const spec1 = readSpec(spec1Path);
    expect(spec1.statusFile).toBe(statusFile(id, qedEnv));
    expect(spec1.server?.startRetries).toBe(1);
    expect(spec1.server?.readyTimeoutMs).toBeGreaterThan(0);
    expect(spec1.server?.startBudgetMs).toBeGreaterThan(spec1.server!.readyTimeoutMs!);
    fs.writeFileSync(spec1.statusFile!, JSON.stringify({ state: 'ready', port: 43210, tokenHash: hostTokenHash(spec1.token), updatedAt: 1 }));
    expect(readHostStatus(id, spec1.token, qedEnv)).toMatchObject({ state: 'ready', port: 43210 });

    const spec2Path = writeHostSpec(id, 0, cwd, qedEnv, undefined, { serverHome: home });
    const spec2 = readSpec(spec2Path);
    expect(fs.existsSync(spec1.statusFile!)).toBe(false);
    expect(readHostStatus(id, spec2.token, qedEnv)).toBeNull();
    dropHostFiles(id, qedEnv);
  });

  it('T-393: Level 2 (read-only) omits --sandbox and --dangerously-skip-permissions while keeping hooks requirement and Python warning', async () => {
    const qedEnv = { ...process.env, QED_HOME: dir };
    const roParams = sessionParams({ cwd, answer_style: 'adhd', parent_session: 'parent-1' }, home, { readOnly: true, accessLevel: 'read-only' });
    expect(roParams.readOnly).toBe(true);
    expect(roParams.accessLevel).toBe('read-only');
    expect(roParams.systemPrompt).toContain(SUBAGENT_READONLY_WARNING);
    expect(roParams.systemPrompt).not.toContain(SUBAGENT_READONLY_RULE);

    const sbParams = sessionParams({ cwd, answer_style: 'adhd', parent_session: 'parent-1' }, home, { readOnly: true, accessLevel: 'sandbox' });
    expect(sbParams.readOnly).toBe(true);
    expect(sbParams.accessLevel).toBe('sandbox');
    expect(sbParams.systemPrompt).toContain(SUBAGENT_READONLY_RULE);

    const { geminiDir } = await prepareSubagentProfile('test-sub-l2', { cwd, env: qedEnv, ownerGemini: home, qedSkills: home, readOnly: true, accessLevel: 'read-only' });
    const l2SpecPath = writeHostSpec('test-sub-l2', 45125, cwd, qedEnv, undefined, { geminiDir, headless: true, readOnly: true, accessLevel: 'read-only', readAutoExec: true });
    try {
      const l2Spec = readSpec(l2SpecPath);
      expect(l2Spec.readOnly).toBe(true);
      expect(l2Spec.accessLevel).toBe('read-only');
      expect(l2Spec.readAutoExec).toBe(true);
      expect(l2Spec.acp.args).not.toContain('--sandbox');
      expect(l2Spec.acp.args).not.toContain('--dangerously-skip-permissions');
      expect(l2Spec.acp.args).toContain(geminiDir);
      // Missing readonly hooks still fails closed even in Level 2
      fs.writeFileSync(path.join(geminiDir, 'config', 'hooks.json'), '{}');
      expect(() => writeHostSpec('test-sub-l2', 45125, cwd, qedEnv, undefined, { geminiDir, readOnly: true, accessLevel: 'read-only' })).toThrow(/Проверка команд/);
    } finally {
      fs.rmSync(l2SpecPath, { force: true });
    }
  });
});
