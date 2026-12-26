import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { codexMcpNames, codexProgram, nativeCodex } from '../shared/codexbin.js';
import { CODEX_MODEL_REFUSED_RE, codexAnswerArgs, codexError, codexResumeArgs, fromStrict, parseCodexAnswer, runCodexAnswer, spawnCodex, strictSchema } from './codex.js';
import { LINK_SCHEMA } from './link.js';
import { NOTES_SCHEMA } from './chatnotes.js';
import { FIXTURES, tmpDir } from './helpers-testkit.js';

const FAKE = path.join(FIXTURES, 'fake-codex-answer.mjs');
const KEYS = ['QED_CODEX_BIN', 'CODEX_HOME', 'FAKE_CODEX_DUMP', 'FAKE_CODEX_MODE', 'FAKE_CODEX_ANSWER', 'FAKE_CODEX_ERROR', 'QED_PORT', 'QED_TASK', 'CODEX_THREAD_ID'];
const SAVED: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) SAVED[k] = process.env[k];
});
afterAll(() => {
  for (const k of KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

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

type Obj = Record<string, unknown>;
/** Every object schema in `s`, depth first. */
function objects(s: unknown, out: Obj[] = []): Obj[] {
  if (Array.isArray(s)) s.forEach((x) => objects(x, out));
  else if (s && typeof s === 'object') {
    const o = s as Obj;
    if (o.type === 'object') out.push(o);
    Object.values(o).forEach((x) => objects(x, out));
  }
  return out;
}

describe('strict schema of Codex (T-243)', () => {
  it('every object closed with all its keys required; the map of reasons travels as [{key, value}] and comes back', () => {
    for (const schema of [LINK_SCHEMA, NOTES_SCHEMA]) {
      const strict = strictSchema(schema);
      const objs = objects(strict);
      expect(objs.length).toBeGreaterThan(0);
      for (const o of objs) {
        expect(o.additionalProperties).toBe(false);
        expect(o.required).toEqual(Object.keys(o.properties as Obj));
      }
    }
    const reasons = ((strictSchema(LINK_SCHEMA) as Obj).properties as Obj).reasons as Obj;
    expect(reasons).toMatchObject({ type: 'array', items: { properties: { key: { type: 'string' }, value: { type: 'string' } } } });
    // the original is untouched
    expect((LINK_SCHEMA.properties.reasons as Obj).additionalProperties).toEqual({ type: 'string' });
    const answer = { title: 'Кэш', reasons: [{ key: 'T-001', value: 'то же хранилище' }], conflicts: [{ decision: 'D-1', reason: 'r', point: 0 }] };
    expect(fromStrict(LINK_SCHEMA, answer)).toEqual({ title: 'Кэш', reasons: { 'T-001': 'то же хранилище' }, conflicts: [{ decision: 'D-1', reason: 'r', point: 0 }] });
  });

  it('a key the original does not require may be null — and is dropped on the way back', () => {
    const s = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' } }, required: ['a'] };
    expect(strictSchema(s)).toEqual({ type: 'object', properties: { a: { type: 'string' }, b: { anyOf: [{ type: 'integer' }, { type: 'null' }] } }, required: ['a', 'b'], additionalProperties: false });
    expect(fromStrict(s, { a: 'x', b: null })).toEqual({ a: 'x' });
    expect(fromStrict(s, { a: null, b: 2 })).toEqual({ a: null, b: 2 });
  });
});

describe('a one-answer run of Codex', () => {
  it('codex exec in a folder of its own: read-only, no session file, its instructions replaced, MCP of config.toml off, model and level; prompt on stdin', () => {
    const home = tmpDir('qed-codex-home-');
    fs.writeFileSync(path.join(home, 'config.toml'), 'model = "x"\n[mcp_servers.antigravity]\ncommand = "a"\n[mcp_servers.antigravity.env]\nA = "1"\n[mcp_servers."opencode"]\n[mcp_servers.\'bad name\']\n[projects.\'c:\\x\']\n', 'utf8');
    const dump = tmpDir('qed-codex-dump-');
    const answer = JSON.stringify({ notes: [] });
    const r = withEnv({ QED_CODEX_BIN: FAKE, CODEX_HOME: home, FAKE_CODEX_DUMP: dump, FAKE_CODEX_ANSWER: answer, FAKE_CODEX_MODE: undefined, QED_PORT: '4399', QED_TASK: 'T-001', CODEX_THREAD_ID: 'abc' }, () =>
      runCodexAnswer({ timeoutMs: 30_000, prompt: 'Привет — выводы чата', schema: NOTES_SCHEMA, system: 'Только JSON.', model: 'gpt-6-astra', effort: 'medium' }),
    );
    expect(r).toMatchObject({ code: 0, timedOut: false, answer });
    const argv = JSON.parse(fs.readFileSync(path.join(dump, 'argv.json'), 'utf8')) as string[];
    const cwd = fs.readFileSync(path.join(dump, 'cwd.txt'), 'utf8');
    expect(argv.slice(0, 9)).toEqual(['exec', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-s', 'read-only', '-c', 'approval_policy=never']);
    expect(argv).toEqual(expect.arrayContaining(['mcp_servers.antigravity.enabled=false', 'mcp_servers.opencode.enabled=false']));
    expect(argv.join(' ')).not.toMatch(/bad name|projects/);
    expect(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2)).toEqual(['-m', 'gpt-6-astra']);
    expect(argv).toContain('model_reasoning_effort=medium');
    expect(argv[argv.indexOf('-C') + 1]).toBe(cwd);
    expect(argv.at(-1)).toBe('-');
    expect(fs.readFileSync(path.join(dump, 'stdin.txt'), 'utf8')).toBe('Привет — выводы чата');
    expect(fs.readFileSync(path.join(dump, 'instructions.md'), 'utf8')).toBe('Только JSON.');
    expect(JSON.parse(fs.readFileSync(path.join(dump, 'schema.json'), 'utf8'))).toEqual(strictSchema(NOTES_SCHEMA));
    // the run's folder is gone; the calling session's marks do not reach it, hooks are off
    expect(fs.existsSync(cwd)).toBe(false);
    const env = JSON.parse(fs.readFileSync(path.join(dump, 'env.json'), 'utf8')) as Record<string, string>;
    expect(env.QED_HOOK_SKIP).toBe('1');
    expect(env.QED_PORT).toBeUndefined();
    expect(env.QED_TASK).toBeUndefined();
    expect(env.CODEX_THREAD_ID).toBeUndefined();
    expect(parseCodexAnswer(r, NOTES_SCHEMA)).toEqual({ raw: {}, structured: { notes: [] }, text: answer, isError: false });
  });

  it('nothing chosen — no -m and no level; a failure in Codex words; no answer — nothing to read', () => {
    expect(codexAnswerArgs({ dir: 'd', schemaFile: 's', outFile: 'o', systemFile: 'i', model: '', effort: '', mcp: [] }).filter((a) => a === '-m' || a.startsWith('model_reasoning'))).toEqual([]);
    const fail = withEnv({ QED_CODEX_BIN: FAKE, FAKE_CODEX_MODE: 'fail', FAKE_CODEX_ERROR: "The 'gpt-0' model is not supported when using Codex with a ChatGPT account.", FAKE_CODEX_DUMP: undefined }, () =>
      runCodexAnswer({ timeoutMs: 30_000, prompt: 'x', schema: NOTES_SCHEMA, system: 's', model: 'gpt-0', effort: '' }),
    );
    expect(fail.code).toBe(1);
    const parsed = parseCodexAnswer(fail, NOTES_SCHEMA);
    expect(parsed).toMatchObject({ isError: true, structured: null });
    expect(CODEX_MODEL_REFUSED_RE.test(parsed!.text)).toBe(true);
    const empty = withEnv({ QED_CODEX_BIN: FAKE, FAKE_CODEX_MODE: 'empty' }, () => runCodexAnswer({ timeoutMs: 30_000, prompt: 'x', schema: NOTES_SCHEMA, system: 's', model: '', effort: '' }));
    expect(empty).toMatchObject({ code: 0, answer: null });
    expect(parseCodexAnswer(empty, NOTES_SCHEMA)).toBeNull();
    // not JSON: the text stays, nothing structured
    expect(parseCodexAnswer({ code: 0, stdout: '', stderr: '', timedOut: false, answer: 'не JSON' }, NOTES_SCHEMA)).toMatchObject({ structured: null, text: 'не JSON', isError: false });
  });

  it('a run past its limit is stopped and says so', () => {
    const r = withEnv({ QED_CODEX_BIN: FAKE, FAKE_CODEX_MODE: 'hang' }, () => runCodexAnswer({ timeoutMs: 1500, prompt: 'x', schema: NOTES_SCHEMA, system: 's', model: '', effort: '' }));
    expect(r.timedOut).toBe(true);
    expect(r.answer).toBeNull();
  }, 20_000);

  it('the error of Codex: the last ERROR line, an API error by its message', () => {
    expect(codexError('OpenAI Codex v0.170.0\nERROR: first\nERROR: last\n')).toBe('last');
    expect(codexError('ERROR: {"type":"error","error":{"message":"Invalid schema for response_format","type":"invalid_request_error"},"status":400}')).toBe('Invalid schema for response_format');
    expect(codexError('no error here')).toBe('');
  });

  it('recovery uses the workspace by default and bypasses only by explicit local choice', () => {
    expect(codexResumeArgs({ thread: 'demo', model: '', effort: '', mcp: [], fullAccess: true }))
      .toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexResumeArgs({ thread: 'dddddddd-0000-4000-8000-000000500075', model: '', effort: '', mcp: ['antigravity'] })).toEqual([
      'exec',
      'resume',
      '--skip-git-repo-check',
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'mcp_servers.antigravity.enabled=false',
      'dddddddd-0000-4000-8000-000000500075',
      '-',
    ]);
  });
});

describe('the program of a synchronous Codex run', () => {
  it('npm’s shim → the native program of its platform package, with the wrapper’s variables; a fake .mjs — node with it', () => {
    const triple = `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-${process.platform === 'win32' ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl'}`;
    const npm = tmpDir('qed-npm-');
    const pkg = path.join(npm, 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'bin', 'codex.js'), '');
    fs.writeFileSync(path.join(npm, 'codex.cmd'), '@node codex.js %*');
    const js = path.join(pkg, 'bin', 'codex.js');
    // no native program: node with the script
    const before = withEnv({ QED_CODEX_BIN: path.join(npm, 'codex.cmd') }, () => codexProgram());
    expect(before).toEqual({ file: process.execPath, pre: [js], shell: false, env: {} });
    const vendor = path.join(pkg, 'node_modules', '@openai', `codex-${process.platform}-${process.arch}`, 'vendor', triple, 'bin');
    fs.mkdirSync(vendor, { recursive: true });
    const exe = path.join(vendor, process.platform === 'win32' ? 'codex.exe' : 'codex');
    fs.writeFileSync(exe, '');
    expect(nativeCodex(js)).toBe(exe);
    const after = withEnv({ QED_CODEX_BIN: path.join(npm, 'codex.cmd') }, () => codexProgram());
    expect(after).toEqual({ file: exe, pre: [], shell: false, env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: pkg } });
    expect(withEnv({ QED_CODEX_BIN: FAKE }, () => codexProgram())).toEqual({ file: process.execPath, pre: [FAKE], shell: false, env: {} });
  });

  it('the MCP servers of config.toml; none without the file', () => {
    expect(withEnv({ CODEX_HOME: tmpDir('qed-codex-none-') }, () => codexMcpNames())).toEqual([]);
  });

  if (process.platform === 'win32') {
    it('T-279 H4: refuses cmd.exe metacharacters when spawning an unknown .cmd codex shim through shell', () => {
      const dir = tmpDir('qed-codex-cmd-');
      const shim = path.join(dir, 'codex.cmd');
      fs.writeFileSync(shim, '@echo ok\r\n');
      withEnv({ QED_CODEX_BIN: shim }, () => {
        expect(() => spawnCodex(['-m', 'gpt&calc'], { cwd: dir, timeoutMs: 5_000, input: '' })).toThrow(/cmd\.exe/);
        expect(() => spawnCodex(['-m', '%TEMP%'], { cwd: dir, timeoutMs: 5_000, input: '' })).toThrow(/cmd\.exe/);
      });
    });
  }
});
