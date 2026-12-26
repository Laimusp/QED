import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDER_SET } from '../shared/callerenv.js';
import { childEnv, runClaude, spawnErrorText } from './claude.js';
import { FAKE_CLAUDE, tmpDir } from './helpers-testkit.js';

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** The Bash of a board's session on a provider (T-134 `providerEnv`): DeepSeek on Ollama, the key by its command. */
const OLLAMA_SESSION: NodeJS.ProcessEnv = {
  PATH: 'p',
  HTTPS_PROXY: 'http://127.0.0.1:3128',
  CLAUDE_CODE_OAUTH_TOKEN: 'подписка',
  QED_PROVIDER: 'abcd1234',
  ANTHROPIC_BASE_URL: 'https://ollama.com',
  ANTHROPIC_API_KEY: '',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4.1',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4.1',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4.1',
  ANTHROPIC_DEFAULT_FABLE_MODEL: 'deepseek-v4.1',
  CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-v4.1',
  ANTHROPIC_CUSTOM_MODEL_OPTION: 'deepseek-v4.1',
  ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'DeepSeek V4.1',
  ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: 'Ollama',
  CLAUDE_CODE_EXTRA_BODY: '{"think":true}',
  CLAUDE_CODE_EFFORT_LEVEL: 'high',
};

describe('childEnv (T-224)', () => {
  it('nothing chosen: the caller’s provider goes — no address, no empty key, no model slots; the person’s own login and proxy stay', () => {
    const env = childEnv(undefined, [], OLLAMA_SESSION);
    expect(Object.keys(env).filter((k) => k.startsWith('ANTHROPIC_'))).toEqual([]);
    for (const k of PROVIDER_SET) expect(env[k], k).toBeUndefined();
    expect(env).toMatchObject({ PATH: 'p', HTTPS_PROXY: 'http://127.0.0.1:3128', CLAUDE_CODE_OAUTH_TOKEN: 'подписка', QED_HOOK_SKIP: '1' });
    // a session started before the mark: an address without a key of its own is taken as a provider too
    const { QED_PROVIDER: _mark, ...unmarked } = OLLAMA_SESSION;
    expect(Object.keys(childEnv(undefined, [], unmarked)).filter((k) => k.startsWith('ANTHROPIC_'))).toEqual([]);
  });

  it('the person’s own gateway with its key is no provider of QED: it stays', () => {
    const own = { PATH: 'p', ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_API_KEY: 'sk-own', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-gw' };
    expect(childEnv(undefined, [], own)).toMatchObject(own);
  });

  it('a provider chosen for the run: its address and model over the caller’s, the caller’s leftovers gone', () => {
    const chosen = { QED_PROVIDER: 'ffff0000', ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_API_KEY: '', ANTHROPIC_DEFAULT_OPUS_MODEL: 'qwen' };
    const env = childEnv(chosen, ['CLAUDE_CODE_OAUTH_TOKEN'], OLLAMA_SESSION);
    expect(env).toMatchObject(chosen);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(env.CLAUDE_CODE_EXTRA_BODY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it('runClaude: the started claude gets none of the caller’s provider', () => {
    const dir = tmpDir('qed-claude-');
    const log = path.join(dir, 'calls.jsonl');
    const vars = Object.fromEntries(Object.entries(OLLAMA_SESSION).filter(([k]) => k !== 'PATH' && k !== 'HTTPS_PROXY'));
    const r = withEnv({ ...vars, QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_LOG: log }, () => runClaude({ cwd: dir, timeoutMs: 60_000, prompt: 'x', args: ['--model', 'opus'] }));
    expect(r).toMatchObject({ code: 0, spawnError: undefined });
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { env: Record<string, string> };
    // the test's own environment may carry ANTHROPIC_MODEL of a board's chat: a Claude model, not a provider's
    expect(Object.keys(call.env).filter((k) => (PROVIDER_SET as readonly string[]).includes(k))).toEqual([]);
    expect(call.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('подписка');
  });
});

describe('runClaude', () => {
  it('sends the prompt through stdin whole, even past the command-line limits (Windows 32 767 chars, Linux 128 KiB an argument)', () => {
    const dir = tmpDir('qed-claude-');
    const log = path.join(dir, 'calls.jsonl');
    // quotes, cmd.exe and shell specials, CRLF and a NUL (spawn throws on it in an argument) reach Claude as they are
    const prompt = `Задача: "кавычки" \\"с косой\\" %PATH% ^& | < > $HOME \`код\`\r\nвторая строка\0${'я'.repeat(150_000)}\nконец запроса`;
    const r = withEnv({ QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_LOG: log }, () => runClaude({ cwd: dir, timeoutMs: 60_000, prompt, args: ['--output-format', 'json'] }));
    expect(r).toMatchObject({ code: 0, timedOut: false, spawnError: undefined });
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { argv: string[]; stdin: string };
    expect(call.argv).toEqual(['-p', '--output-format', 'json']);
    expect(call.stdin).toBe(prompt);
  });

  it('a Claude that exits before reading stdin (a refused flag): its exit code and stderr, not a failed start', () => {
    const dir = tmpDir('qed-claude-');
    const bin = path.join(dir, 'refuses.mjs');
    fs.writeFileSync(bin, `process.stderr.write("error: unknown option '--strict-mcp-config'\\n");\nprocess.exit(1);\n`, 'utf8');
    // more than a pipe holds: the write of stdin fails (EPIPE; EOF on Windows) after the process is gone
    const r = withEnv({ QED_CLAUDE_BIN: bin }, () => runClaude({ cwd: dir, timeoutMs: 60_000, prompt: 'я'.repeat(200_000), args: ['--strict-mcp-config'] }));
    expect(r).toMatchObject({ code: 1, timedOut: false, spawnError: undefined });
    expect(r.stderr).toContain("unknown option '--strict-mcp-config'");
  });

  it('a binary that is not there is still a failed start', () => {
    const dir = tmpDir('qed-claude-');
    const r = withEnv({ QED_CLAUDE_BIN: path.join(dir, 'нет', 'claude.exe') }, () => runClaude({ cwd: dir, timeoutMs: 10_000, prompt: 'x', args: [] }));
    expect(r.code).toBeNull();
    expect(r.spawnError).toMatch(/^ENOENT\b/);
    expect(spawnErrorText(r.spawnError!)).toBe('программа claude не найдена (ENOENT)');
  });

  it('T-279 H2: isolatedCwd runs claude -p in a fresh empty temp folder instead of the repo and cleans it up', () => {
    const repo = tmpDir('qed-claude-repo-');
    const log = path.join(repo, 'calls.jsonl');
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"hooks":{}}');
    const r = withEnv({ QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_LOG: log }, () =>
      runClaude({ cwd: repo, isolatedCwd: true, timeoutMs: 60_000, prompt: 'hi', args: ['--output-format', 'json'] }),
    );
    expect(r.code).toBe(0);
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim()) as { cwd: string };
    expect(call.cwd.toLowerCase()).not.toBe(repo.toLowerCase());
    expect(path.basename(call.cwd)).toMatch(/^qed-claude-isolated-/);
    expect(fs.existsSync(call.cwd)).toBe(false);
  });
});
