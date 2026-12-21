import { describe, expect, it } from 'vitest';
import type { SlashCommand } from '@shared/api';
import { chosen, matchCommands, needsArgs, slashQuery } from './slash';

const cmd = (name: string, more: Partial<SlashCommand> = {}): SlashCommand => ({ name, description: '', hint: '', aliases: [], builtin: true, ...more });

const LIST: SlashCommand[] = [
  cmd('qed-task', { description: 'Старт и заведение задач QED', builtin: false }),
  cmd('code-review', { aliases: ['review'], hint: '[low|medium|high] [<pr#>]', description: 'Review the current diff' }),
  cmd('compact', { hint: '<optional custom summarization instructions>', description: 'Free up context by summarizing the conversation so far' }),
  cmd('model', { hint: '<model>', description: 'Set the AI model for Claude Code' }),
  cmd('usage', { aliases: ['cost', 'stats'], description: "Show session cost, plan usage, and what's contributing to your limits" }),
  cmd('anthropic-skills:deep-research', { builtin: false, description: 'Use this skill when the prompt requires research' }),
  cmd('config', { hint: 'key=value', description: 'Set a setting by key' }),
];
const names = (l: SlashCommand[]) => l.map((c) => c.name);

describe('the list under «/» (T-078)', () => {
  it('opens while the field is one word after «/»; closes on a space, other text, «//»', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/comp')).toBe('comp');
    expect(slashQuery('/anthropic-skills:deep')).toBe('anthropic-skills:deep');
    expect(slashQuery('/compact ')).toBeNull();
    expect(slashQuery('/model opus')).toBeNull();
    expect(slashQuery(' /comp')).toBeNull();
    expect(slashQuery('привет /comp')).toBeNull();
    expect(slashQuery('//')).toBeNull();
    expect(slashQuery('/a\nb')).toBeNull();
    expect(slashQuery('')).toBeNull();
  });

  it('nothing typed — all by name; the name first, then another name, a part of it, the words', () => {
    expect(names(matchCommands(LIST, ''))).toEqual(['anthropic-skills:deep-research', 'code-review', 'compact', 'config', 'model', 'qed-task', 'usage']);
    expect(names(matchCommands(LIST, 'co'))).toEqual(['code-review', 'compact', 'config', 'usage']);
    expect(names(matchCommands(LIST, 'CoMp'))).toEqual(['compact']);
    expect(names(matchCommands(LIST, 'review'))).toEqual(['code-review']);
    expect(names(matchCommands(LIST, 'deep'))).toEqual(['anthropic-skills:deep-research']);
    expect(names(matchCommands(LIST, 'task'))).toEqual(['qed-task']);
    // the words — from three letters
    expect(names(matchCommands(LIST, 'задач'))).toEqual(['qed-task']);
    expect(names(matchCommands(LIST, 'mo'))).toEqual(['model']);
    expect(names(matchCommands(LIST, 'model'))).toEqual(['model']);
    expect(names(matchCommands(LIST, 'cost'))).toEqual(['usage']);
    expect(matchCommands(LIST, 'нет-такой')).toEqual([]);
  });

  it('Enter runs a command at once unless it needs something after its name; Tab always leaves it in the field', () => {
    expect(needsArgs('')).toBe(false);
    expect(needsArgs('[name]')).toBe(false);
    expect(needsArgs('[interval] [prompt]')).toBe(false);
    expect(needsArgs('[prompt-audit [<path>]]')).toBe(false);
    expect(needsArgs('[<project hint, e.g. "Acme DS">]')).toBe(false);
    expect(needsArgs('<optional custom summarization instructions>')).toBe(false);
    expect(needsArgs('<model>')).toBe(true);
    expect(needsArgs('key=value')).toBe(true);
    expect(needsArgs('consent | revoke')).toBe(true);
    expect(needsArgs('[--request-id <uuid>] (--wizard posture=… | --apply-file <path>)')).toBe(true);
    expect(chosen(cmd('compact', { hint: '<optional custom summarization instructions>' }), 'enter')).toEqual({ text: '/compact', send: true });
    expect(chosen(cmd('model', { hint: '<model>' }), 'enter')).toEqual({ text: '/model ', send: false });
    expect(chosen(cmd('usage'), 'tab')).toEqual({ text: '/usage ', send: false });
  });
});
