/**
 * `qed role-rules` (T-293): «Сгенерировать условия» of a role — the board's background model turns the person's words
 * into «Когда звать», «Когда НЕ звать», «Что передать роли»; the request and the answer are JSON.
 */
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import type { ClaudeRunOptions } from './claude.js';
import { ROLE_RULES_SCHEMA, ROLE_RULES_SYSTEM, parseRoleRules, roleRulesCommand, roleRulesPrompt } from './rolerules.js';
import { tmpDir } from './helpers-testkit.js';

describe('qed role-rules (T-293)', () => {
  it('reads the three fields, cuts them to the limit, refuses an answer without «Когда звать»', () => {
    expect(parseRoleRules({ when: '  Новый  экран ', not: 'одна надпись', handoff: 'цель' })).toEqual({ when: 'Новый экран', not: 'одна надпись', handoff: 'цель' });
    expect(parseRoleRules({ when: 'x'.repeat(500), not: '', handoff: '' })!.when).toHaveLength(400);
    expect(parseRoleRules({ when: '', not: 'x', handoff: 'y' })).toBeNull();
    expect(parseRoleRules(null)).toBeNull();
    expect(ROLE_RULES_SCHEMA.required).toEqual(['when', 'not', 'handoff']);
    expect(ROLE_RULES_SYSTEM).toContain('Без размытых слов');
  });

  it('gives the model the description and the examples as data, prints one line of JSON', async () => {
    const root = tmpDir('qed-rolerules-');
    const prompt = roleRulesPrompt({ name: 'Дизайнер', about: 'экраны', examples: ['экран настроек'], trigger: 'topic' });
    expect(JSON.parse(prompt)).toEqual({ role: 'Дизайнер', trigger: 'по теме', description: 'экраны', examples: ['экран настроек'] });
    let seen: ClaudeRunOptions | null = null;
    let out = '';
    const program = new Command().option('--repo <path>');
    program.parse(['node', 'qed', '--repo', root]);
    await roleRulesCommand(program, {
      stdin: JSON.stringify({ name: 'Дизайнер', about: 'экраны', examples: ['экран настроек'] }),
      out: (s) => (out += s),
      runner: (o) => {
        seen = o;
        return { code: 0, stdout: JSON.stringify({ type: 'result', result: '', structured_output: { when: 'Новый экран', not: 'Надпись', handoff: 'Цель экрана' } }), stderr: '', timedOut: false };
      },
    });
    expect(seen!.prompt).toBe(prompt);
    expect(seen!.isolatedCwd).toBe(true);
    const answer = JSON.parse(out) as { when: string; not: string; handoff: string; by: string };
    expect(answer).toMatchObject({ when: 'Новый экран', not: 'Надпись', handoff: 'Цель экрана' });
    expect(typeof answer.by).toBe('string');
    await expect(roleRulesCommand(program, { stdin: '{}', out: () => undefined })).rejects.toThrow('опиши роль или дай пример задачи');
    await expect(
      roleRulesCommand(program, { stdin: JSON.stringify({ about: 'x' }), out: () => undefined, runner: () => ({ code: 1, stdout: '', stderr: 'нет сети', timedOut: false }) }),
    ).rejects.toThrow(/условия роли не получены от .*: нет сети/);
  });
});
