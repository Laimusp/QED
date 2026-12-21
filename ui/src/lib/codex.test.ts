/**
 * Codex's models and levels on the board (T-229, ui/design/codex.md): names, the levels of a model, a level the model
 * lacks, the list missing — what the settings and a Codex session's menu show.
 */
import { describe, expect, it } from 'vitest';
import { CODEX_EFFORTS, type CodexModel, type CodexModelsResponse } from '@shared/api';
import { agentProgram, agentWho, glyphTitle, isCodex, linkAgentOf } from './agent';
import {
  CODEX_MODEL_UNSET_LABEL,
  codexEffortLacking,
  codexEffortShown,
  codexEffortSteps,
  codexLevels,
  codexModelGone,
  codexModelGroups,
  codexModelName,
  codexModelOf,
  codexModelsProblem,
} from './codex';

const ASTRA: CodexModel = { value: 'gpt-6-astra', name: 'GPT-6-Astra', description: '', efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium', is_default: true };
const MINI: CodexModel = { value: 'gpt-6-mini', name: 'GPT-6-Mini', description: '', efforts: ['minimal', 'low', 'medium'], default_effort: 'low', is_default: false };
const FLAT: CodexModel = { value: 'flat', name: 'Flat', description: '', efforts: [], default_effort: null, is_default: false };
const LIST = [ASTRA, MINI, FLAT];

describe('Codex models: names and the model a choice names', () => {
  it('a model by Codex’s name; one the list lacks — by its value; nothing chosen — «Как решит Codex»', () => {
    expect(codexModelName('gpt-6-mini', LIST)).toBe('GPT-6-Mini');
    expect(codexModelName('gpt-7', LIST)).toBe('gpt-7');
    expect(codexModelName(null, LIST)).toBe(CODEX_MODEL_UNSET_LABEL);
    expect(codexModelName('', [])).toBe(CODEX_MODEL_UNSET_LABEL);
  });

  it('nothing chosen names Codex’s default model of the list; no default — none', () => {
    expect(codexModelOf(null, LIST)).toBe(ASTRA);
    expect(codexModelOf('gpt-6-mini', LIST)).toBe(MINI);
    expect(codexModelOf(null, [MINI])).toBeUndefined();
  });

  it('the select: Codex’s order and names, keyed by the value; an empty list — no group', () => {
    expect(codexModelGroups(LIST)).toEqual([{ label: null, options: LIST.map((m) => ({ key: m.value, label: m.name })) }]);
    expect(codexModelGroups([])).toEqual([]);
  });

  it('a chosen model gone from a list that is read — the line says so; not read yet or nothing chosen — nothing', () => {
    expect(codexModelGone('gpt-7', LIST)).toBe('Этой модели нет в списке Codex → выбери другую.');
    expect(codexModelGone('gpt-7', [])).toBeNull();
    expect(codexModelGone(null, LIST)).toBeNull();
    expect(codexModelGone('flat', LIST)).toBeNull();
  });

  it('no list — the reason as a sentence; a list kept from before the problem — no line', () => {
    const none: CodexModelsResponse = { models: [], fetched_at: null, problem: 'no-login' };
    expect(codexModelsProblem(none)).toMatch(/^Codex не вошёл → /);
    expect(codexModelsProblem({ models: [], fetched_at: null, problem: 'timeout' })).toMatch(/^Codex не ответил вовремя/);
    expect(codexModelsProblem({ models: LIST, fetched_at: null, problem: 'timeout' })).toBeNull();
    expect(codexModelsProblem(null)).toBeNull();
  });
});

describe('Codex levels: the model’s own, one it lacks shown as its default', () => {
  it('the levels of the model shown, shallow → deep; nothing chosen — the default model’s; unknown — all of Codex', () => {
    expect(codexLevels('gpt-6-mini', LIST)).toEqual({ levels: ['minimal', 'low', 'medium'], noEffort: false, fallback: 'low' });
    expect(codexLevels(null, LIST).levels).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(codexLevels('gpt-7', LIST)).toEqual({ levels: CODEX_EFFORTS, noEffort: false, fallback: null });
    expect(codexLevels(null, [])).toEqual({ levels: CODEX_EFFORTS, noEffort: false, fallback: null });
  });

  it('a model whose entry lists no level takes none: the slider is empty', () => {
    const l = codexLevels('flat', LIST);
    expect(l).toEqual({ levels: [], noEffort: true, fallback: null });
    expect(codexEffortShown('high', l)).toBeNull();
    expect(codexEffortLacking('high', l)).toBe(false);
  });

  it('the shown level: the chosen one while the model has it, else the model’s own; nothing chosen — none', () => {
    const mini = codexLevels('gpt-6-mini', LIST);
    expect(codexEffortShown('medium', mini)).toBe('medium');
    expect(codexEffortShown('xhigh', mini)).toBe('low');
    expect(codexEffortLacking('xhigh', mini)).toBe(true);
    expect(codexEffortLacking('medium', mini)).toBe(false);
    expect(codexEffortShown(null, mini)).toBeNull();
    // back on a model that has the level: the choice is still there
    expect(codexEffortShown('xhigh', codexLevels('gpt-6-astra', LIST))).toBe('xhigh');
  });

  it('the steps of the slider are the labels of labels.ts', () => {
    expect(codexEffortSteps(['low', 'xhigh'])).toEqual([
      { value: 'low', label: 'низкая' },
      { value: 'xhigh', label: 'очень высокая' },
    ]);
  });
});

describe('the agent of a session (lib/agent.ts)', () => {
  it('Codex only when the session says so; absent — Claude Code, as every session before', () => {
    expect(isCodex({ agent: 'codex' })).toBe(true);
    expect(isCodex({})).toBe(false);
    expect(isCodex(null)).toBe(false);
    expect(isCodex(undefined)).toBe(false);
  });

  it('words: who answers and the program; the mark only on a session on Codex', () => {
    expect(agentWho('claude')).toBe('Claude');
    expect(agentWho('codex')).toBe('Codex');
    expect(agentProgram('claude')).toBe('Claude Code');
    expect(agentProgram('codex')).toBe('Codex');
  });

  it('the glyph’s tooltip: «Codex работает» for a Codex session at work, else the glyph’s own', () => {
    expect(glyphTitle({ agent: 'codex' }, 'running')).toBe('Codex работает');
    expect(glyphTitle({ agent: 'codex' }, 'waiting')).toBeUndefined();
    expect(glyphTitle({}, 'running')).toBeUndefined();
  });

  it('who names tasks and finds links (T-243): the one chosen, not chosen — the main agent, nothing read or an older server — Claude Code', () => {
    expect(linkAgentOf({ settings: { chat_agent: 'codex', link_agent: null } })).toBe('codex');
    // a server before T-243 has no `link_agent`: it links on Claude Code
    expect(linkAgentOf({ settings: { chat_agent: 'codex' } })).toBe('claude');
    expect(linkAgentOf({ settings: { chat_agent: 'codex', link_agent: 'claude' } })).toBe('claude');
    expect(linkAgentOf({ settings: { chat_agent: 'claude', link_agent: 'codex' } })).toBe('codex');
    expect(linkAgentOf({ settings: { chat_agent: 'claude', link_agent: 'gemini' } })).toBe('claude');
    expect(linkAgentOf(null)).toBe('claude');
  });
});
