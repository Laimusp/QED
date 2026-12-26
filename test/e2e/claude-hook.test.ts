/**
 * e2e: the SessionStart hook written by `qed install` feeds task context to a REAL Claude Code session.
 * Run:  QED_E2E_CLAUDE=1 npx vitest run test/e2e/claude-hook.test.ts
 * Needs: `claude` on PATH (2.1.306+, flag `--settings <file-or-json>` — https://code.claude.com/docs/en/headless "Settings"),
 * the context module merged (`qed hook session-start`), network + auth for Claude Code. Costs one short model call.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commit } from '../../src/shared/git.js';
import { initCachedTestRepo } from '../helpers/repo.js';
import { claudeCommand } from '../../src/shared/self.js';
import { ensureLayout, newTask, setTaskStatus } from '../../src/shared/store.js';
import { runInstall } from '../../src/skills/install.js';

const WANT = !!process.env.QED_E2E_CLAUDE;

/** Real `claude` only: a fake via QED_CLAUDE_BIN=*.mjs is useless here. */
function probeClaude(): { ok: boolean; why: string; cmd: string } {
  const { cmd, pre } = claudeCommand();
  if (pre.length) return { ok: false, why: `QED_CLAUDE_BIN указывает на фейк (${pre[0]}) — нужен настоящий claude`, cmd };
  const r = spawnSync(cmd, ['--version'], { shell: true, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (r.status !== 0 || !/\d+\.\d+\.\d+/.test(String(r.stdout))) return { ok: false, why: `claude не найден на PATH или не отвечает на --version: ${(r.stderr || r.error?.message || '').trim()}`, cmd };
  return { ok: true, why: String(r.stdout).trim(), cmd };
}

const probe = WANT ? probeClaude() : { ok: false, why: 'QED_E2E_CLAUDE не задан', cmd: 'claude' };
if (WANT && !probe.ok) console.warn(`[e2e claude-hook] пропуск: ${probe.why}`);

const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

describe.skipIf(!WANT || !probe.ok)('e2e: real Claude Code picks up QED context from the SessionStart hook', () => {
  let root = '';
  let claudeHome = '';

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-e2e-claude-repo-'));
    claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-e2e-claude-home-'));
    initCachedTestRepo(root);
    fs.writeFileSync(path.join(root, 'README.md'), '# e2e claude\n');
    commit(root, 'init');
    ensureLayout(root);
    const t = newTask(root, { title: 'Кэш ответов API', text: 'Ответы внешнего API кэшировать на 60 секунд.', tags: ['cache'] });
    setTaskStatus(root, t.id, 'doing');
  });

  afterAll(() => {
    for (const d of [root, claudeHome]) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* locks */
      }
    }
  });

  it(
    'claude -p --settings <our settings.json> answers with the task id from the hook context',
    () => {
      // only the hooks: no QED.exe built into the package, no shortcut on the real desktop
      const inst = runInstall({ claudeHome, platform: 'linux' });
      expect(inst.hooks.find((h) => h.event === 'SessionStart')?.action).toBe('added');
      const settings = JSON.parse(fs.readFileSync(inst.settingsPath, 'utf8'));
      expect(settings.hooks.SessionStart[0].hooks[0].command).toMatch(/hook session-start$/);

      const prompt = 'Your context contains a QED task card. Reply with only that task id in the form T-NNN, nothing else.';
      const args = ['-p', q(prompt), '--output-format', 'json', '--settings', q(inst.settingsPath), '--max-turns', '2'];
      const env: NodeJS.ProcessEnv = { ...process.env, QED_TASK: 'T-001', QED_REPO: root };
      delete env.QED_PORT;
      delete env.QED_SESSION;
      delete env.QED_CLAUDE_HOME;
      const r = spawnSync(probe.cmd, args, { cwd: root, env, shell: true, encoding: 'utf8', windowsHide: true, timeout: 115_000, maxBuffer: 16 * 1024 * 1024 });
      const stdout = String(r.stdout ?? '');
      expect(r.status, `claude exit ${r.status}\nstdout: ${stdout.slice(0, 2000)}\nstderr: ${String(r.stderr ?? '').slice(0, 2000)}`).toBe(0);
      let result: { result?: string; is_error?: boolean; session_id?: string };
      try {
        result = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)!);
      } catch (e) {
        throw new Error(`ответ claude не JSON: ${(e as Error).message}\n${stdout.slice(0, 2000)}`);
      }
      expect(result.is_error, JSON.stringify(result).slice(0, 2000)).not.toBe(true);
      expect(String(result.result)).toMatch(/T-001/);

      // the hook also recorded the session file for this session id (SPEC §«Сессии, обработчики, живое состояние»)
      const sessions = path.join(root, '.qed', 'sessions');
      const files = fs.existsSync(sessions) ? fs.readdirSync(sessions) : [];
      expect(files.length, 'session file written by qed hook').toBeGreaterThan(0);
      if (result.session_id) expect(files).toContain(`${result.session_id}.json`);
    },
    120_000,
  );
});
