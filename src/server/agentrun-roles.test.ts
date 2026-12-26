/**
 * `qed agent --role` (T-293): off the board — a role of Claude Code on its model, level and rights over a fake Claude
 * Code, a line in the journal of the roles; refusals in words; from a board's session — the role goes to the server.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValidationFailure } from '../cli.js';
import { readRoleCalls, roleLogNextTo } from '../shared/rolelog.js';
import { presetRole, roleEntry } from '../shared/roles.js';
import { agentCommand } from './agentrun.js';

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'fake-claude.mjs');

let dir: string;
let settings: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agent-roles-'));
  settings = path.join(dir, 'settings.json');
  const roles = [
    roleEntry({ ...presetRole('designer'), enabled: true, model: 'haiku', effort: 'high' }),
    roleEntry({ ...presetRole('oracle'), enabled: true, model: 'haiku', effort: 'max' }),
    roleEntry({ ...presetRole('researcher'), enabled: true, agent: 'antigravity', model: 'gemini-4-neon', effort: null }),
    roleEntry({ ...presetRole('tester'), enabled: false, model: 'haiku' }),
    roleEntry({ ...presetRole('architect'), enabled: true }),
  ];
  fs.writeFileSync(settings, JSON.stringify({ roles }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function run(o: Parameters<typeof agentCommand>[0], extraEnv: Record<string, string> = {}) {
  const log = path.join(dir, 'fake.log');
  vi.stubEnv('QED_CLAUDE_BIN', FAKE);
  let out = '';
  let err = '';
  const env: NodeJS.ProcessEnv = { ...process.env, QED_FAKE_LOG: log, ...extraEnv };
  for (const k of ['QED_PORT', 'QED_SESSION', 'QED_TASK']) if (!(k in extraEnv)) delete env[k];
  await agentCommand({ settingsFile: settings, cwd: dir, env, out: (s) => (out += s), err: (s) => (err += s), ...o });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; env: Record<string, string> }) : [];
  return { out, err, calls };
}

describe('qed agent --role (T-293)', () => {
  it('off the board: the role’s model and level, plan mode for advice, a line in the journal', async () => {
    const edit = await run({ role: 'дизайнер', text: 'Сверстай экран', desc: 'Экран' }, { QED_TASK: 'T-007' });
    const call = edit.calls.at(-1)!;
    expect(call.argv).toEqual(expect.arrayContaining(['-p', '--model', 'haiku', '--permission-mode', 'default']));
    const editSettings = JSON.parse(call.argv[call.argv.indexOf('--settings') + 1]) as { permissions?: { deny?: string[] } };
    expect(editSettings.permissions?.deny).toEqual(['EnterPlanMode', 'ExitPlanMode']);
    expect(call.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    expect(edit.out).toBe('fake claude: done\n');

    const advice = await run({ role: 'oracle', text: 'Копай: проверены A и B' });
    const adviceArgv = advice.calls.at(-1)!.argv;
    expect(adviceArgv).toEqual(expect.arrayContaining(['--permission-mode', 'default', '--strict-mcp-config']));
    expect(adviceArgv).not.toContain('plan');
    const adviceSettings = JSON.parse(adviceArgv[adviceArgv.indexOf('--settings') + 1]) as { permissions?: { deny?: string[] } };
    expect(adviceSettings.permissions?.deny).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode', 'Write', 'Edit']));
    expect(adviceSettings.permissions?.deny).not.toContain('Bash');
    expect(adviceArgv[adviceArgv.indexOf('--append-system-prompt') + 1]).toContain('не создавай, не изменяй и не удаляй никаких файлов');
    expect(advice.calls.at(-1)!.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');

    // Advice role refuses writable modes off the board too
    await expect(run({ role: 'oracle', mode: 'full', text: 'x' })).rejects.toThrow(/только советует/);
    await expect(run({ role: 'oracle', mode: 'bypassPermissions', text: 'x' })).rejects.toThrow(/только советует/);

    // Explicit tightening to sandbox / plan on an advice role denies shell too
    const adviceSandbox = await run({ role: 'oracle', mode: 'sandbox', text: 'Только своя папка' });
    const sbArgv = adviceSandbox.calls.at(-1)!.argv;
    const sbSettings = JSON.parse(sbArgv[sbArgv.indexOf('--settings') + 1]) as { permissions?: { deny?: string[] } };
    expect(sbSettings.permissions?.deny).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode', 'Write', 'Edit', 'Bash', 'PowerShell']));

    const lines = readRoleCalls(roleLogNextTo(settings));
    expect(lines.map((l) => [l.role, l.mode, l.status])).toEqual([
      ['oracle', 'plan', 'done'],
      ['oracle', 'plan', 'done'],
      ['designer', 'edit', 'done'],
    ]);
    expect(lines[2]).toMatchObject({ task: 'T-007', reason: 'Экран', agent: 'claude', result: 'fake claude: done' });
    expect(lines[1].reason).toBe('Копай: проверены A и B');
  });

  it('refuses in words: an off role, a role of another agent off the board, one without a model, an unknown one, --role with --model', async () => {
    await expect(run({ role: 'tester', text: 'x' })).rejects.toThrow('роль «Тестировщик» выключена в настройках → сделай работу сам');
    await expect(run({ role: 'researcher', text: 'x' })).rejects.toThrow(/роль «Исследователь» работает в Antigravity — живые субагенты Antigravity работают только из сессии доски/);
    await expect(run({ role: 'architect', text: 'x' })).rejects.toThrow(/у роли «Архитектор» не выбрана модель/);
    await expect(run({ role: 'никто', text: 'x' })).rejects.toThrow(/роли «никто» нет в настройках доски/);
    const both = run({ role: 'designer', model: 'haiku', text: 'x' });
    await expect(both).rejects.toBeInstanceOf(ValidationFailure);
    await expect(both).rejects.toThrow(/укажи одно: --role или --agent\/--model/);
  });

  it('--list names the enabled roles first', async () => {
    const r = await run({ list: true, agent: 'claude' });
    expect(r.out).toMatch(/^Роли из настроек доски \(--role\):\n {2}«Дизайнер \(UI\/UX\)» — по теме · по согласию · правит файлы · Claude Code · haiku · высокая\n/);
    expect(r.out).not.toContain('«Тестировщик»');
    const j = await run({ list: true, agent: 'claude', json: true });
    const roles = (JSON.parse(j.out) as { roles: Array<{ id: string; enabled: boolean }> }).roles;
    expect(roles.find((x) => x.id === 'tester')).toMatchObject({ enabled: false });
  });

  it('from a board’s session the role goes to the server, the answer comes back with the role’s name', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.method === 'POST') {
          bodies.push(JSON.parse(body) as Record<string, unknown>);
          res.statusCode = 201;
          res.end(JSON.stringify({ session: {}, session_id: '11111111-2222-4333-8444-555555555555', agent: 'claude', model: 'Haiku', role: 'Дизайнер (UI/UX)' }));
          return;
        }
        res.end(JSON.stringify({ session_id: '11111111-2222-4333-8444-555555555555', agent: 'claude', status: 'done', result: 'Свёрстано', duration_ms: 1200 }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as { port: number }).port;
      const r = await run({ role: 'designer', text: 'Сверстай', desc: 'Экран' }, { QED_PORT: String(port), QED_SESSION: 'parent-1' });
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({ parent_session: 'parent-1', role: 'designer', prompt: 'Сверстай', desc: 'Экран' });
      expect(bodies[0].agent).toBeUndefined();
      expect(bodies[0].model).toBeUndefined();
      expect(r.out).toBe('Свёрстано\n');
      expect(r.err).toMatch(/^роль «Дизайнер \(UI\/UX\)»: субагент «Haiku» \(Claude Code\): разговор 11111111-2222-4333-8444-555555555555\n/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
