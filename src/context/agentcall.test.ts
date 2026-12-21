/**
 * `qed hook agent-call`: an Agent call with a name loses the name — its answer then comes whole, not cut to 4000
 * characters like a teammate's (T-058); every agent's task gets one line — the answer as text, no report file Claude Code
 * won't let a subagent write — and a task that names such a file tells the session to save it itself (T-175).
 */
import { describe, expect, it } from 'vitest';
import { claimsDone } from '../shared/schema.js';
import { REPORT_FILE_RE, REPORT_RULE_MARK, agentCallOutput, agentNameNote, agentReportNote, agentReportRule, reportFiles } from './agentcall.js';

const payload = (tool_input: unknown, tool_name = 'Agent') =>
  JSON.stringify({ session_id: 's1', cwd: 'C:\\x', hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'toolu_1' });

const answer = (input: unknown, tool = 'Agent') => JSON.parse(agentCallOutput(payload(input, tool), {})).hookSpecificOutput;

describe('agent-call', () => {
  it('drops `name` and `team_name`, keeps the rest as it was, tells Claude why', () => {
    const input = { description: 'Аудит', prompt: 'Проверь', subagent_type: 'general-purpose', name: 'audit', team_name: 'x', run_in_background: true, model: 'opus' };
    expect(answer(input)).toEqual({
      hookEventName: 'PreToolUse',
      updatedInput: { description: 'Аудит', prompt: `Проверь\n\n${agentReportRule([])}`, subagent_type: 'general-purpose', run_in_background: true, model: 'opus' },
      additionalContext: agentNameNote('audit'),
    });
    expect(agentNameNote('audit')).toContain('«audit»');
  });

  it('a call without a name: the task gets the line about the answer, nothing else changes, Claude is told nothing', () => {
    const input = { description: 'd', prompt: 'Найди причину.\n\n', subagent_type: 'Explore', run_in_background: 'true' };
    expect(answer(input)).toEqual({
      hookEventName: 'PreToolUse',
      updatedInput: { description: 'd', prompt: `Найди причину.\n\n${agentReportRule([])}`, subagent_type: 'Explore', run_in_background: 'true' },
    });
  });

  it('a task that names a report file: the agent is told the file is not its to write, the session — to save it itself', () => {
    const prompt = 'Отчёт — файл `.work/shape/why/REPORT.md` и тот же текст ответом.';
    const out = answer({ description: 'd', prompt });
    expect(out.updatedInput.prompt).toBe(`${prompt}\n\n${agentReportRule(['.work/shape/why/REPORT.md'])}`);
    expect(out.updatedInput.prompt).toContain('Это и `.work/shape/why/REPORT.md` из задачи: его сохранит');
    expect(out.additionalContext).toBe(agentReportNote(['.work/shape/why/REPORT.md']));
    // with a name — both notes, one per line
    const both = answer({ prompt, name: 'why' });
    expect(both.additionalContext).toBe(`${agentNameNote('why')}\n${agentReportNote(['.work/shape/why/REPORT.md'])}`);
  });

  it('a task that already has the line, or a call without a text task and a name — no answer, the call goes on', () => {
    expect(agentCallOutput(payload({ prompt: `p\n\n${agentReportRule([])}` }), {})).toBe('');
    expect(agentCallOutput(payload({ description: 'd' }), {})).toBe('');
    expect(agentCallOutput(payload({ prompt: [{ type: 'text', text: 'p' }] }), {})).toBe('');
    // the name still goes; a task without text keeps its form
    expect(answer({ prompt: [{ type: 'text', text: 'p' }], name: 'n' }).updatedInput).toEqual({ prompt: [{ type: 'text', text: 'p' }] });
  });

  it('another tool, a run QED spawned, a broken input — no answer, the call goes on', () => {
    expect(agentCallOutput(payload({ name: 'x', command: 'ls' }, 'Bash'), {})).toBe('');
    expect(agentCallOutput(payload({ name: 'x', prompt: 'p' }), { QED_HOOK_SKIP: '1' })).toBe('');
    expect(agentCallOutput('{"broken', {})).toBe('');
    expect(agentCallOutput('', {})).toBe('');
    expect(agentCallOutput(payload('not an object'), {})).toBe('');
    expect(agentCallOutput(JSON.stringify([1]), {})).toBe('');
  });

  it('an empty name is dropped too; the old tool name Task the same way; a BOM is read', () => {
    const empty = answer({ prompt: 'p', name: '' });
    expect(empty.updatedInput).toEqual({ prompt: `p\n\n${agentReportRule([])}` });
    expect(empty.additionalContext).toBe(agentNameNote(''));
    expect(answer({ prompt: 'p', name: 'n' }, 'Task').updatedInput).toEqual({ prompt: `p\n\n${agentReportRule([])}` });
    expect(JSON.parse(agentCallOutput(`\uFEFF${payload({ prompt: 'p', name: 'n' })}`, {})).hookSpecificOutput.updatedInput).toEqual({ prompt: `p\n\n${agentReportRule([])}` });
  });

  it('report files of a task: Claude Code\'s own test on the base name, as written, once each, at most three', () => {
    expect(reportFiles('Запиши `.work/why/REPORT.md`, потом C:\\Users\\dev\\scratchpad\\SUMMARY_2.md и report-why.md.')).toEqual([
      '.work/why/REPORT.md',
      'C:\\Users\\dev\\scratchpad\\SUMMARY_2.md',
      'report-why.md',
    ]);
    expect(reportFiles('файл:FINDINGS.MD; (./analysis.md)')).toEqual(['FINDINGS.MD', './analysis.md']);
    // a name that does not start with the word, a wildcard, another extension — Claude Code lets the agent write them
    expect(reportFiles('why-report.md WB_TOKEN_LIFETIME_REPORT.md REPORT*.md REPORT.mdx notes.md')).toEqual([]);
    expect(reportFiles('REPORT.md и снова REPORT.md')).toEqual(['REPORT.md']);
    expect(reportFiles('a/REPORT.md b/REPORT.md c/REPORT.md d/REPORT.md')).toHaveLength(3);
    expect(reportFiles('')).toEqual([]);
    expect(REPORT_FILE_RE.test('REPORT.md') && !REPORT_FILE_RE.test('my-REPORT.md')).toBe(true);
  });

  it('the line about the answer starts with its mark; nothing Claude may retell reads as «the task is closed»', () => {
    for (const files of [[], ['REPORT.md'], ['a/REPORT.md', 'SUMMARY.md']]) {
      expect(agentReportRule(files).startsWith(REPORT_RULE_MARK)).toBe(true);
      expect(claimsDone(agentReportRule(files))).toBe(false);
      if (files.length) expect(claimsDone(agentReportNote(files))).toBe(false);
    }
    expect(agentReportRule(['a/REPORT.md', 'SUMMARY.md'])).toContain('Это и `a/REPORT.md`, `SUMMARY.md` из задачи: их сохранит');
    expect(claimsDone(agentNameNote('audit'))).toBe(false);
  });
});
