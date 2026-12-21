import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimsDone } from '../../shared/schema.js';
import { countsLine, failureKind, failureReason, parseAnswer } from './answer.js';
import { agyArgs, codexArgs, helperEnv, parseAgyOutput, shellWord, watchAgyLog, AGY_PROMPT, AGY_PROMPT_AGAIN } from './launch.js';

describe('the answer of a model', () => {
  it('counts the findings by severity before «ВНЕ SCOPE», with markdown marks and list numbers, and takes the last ВЕРДИКТ', () => {
    const text = [
      'Вступление, которого не просили.',
      '[blocker] a.ts:1 — логика — x — y — 0.9',
      '- [Major] a.ts:2 — данные — x — y — 0.5',
      '**[minor]** a.ts:3 — ошибки — x — y — 0.4',
      '2. [nit] a.ts:4 — интент — x — y — 0.1',
      '```',
      '[blocker] inside a fence is an example, not a finding',
      '```',
      'текст с [major] в середине строки — не замечание',
      '### ВНЕ SCOPE',
      '[blocker] old.ts:9 — логика — не из задачи — 0.5',
      '**ВЕРДИКТ:** 4 findings (1 blocker / 1 major / 1 minor / 1 nit)',
    ].join('\n');
    const a = parseAnswer(text);
    expect(a.counts).toEqual({ blocker: 1, major: 1, minor: 1, nit: 1 });
    expect(a.verdict).toBe('4 findings (1 blocker / 1 major / 1 minor / 1 nit)');
    expect(a.formatted).toBe(true);
    expect(a.findings).toHaveLength(4);
  });

  it('no ВЕРДИКТ — no counts («ответ без итога»), but the findings still make it an answer; «чисто» is zero', () => {
    const cut = parseAnswer('[major] a.ts:1 — логика — обрыв на полуслове');
    expect(cut.counts).toBeNull();
    expect(cut.formatted).toBe(true);
    const clean = parseAnswer('Посмотрел всё.\nВЕРДИКТ: чисто');
    expect(clean.counts).toEqual({ blocker: 0, major: 0, minor: 0, nit: 0 });
    expect(clean.verdict).toBe('чисто');
    const plan = parseAnswer('План:\n1. Прочитать файл\n2. Найти баги');
    expect(plan.formatted).toBe(false);
    expect(parseAnswer('').formatted).toBe(false);
  });

  it('names the counts in Russian with the right forms', () => {
    expect(countsLine({ blocker: 1, major: 2, minor: 5, nit: 0 })).toBe('1 блокирующее, 2 серьёзных, 5 мелких');
    expect(countsLine({ blocker: 0, major: 0, minor: 0, nit: 0 })).toBe('замечаний нет');
    expect(countsLine({ blocker: 0, major: 0, minor: 0, nit: 21 })).toBe('21 придирка');
  });

  it('tells a failure by its text: quota, login, network, a missing program', () => {
    expect(failureKind("You've hit your usage limit. Try again later")).toBe('quota');
    expect(failureKind('RESOURCE_EXHAUSTED: quota exceeded')).toBe('quota');
    expect(failureKind('Error: not logged in, run codex login')).toBe('login');
    expect(failureKind('stream disconnected before completion: error sending request')).toBe('network');
    expect(failureKind("'codex' is not recognized as an internal or external command")).toBe('missing');
    expect(failureKind('Eligibility check failed: verifying your account')).toBe('eligibility');
    expect(failureKind('something odd')).toBe('other');
    for (const k of ['missing', 'quota', 'login', 'network', 'eligibility', 'blocked', 'other'] as const) {
      const line = failureReason('antigravity', k, 'деталь');
      expect(line.startsWith('Antigravity: ')).toBe(true);
      expect(claimsDone(line), line).toBe(false);
    }
  });
});

describe('the command lines of the programs', () => {
  it('Codex: JSON events, the answer file, no git check, read-only by default, no approvals, every MCP server off, the task from stdin', () => {
    expect(codexArgs('../T-001.out/codex.r1.md', ['antigravity', 'opencode'])).toEqual([
      'exec',
      '--json',
      '-o',
      '../T-001.out/codex.r1.md',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '-c',
      'approval_policy=never',
      '-c',
      'mcp_servers.antigravity.enabled=false',
      '-c',
      'mcp_servers.opencode.enabled=false',
      '-',
    ]);
  });

  it('T-185: Codex gets full access only when the person switched it on', () => {
    const args = codexArgs('a.md', [], true);
    expect(args.slice(args.indexOf('-s'), args.indexOf('-s') + 2)).toEqual(['-s', 'danger-full-access']);
    expect(codexArgs('a.md', [], false)).toContain('read-only');
    expect(codexArgs('a.md', [], false)).not.toContain('danger-full-access');
  });

  it('T-243: the model and the level chosen in «Второе мнение» — before the prompt; none — Codex decides', () => {
    const args = codexArgs('a.md', [], false, { model: 'gpt-6-mini', effort: 'xhigh' });
    expect(args.slice(-5)).toEqual(['-m', 'gpt-6-mini', '-c', 'model_reasoning_effort=xhigh', '-']);
    expect(codexArgs('a.md', [], false, { model: null, effort: null }).filter((a) => a === '-m' || a.startsWith('model_reasoning'))).toEqual([]);
  });

  it('Antigravity: plan mode, the model explicitly, JSON, its print limit below ours — and a command line of short ASCII only', () => {
    const args = agyArgs(AGY_PROMPT, 'gemini-3.8-flash-high', 25 * 60_000);
    expect(args).toEqual(['-p', AGY_PROMPT, '--mode', 'plan', '--model', 'gemini-3.8-flash-high', '--output-format', 'json', '--print-timeout', '1440s']);
    expect(args).not.toContain('--disable-slash-commands'); // it switches plan mode off (agy 1.4.7)
    for (const p of [AGY_PROMPT, AGY_PROMPT_AGAIN]) {
      expect(/^[\x20-\x7e]+$/.test(p), p).toBe(true);
      expect(shellWord(p)).toBe(`"${p}"`);
    }
    expect(() => shellWord('a & del *')).toThrow();
    expect(() => shellWord('%PATH%')).toThrow();
    expect(() => shellWord('ВЕРДИКТ')).toThrow();
  });

  it('the env of a model has no QED_* and no Claude Code session', () => {
    const env = helperEnv({ PATH: 'p', QED_TASK: 'T-001', QED_PORT: '4242', qed_home: 'x', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_EFFORT_LEVEL: 'max', HOME: 'h' });
    expect(env).toEqual({ PATH: 'p', HOME: 'h' });
  });

  it("reads agy's JSON line; plain text when there is none", () => {
    const out = parseAgyOutput('{"conversation_id":"x","status":"SUCCESS","response":"hello\\n","denied_actions":[{"action":"command"}]}\n', '');
    expect(out).toEqual({ response: 'hello\n', status: 'SUCCESS', denied: ['command'], partial: false, error: '', finished: '', errorStatus: '', errorCode: null });
    expect(parseAgyOutput('just text', '[agy] print timeout after 24m with turn in progress').partial).toBe(true);
    expect(parseAgyOutput('just text', '').response).toBe('just text');
  });

  it("agy's failure with exit 0 (1.5.3): the error, why the turn ended, AGY_ERROR's status and code", () => {
    // Google had no capacity, agy gave up after its tries
    const busy = parseAgyOutput(
      '{"conversation_id":"c","status":"ERROR","response":"","error":"Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-high on the server)","num_turns":1,"finished_reason":"error"}\n',
      'error: Our servers are experiencing high traffic right now\nAGY_ERROR: {"short_error":"UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-high on the server","status":"UNAVAILABLE","error_code":503,"code_kind":"http","retryable":true}\n',
    );
    expect(busy).toMatchObject({ response: '', status: 'ERROR', finished: 'error', errorStatus: 'UNAVAILABLE', errorCode: 503, partial: false });
    expect(busy.error).toMatch(/^Our servers are experiencing high traffic.*No capacity available for model gemini-4-argon-high/);
    expect(failureKind(busy.error)).toBe('capacity');
    // the print limit ended the turn; the last error on the way was a 503
    const slow = parseAgyOutput(
      '{"conversation_id":"c","status":"ERROR","response":"","error":"API error (attempt 5): UNAVAILABLE (code 503): No capacity available for model gemini-3.8-flash-high on the server","finished_reason":"print_timeout"}\n',
      '[agy] print timeout after 23m59s with turn in progress; returning partial output\nAGY_ERROR: {"short_error":"print timeout after 23m59s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n',
    );
    expect(slow).toMatchObject({ finished: 'print_timeout', errorStatus: 'DEADLINE_EXCEEDED', errorCode: null, partial: true });
    // no JSON line: AGY_ERROR alone tells it
    expect(parseAgyOutput('', 'AGY_ERROR: {"short_error":"boom","status":"INTERNAL","reason":"error"}')).toMatchObject({ error: 'boom', finished: 'error', errorStatus: 'INTERNAL' });
    expect(parseAgyOutput('', 'AGY_ERROR: {not json')).toMatchObject({ error: '', finished: '' });
  });

  it('agy with its own log: --log-file last; a 503 at the vendor is its own kind of failure', () => {
    expect(agyArgs(AGY_PROMPT, 'm-high', 25 * 60_000, '../T-001.out/agy.r1.1.log').slice(-2)).toEqual(['--log-file', '../T-001.out/agy.r1.1.log']);
    expect(shellWord('../T-001.out/agy.r1.1.log')).toBe('../T-001.out/agy.r1.1.log');
    expect(failureReason('antigravity', 'capacity')).toBe('Antigravity: у Google нет мощностей для модели (ответ 503) → повтори позже');
    expect(failureKind('UNAVAILABLE (code 503): No capacity available for model m on the server')).toBe('capacity');
  });

  it("agy's log read as it grows: tries for want of capacity counted, the cut at the given try of one request", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agylog-'));
    try {
      const file = path.join(dir, 'agy.log');
      let fired = 0;
      const w = watchAgyLog(file, { busyAt: 3, onBusy: () => fired++, everyMs: 20 });
      const t = (n: number, why = 'UNAVAILABLE (code 503): No capacity available for model m on the server') =>
        `I1110 18:53:24.145424     172 run.go:315] Run: attempt ${n} failed (${why}), retrying in 4s\n`;
      fs.writeFileSync(file, `I1110 18:43:19.456823       1 printmode.go:208] Print mode: starting (model="m")\n${t(1)}${t(2)}`, 'utf8');
      await new Promise((r) => setTimeout(r, 120));
      expect(fired).toBe(0);
      // a quota refusal is not a want of capacity; a half-written line waits for its end
      fs.appendFileSync(file, `${t(1, 'RESOURCE_EXHAUSTED (code 429): quota')}${t(1)}${t(2)}I1110 18:53:24.1 run.go:315] Run: attempt 3 fa`, 'utf8');
      await new Promise((r) => setTimeout(r, 120));
      expect(fired).toBe(0);
      fs.appendFileSync(file, `iled (UNAVAILABLE (code 503): No capacity available for model m on the server), retrying in 9s\n${t(4)}`, 'utf8');
      await new Promise((r) => setTimeout(r, 120));
      expect(fired).toBe(1);
      const seen = w.stop();
      expect(seen).toMatchObject({ busy: 6, attempt: 4 });
      expect(seen.lines[0]).toContain('Print mode: starting');
      expect(seen.lines).toHaveLength(8);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
