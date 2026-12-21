import { describe, expect, it } from 'vitest';
import { HOOK_CONTEXT_MAX } from '../shared/api.js';
import { PROVIDER_UNSET } from './providers/launch.js';
import { sessionEnv } from './sessions.js';
import { SUBAGENT_ENV, subagentAnswer, subagentStartType } from './subagents.js';

const ctx = (a: Record<string, unknown>) => (a.hookSpecificOutput as { additionalContext: string } | undefined)?.additionalContext;

describe('subagents on the session’s model and instructions (T-153)', () => {
  it('every session: the model forced, no subagent model or effort of the server’s own; a provider’s model wins', () => {
    const server = { PATH: 'p', CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'sonnet', CLAUDE_CODE_SUBAGENT_EFFORT: 'low', CLAUDE_CODE_EFFORT_LEVEL: 'max' };
    const plain = sessionEnv(server, { QED_SESSION: 's' }, {}, null);
    expect(plain).toMatchObject({ ...SUBAGENT_ENV, CLAUDE_CODE_EFFORT_LEVEL: 'max', PATH: 'p' });
    expect(plain.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    expect(plain.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL).toBeUndefined();
    expect(plain.CLAUDE_CODE_SUBAGENT_EFFORT).toBeUndefined();
    const onProvider = sessionEnv(server, {}, {}, { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek/v4' }, unset: PROVIDER_UNSET });
    expect(onProvider.CLAUDE_CODE_SUBAGENT_MODEL).toBe('deepseek/v4');
    expect(onProvider.CLAUDE_CODE_SUBAGENT_MODEL_FORCE).toBe('1');
  });

  it('the hook’s input: SubagentStart only', () => {
    expect(subagentStartType({ hook_event_name: 'SubagentStart', agent_type: 'Plan' })).toBe('Plan');
    expect(subagentStartType({ hook_event_name: 'SubagentStart' })).toBe('');
    expect(subagentStartType({ hook_event_name: 'SubagentStop', agent_type: 'Plan' })).toBeNull();
    expect(subagentStartType(null)).toBeNull();
    expect(subagentStartType([1])).toBeNull();
  });

  it('the answer: the instructions as they are; none, blank or a fork — nothing', () => {
    const p = { name: 'Прямой', prompt: '  Отвечай прямо.\n\tБез воды.\u200b\n' };
    const a = subagentAnswer('Explore', p, 'C:/q/profiles/x.md');
    expect(a.hookSpecificOutput).toMatchObject({ hookEventName: 'SubagentStart' });
    // byte for byte (T-145, T-151): the text is not trimmed or cleaned
    expect(ctx(a)!.endsWith(`\n\n${p.prompt}`)).toBe(true);
    expect(ctx(a)).toContain('профиль «Прямой»');
    expect(subagentAnswer('Explore', null, '')).toEqual({});
    expect(subagentAnswer('Explore', { name: 'Пустой', prompt: ' \n ' }, 'f')).toEqual({});
    expect(subagentAnswer('fork', p, 'f')).toEqual({});
    // T-321: chat-only profiles never inject background instructions into subagents; both & background do
    expect(subagentAnswer('Explore', { ...p, prompt_mode: 'chat' }, 'f')).toEqual({});
    expect(ctx(subagentAnswer('Explore', { ...p, prompt_mode: 'both' }, 'f'))).toContain('Отвечай прямо.');
    expect(ctx(subagentAnswer('Explore', { ...p, prompt_mode: 'background' }, 'f'))).toContain('Отвечай прямо.');
  });

  it('longer than Claude Code takes in one context: the words to read the file, within the cap', () => {
    const fits = { name: 'П', prompt: 'я'.repeat(HOOK_CONTEXT_MAX - 200) };
    expect(ctx(subagentAnswer('Plan', fits, 'f'))).toContain(fits.prompt);
    const long = { name: 'Длинный', prompt: 'я'.repeat(HOOK_CONTEXT_MAX) };
    const text = ctx(subagentAnswer('Plan', long, 'C:\\Users\\dev\\.qed\\profiles\\ab12cd34.md'))!;
    expect(text.length).toBeLessThanOrEqual(HOOK_CONTEXT_MAX);
    expect(text).toContain('Прочитай файл C:\\Users\\dev\\.qed\\profiles\\ab12cd34.md целиком');
    expect(text).toContain('10\u00a0000 знаков');
    expect(text).not.toContain('яяя');
  });
});
