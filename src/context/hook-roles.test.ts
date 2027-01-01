/**
 * The agent roles in a session's start context (T-293): a board's Claude Code session gets the enabled roles of the
 * settings on every SessionStart (start, resume, /clear, compaction); Codex and Antigravity have them in their thread's
 * instructions, a live child subagent and a terminal outside the board none.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIMITS, START_NOW_NOTE, START_TIMER_NOTE, appendNote } from '../shared/schema.js';
import { readTask, writeTask } from '../shared/store.js';
import { ROLES_HEADER, presetRole, roleEntry } from '../shared/roles.js';
import { SID, fixtureRepo, hookPayload, tmpDir } from './helpers-testkit.js';
import { rolesBlock, runHook, startNowRule } from './hook.js';

function homeWithRoles(): string {
  const home = tmpDir('qed-roles-hook-');
  const designer = { ...presetRole('designer'), enabled: true, model: 'opus' };
  const tester = { ...presetRole('tester'), enabled: true };
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ roles: [roleEntry(designer), roleEntry(tester)] }));
  return home;
}

const ctxOf = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.additionalContext as string;

describe('the agent roles in the start context (T-293)', () => {
  it('a board session on Claude Code gets the enabled roles after the card, within the limit; one on its own model is left out', async () => {
    const root = fixtureRepo();
    const home = homeWithRoles();
    for (const source of ['startup', 'compact', 'clear']) {
      const r = await runHook('session-start', hookPayload('session-start', { cwd: root, source }), { QED_HOME: home, QED_SESSION: SID, QED_TASK: 'T-002', QED_SESSION_AGENT: 'claude' });
      const ctx = ctxOf(r.stdout);
      expect(ctx.length).toBeLessThanOrEqual(LIMITS.additionalContextChars);
      expect(ctx).toContain('# Карточка T-002');
      expect(ctx.indexOf(ROLES_HEADER)).toBeGreaterThan(ctx.indexOf('# Карточка T-002'));
      expect(ctx).toContain('- «Дизайнер (UI/UX)» — по теме · по согласию · правит файлы · Claude Code · opus · высокая');
      // the tester runs on Claude Code's default model, as this session
      expect(ctx).toContain('Пропущены: «Тестировщик» — сессия уже на её модели.');
    }
    // a session on Opus: the designer on Opus is left out, the tester on the default model (not known to be Opus) is shown
    const opus = rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_SESSION_AGENT: 'claude', QED_SESSION_MODEL: 'claude-opus-5-5' }, { stdout: '', stderr: '' });
    expect(opus).toContain('- «Тестировщик» — по теме');
    expect(opus).toContain('Пропущены: «Дизайнер (UI/UX)» — сессия уже на её модели.');
  });

  it('a chat without a card gets them too; Codex, Antigravity, a child subagent and a terminal outside the board do not', async () => {
    const root = fixtureRepo();
    const home = homeWithRoles();
    const chat = await runHook('session-start', hookPayload('session-start', { cwd: root }), { QED_HOME: home, QED_SESSION: SID, QED_SESSION_AGENT: 'antigravity' });
    expect(ctxOf(chat.stdout)).toContain(ROLES_HEADER);
    const out = { stdout: '', stderr: '' };
    expect(rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_MODEL: 'codex' }, out)).toBe('');
    expect(rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_MODEL: 'antigravity' }, out)).toBe('');
    expect(rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_SUBAGENT: '1' }, out)).toBe('');
    expect(rolesBlock({ QED_HOME: home }, out)).toBe('');
    expect(out.stderr).toBe('');
    const outside = await runHook('session-start', hookPayload('session-start', { cwd: root }), { QED_HOME: home });
    expect(ctxOf(outside.stdout)).not.toContain(ROLES_HEADER);
  });

  it('T-302: Claude session on Opus 5.5 chat_profile skips default Designer; DeepSeek session receives it; --now allows active roles', () => {
    const home = tmpDir('qed-roles-opus-');
    const designer = { ...presetRole('designer'), enabled: true };
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({
        chat_profile: '00000001',
        profiles: [
          { id: '00000001', name: 'Основной', model: 'opus', level: 'max' },
          { id: '00000002', name: 'DeepSeek', model: 'deepseek/v4', provider: 'openrouter' },
        ],
        roles: [roleEntry(designer)],
      }),
    );
    const out = { stdout: '', stderr: '' };
    // Opus 5.5 profile session: Designer (default = Opus 5.5) is skipped → empty block
    expect(
      rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_SESSION_AGENT: 'claude', QED_SESSION_PROFILE: '00000001', QED_SESSION_MODEL: 'opus' }, out),
    ).toBe('');
    // Explicit claude-opus-5-5 session: also matches chat_profile's opus → skipped
    expect(rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_SESSION_AGENT: 'claude', QED_SESSION_MODEL: 'claude-opus-5-5' }, out)).toBe('');
    // DeepSeek provider session: different provider/model → gets Designer with unified rules for autostart (--now and timer)
    const ds = rolesBlock({ QED_HOME: home, QED_SESSION: SID, QED_SESSION_AGENT: 'claude', QED_SESSION_PROFILE: '00000002', QED_SESSION_MODEL: 'deepseek/v4' }, out);
    expect(ds).toContain('«Дизайнер (UI/UX)»');
    expect(ds).toContain('едины для всех задач, включая автостарт (--now и по времени)');
    expect(ds).not.toContain('запрета субагентов');
    expect(out.stderr).toBe('');

    // T-436: both --now and --timer align with an ordinary task (including active roles), only differing on default subagents
    const root = fixtureRepo();
    const tNow = readTask(root, 'T-002');
    writeTask(root, { ...tNow, body: appendNote(tNow.body, `02.12.2026 03:00 — ${START_NOW_NOTE}`) });
    const nowRule = startNowRule(readTask(root, 'T-002'));
    expect(nowRule).toContain('Правила поведения те же, что у обычной задачи');
    expect(nowRule).toContain('активные роли агентов из настроек');
    expect(nowRule).toContain('прямой приказ использовать субагентов — обязательно используй их');
    expect(nowRule).not.toContain('обычных субагентов не зови');

    const tTimer = readTask(root, 'T-003');
    writeTask(root, { ...tTimer, body: appendNote(tTimer.body, `02.12.2026 03:00 — ${START_TIMER_NOTE} 02.12.2026 в 03:00 UTC`) });
    const timerRule = startNowRule(readTask(root, 'T-003'));
    expect(timerRule).toContain('Правила поведения те же, что у обычной задачи');
    expect(timerRule).toContain('активные роли агентов из настроек');
    expect(timerRule).toContain('прямой приказ использовать субагентов — обязательно используй их');
    expect(timerRule).not.toContain('обычных субагентов не зови');
    expect(timerRule).not.toContain('активные роли агентов с автовызовом можно звать');
  });
});
