import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGY_EFFORT_REFUSED_RE,
  AGY_MODEL_REFUSED_RE,
  agyAnswerArgs,
  agyEnv,
  agyErrorText,
  agyInputLine,
  agyPrintTimeoutSec,
  agyProgram,
  agyResumeArgs,
  parseAgyAnswer,
  parseAgyStream,
  runAgyAnswer,
  runAgyResume,
  spawnAgy,
} from './agy.js';
import { boardHeadless, runBoard } from './boardmodel.js';
import { NOTES_SCHEMA } from './chatnotes.js';
import { LINK_SCHEMA } from './link.js';
import { FIXTURES, tmpDir } from './helpers-testkit.js';

const FAKE = path.join(FIXTURES, 'fake-agy-answer.mjs');
const KEYS = ['QED_AGY_BIN', 'QED_HOME', 'FAKE_AGY_DUMP', 'FAKE_AGY_MODE', 'FAKE_AGY_ANSWER', 'FAKE_AGY_ERROR', 'FAKE_AGY_WRITE', 'QED_PORT', 'QED_TASK', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN', 'LOCALAPPDATA'];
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

const read = (dir: string, f: string) => fs.readFileSync(path.join(dir, f), 'utf8');

describe('a one-answer run on Antigravity (T-253)', () => {
  it('agy -p with the prompt as one stream-json line on stdin, read-only plan + sandbox (T-279 H3), the schema from a file, its own limit below ours', () => {
    const args = agyAnswerArgs({ schemaFile: 'S', model: 'gemini-3.8-flash', effort: 'low', timeoutMs: 240_000 });
    expect(args).toEqual(['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '230s', '--mode', 'plan', '--sandbox', '--model', 'gemini-3.8-flash', '--effort', 'low', '--json-schema', 'S']);
    // nothing chosen — no --model and no --effort: agy's own default
    expect(agyAnswerArgs({ schemaFile: 'S', model: '', effort: '', timeoutMs: 5_000 }).filter((a) => a === '--model' || a === '--effort')).toEqual([]);
    expect(agyPrintTimeoutSec(5_000)).toBe(10);
    expect(JSON.parse(agyInputLine('Привет «мир»\nвторая'))).toEqual({ event: 'user', message: { content: 'Привет «мир»\nвторая' } });
  });

  it('runs in a folder of its own with a profile of its own, removed after it: nothing left, no marks of the caller', () => {
    const dump = tmpDir('qed-agy-dump-');
    const answer = JSON.stringify({ notes: [] });
    const r = withEnv(
      { QED_AGY_BIN: FAKE, FAKE_AGY_DUMP: dump, FAKE_AGY_ANSWER: answer, FAKE_AGY_MODE: undefined, QED_PORT: '4242', QED_TASK: 'T-001', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN: 'x' },
      () => runAgyAnswer({ timeoutMs: 30_000, prompt: 'чат: «найди баг»', schema: NOTES_SCHEMA, system: 'Выпиши выводы.', model: 'gemini-3.8-flash', effort: 'medium' }),
    );
    expect(r.code).toBe(0);
    // the instructions first, the material after them — one message
    const line = JSON.parse(read(dump, 'stdin.txt')) as { event: string; message: { content: string } };
    expect(line.event).toBe('user');
    expect(line.message.content).toMatch(/^<instructions>\nВыпиши выводы\.\n[\s\S]*<\/instructions>\n\nчат: «найди баг»$/);
    expect(JSON.parse(read(dump, 'schema.json'))).toEqual(NOTES_SCHEMA);
    const argv = JSON.parse(read(dump, 'argv.json')) as string[];
    expect(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 4)).toEqual(['--model', 'gemini-3.8-flash', '--effort', 'medium']);
    // the working folder and the profile (with the conversation the run left in it) are gone
    const cwd = read(dump, 'cwd.txt');
    const home = read(dump, 'home.txt');
    expect(path.basename(path.dirname(cwd))).toMatch(/^qed-agy-answer-/);
    expect(path.dirname(home)).toBe(path.dirname(cwd));
    expect(fs.existsSync(path.dirname(cwd))).toBe(false);
    const env = JSON.parse(read(dump, 'env.json')) as Record<string, string>;
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(env.QED_HOOK_SKIP).toBe('1');
    expect(env.QED_PORT).toBeUndefined();
    expect(env.QED_TASK).toBeUndefined();
    expect(env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();
    expect(env.ANTIGRAVITY_CSRF_TOKEN).toBeUndefined();
    expect(env.USERPROFILE).toBe(home);
    expect(parseAgyAnswer(r)).toMatchObject({ structured: { notes: [] }, isError: false });
  });

  it('the result line: structured_output, else the last JSON of the text; an ERROR status — an error in agy words', () => {
    const ok = { code: 0, stdout: `{"event":"init"}\n{"event":"result","result":{"status":"SUCCESS","response":"\`\`\`json\\n{\\"title\\":\\"a\\"}\\n\`\`\`\\n{\\"title\\":\\"Кэш\\"}","structured_output":{"title":"Кэш"},"conversation_id":"c"}}\n`, stderr: '', timedOut: false };
    expect(parseAgyStream(ok.stdout)).toMatchObject({ status: 'SUCCESS', structured: { title: 'Кэш' }, conversation: 'c' });
    expect(parseAgyAnswer(ok)).toMatchObject({ structured: { title: 'Кэш' }, isError: false });
    // no structured_output: the last JSON object of the text
    const loose = { ...ok, stdout: '{"event":"result","result":{"status":"SUCCESS","response":"Вот:\\n```json\\n{\\"title\\":\\"Б\\"}\\n```"}}' };
    expect(parseAgyAnswer(loose)?.structured).toEqual({ title: 'Б' });
    const err = { ...ok, stdout: '{"event":"result","result":{"status":"ERROR","response":"","error":"You have exhausted your quota on this model.","finished_reason":"error"}}' };
    expect(parseAgyAnswer(err)).toMatchObject({ isError: true, structured: null, text: 'You have exhausted your quota on this model.' });
    // no result line: agy's words on stderr; nothing at all — nothing to read
    expect(parseAgyAnswer({ code: 1, stdout: '', stderr: 'error: invalid model selection (--model "x" --effort ""): model x is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 3.8 Flash (Low)\n', timedOut: false })).toMatchObject({
      isError: true,
      text: 'invalid model selection (--model "x" --effort ""): model x is not recognized as a known model or custom model in settings',
    });
    expect(parseAgyAnswer({ code: 0, stdout: '', stderr: '', timedOut: false })).toBeNull();
  });

  it('the errors of agy: AGY_ERROR first, then an error: line; refusals of the model and of the level as 1.5.14 words them', () => {
    expect(agyErrorText('x\nAGY_ERROR: {"short_error":"No capacity available","status":"UNAVAILABLE","error_code":503}\n')).toBe('No capacity available');
    expect(agyErrorText('error: one\nerror: two\n')).toBe('two');
    expect(agyErrorText('all good')).toBe('');
    expect(AGY_EFFORT_REFUSED_RE.test('--model gemini-3.8-flash-medium conflicts with --effort=low')).toBe(true);
    expect(AGY_EFFORT_REFUSED_RE.test('gemini-3.8-flash has no "xhigh" effort (available: low, medium, high)')).toBe(true);
    expect(AGY_MODEL_REFUSED_RE.test('model gemini-0 is not recognized as a known model or custom model in settings')).toBe(true);
    expect(AGY_EFFORT_REFUSED_RE.test('model gemini-0 is not recognized as a known model or custom model in settings')).toBe(false);
  });

  it('a run past its limit is stopped and says so; its folder goes all the same', () => {
    const dump = tmpDir('qed-agy-hang-');
    const r = withEnv({ QED_AGY_BIN: FAKE, FAKE_AGY_MODE: 'hang', FAKE_AGY_DUMP: dump }, () => runAgyAnswer({ timeoutMs: 1500, prompt: 'x', schema: NOTES_SCHEMA, system: 's', model: '', effort: '' }));
    expect(r.timedOut).toBe(true);
    expect(fs.existsSync(path.dirname(read(dump, 'cwd.txt')))).toBe(false);
  }, 20_000);

  it('the program: a .mjs through node; agy.exe of the installer ahead of PATH', () => {
    expect(withEnv({ QED_AGY_BIN: FAKE }, () => agyProgram())).toEqual({ file: process.execPath, pre: [FAKE], shell: false });
    if (process.platform === 'win32') {
      const local = tmpDir('qed-localapp-');
      fs.mkdirSync(path.join(local, 'agy', 'bin'), { recursive: true });
      const exe = path.join(local, 'agy', 'bin', 'agy.exe');
      fs.writeFileSync(exe, '');
      expect(withEnv({ QED_AGY_BIN: undefined }, () => agyProgram({ LOCALAPPDATA: local }))).toEqual({ file: exe, pre: [], shell: false });
    }
  });

  it('the environment: the profile in USERPROFILE and HOME; keepHome — HOME stays the person’s on Windows', () => {
    const base = { PATH: 'p', HOME: 'H', USERPROFILE: 'U', QED_PORT: '1', CLOUD_CODE_URL: 'http://127.0.0.1:9999' } as NodeJS.ProcessEnv;
    const e = agyEnv('X', base);
    expect(e).toMatchObject({ USERPROFILE: 'X', HOME: 'X', AGY_CLI_DISABLE_AUTO_UPDATE: 'true', CLOUD_CODE_URL: 'http://127.0.0.1:9999' });
    expect(e.QED_PORT).toBeUndefined();
    expect(agyEnv('X', base, { keepHome: true }).HOME).toBe(process.platform === 'win32' ? 'H' : 'X');
  });
});

describe('the board on Antigravity (T-253)', () => {
  const own = { model: 'opus', effort: 'medium' };

  it('its own model and level; nothing chosen — agy’s default and config.yaml’s level when it is one of agy’s', () => {
    const b = boardHeadless({ schema: LINK_SCHEMA, system: 'S', own, board: { link_model: 'sonnet', link_effort: 'high', link_agent: 'antigravity', link_agy_model: 'gemini-4-neon', link_agy_effort: 'xhigh' } });
    expect(b).toMatchObject({ agent: 'antigravity', model: 'gemini-4-neon', agy: { effort: 'xhigh', system: 'S' }, args: [] });
    const d = boardHeadless({ schema: LINK_SCHEMA, system: 'S', own, board: { link_model: null, link_effort: null, chat_agent: 'antigravity' } });
    expect(d).toMatchObject({ agent: 'antigravity', model: '', name: 'модель Antigravity по умолчанию', agy: { effort: 'medium' } });
    expect(boardHeadless({ schema: LINK_SCHEMA, system: 'S', own: { model: '', effort: 'ultra' }, board: { link_model: null, link_effort: null, link_agent: 'antigravity' } }).agy?.effort).toBe('');
    // the main agent is Antigravity, the work given to Claude: Claude's rows as before
    expect(boardHeadless({ schema: LINK_SCHEMA, system: 'S', own, board: { link_model: null, link_effort: null, chat_agent: 'antigravity', link_agent: 'claude' } }).agent).toBe('claude');
  });

  it('T-283: link_agy_profile and link_codex_profile apply profile model, effort and instructions, and fall back when deleted', () => {
    const agyProf = { id: 'a1b2c3d4', name: 'Neon строгий', agent: 'antigravity' as const, model: 'gemini-4-neon', level: 'low' as const, prompt: 'Отвечай кратко.' };
    const codexProf = { id: 'e5f6a7b8', name: 'Codex краткий', agent: 'codex' as const, model: 'gpt-5.3-codex', level: 'high' as const, prompt: 'Только факты.' };
    const a = boardHeadless({
      schema: LINK_SCHEMA,
      system: 'S',
      own,
      board: { link_model: null, link_effort: null, link_agent: 'antigravity', link_agy_profile: agyProf.id },
      profiles: [agyProf, codexProf],
    });
    expect(a).toMatchObject({ agent: 'antigravity', model: 'gemini-4-neon', name: 'Neon строгий', agy: { effort: 'low' } });
    expect(a.agy?.system).toContain('Отвечай кратко.');
    const c = boardHeadless({
      schema: LINK_SCHEMA,
      system: 'S',
      own,
      board: { link_model: null, link_effort: null, link_agent: 'codex', link_codex_profile: codexProf.id },
      profiles: [agyProf, codexProf],
    });
    expect(c).toMatchObject({ agent: 'codex', model: 'gpt-5.3-codex', name: 'Codex краткий', codex: { effort: 'high' } });
    expect(c.codex?.system).toContain('Только факты.');
    // deleted profile falls back cleanly with a warning
    const missing = boardHeadless({
      schema: LINK_SCHEMA,
      system: 'S',
      own,
      board: { link_model: null, link_effort: null, link_agent: 'antigravity', link_agy_profile: 'deadbeef' },
      profiles: [],
    });
    expect(missing.agent).toBe('antigravity');
    expect(missing.model).toBe('');
    expect(missing.warning).toMatch(/профиля Antigravity/);

    // T-321: chat-only profiles do not leak instructions into background board runs; both-mode profiles do
    const agyChatOnly = { ...agyProf, id: 'c1c2c3c4', prompt_mode: 'chat' as const };
    const codexChatOnly = { ...codexProf, id: 'd1d2d3d4', prompt_mode: 'chat' as const };
    const agyBoth = { ...agyProf, id: 'b1b2b3b4', prompt_mode: 'both' as const };
    expect(
      boardHeadless({
        schema: LINK_SCHEMA,
        system: 'S',
        own,
        board: { link_model: null, link_effort: null, link_agent: 'antigravity', link_agy_profile: agyChatOnly.id },
        profiles: [agyChatOnly, codexChatOnly, agyBoth],
      }).agy?.system,
    ).toBe('S');
    expect(
      boardHeadless({
        schema: LINK_SCHEMA,
        system: 'S',
        own,
        board: { link_model: null, link_effort: null, link_agent: 'codex', link_codex_profile: codexChatOnly.id },
        profiles: [agyChatOnly, codexChatOnly, agyBoth],
      }).codex?.system,
    ).toBe('S');
    expect(
      boardHeadless({
        schema: LINK_SCHEMA,
        system: 'S',
        own,
        board: { link_model: null, link_effort: null, link_agent: 'antigravity', link_agy_profile: agyBoth.id },
        profiles: [agyChatOnly, codexChatOnly, agyBoth],
      }).agy?.system,
    ).toContain('Отвечай кратко.');
  });

  it('a level the model has not: once more on the model’s own level', () => {
    const dump = tmpDir('qed-agy-effort-');
    const b = boardHeadless({ schema: LINK_SCHEMA, system: 'S', own, board: { link_model: null, link_effort: null, link_agent: 'antigravity', link_agy_model: 'gemini-3.8-flash', link_agy_effort: 'xhigh' } });
    const out = withEnv({ QED_AGY_BIN: FAKE, FAKE_AGY_MODE: 'refuse-effort', FAKE_AGY_ERROR: 'invalid model selection (--model "gemini-3.8-flash" --effort "xhigh"): gemini-3.8-flash has no "xhigh" effort (available: low, medium, high)', FAKE_AGY_ANSWER: '{"title":"Т"}', FAKE_AGY_DUMP: dump }, () =>
      runBoard(b, { cwd: dump, timeoutMs: 30_000, prompt: 'p' }),
    );
    expect(out.r.code).toBe(0);
    expect(out.parsed?.structured).toEqual({ title: 'Т' });
    expect(JSON.parse(read(dump, 'argv.json'))).not.toContain('--effort');
    // a refused model is not tried again: the refusal goes to the caller
    const model = withEnv({ QED_AGY_BIN: FAKE, FAKE_AGY_MODE: 'refuse', FAKE_AGY_ERROR: 'invalid model selection (--model "x" --effort "low"): model x is not recognized as a known model or custom model in settings' }, () =>
      runBoard({ ...b, model: 'x' }, { cwd: dump, timeoutMs: 30_000, prompt: 'p' }),
    );
    expect(model.r.code).toBe(1);
    expect(AGY_MODEL_REFUSED_RE.test(model.parsed!.text)).toBe(true);
  });
});

describe('recovery on Antigravity (T-253)', () => {
  it('agy -p on the conversation with restricted permissions; the main sessions’ profile in USERPROFILE, QED_HOME pinned', () => {
    expect(agyResumeArgs({ conversation: 'C', model: 'gemini-4-neon', effort: 'high', timeoutMs: 600_000 })).toEqual([
      '-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '590s', '--conversation', 'C', '--sandbox', '--model', 'gemini-4-neon', '--effort', 'high',
    ]);
    const qedHome = tmpDir('qed-home-');
    const dump = tmpDir('qed-agy-resume-');
    const r = withEnv({ QED_AGY_BIN: FAKE, FAKE_AGY_DUMP: dump, FAKE_AGY_MODE: undefined, QED_HOME: qedHome }, () =>
      runAgyResume({ cwd: dump, conversation: '11111111-2222-4333-8444-555555555555', prompt: 'запиши запись', timeoutMs: 30_000, model: '', effort: '' }),
    );
    expect(r.code).toBe(0);
    const env = JSON.parse(read(dump, 'env.json')) as Record<string, string>;
    expect(env.USERPROFILE).toBe(path.join(qedHome, 'agy-main'));
    expect(env.QED_HOME).toBe(qedHome);
    expect(JSON.parse(read(dump, 'stdin.txt'))).toEqual({ event: 'user', message: { content: 'запиши запись' } });
    expect(read(dump, 'cwd.txt')).toBe(dump);
    const argv = JSON.parse(read(dump, 'argv.json'));
    expect(argv).toContain('--sandbox');
    expect(argv).not.toContain('--dangerously-skip-permissions');
    fs.writeFileSync(path.join(qedHome, 'settings.json'), JSON.stringify({ agent_permissions: 'full' }));
    const full = runAgyResume({
      env: { ...process.env, QED_AGY_BIN: FAKE, FAKE_AGY_DUMP: dump, QED_HOME: qedHome },
      cwd: dump, conversation: 'C', prompt: 'проверь запись', timeoutMs: 30_000, model: '', effort: '',
    });
    expect(full.code).toBe(0);
    expect(JSON.parse(read(dump, 'argv.json'))).toContain('--dangerously-skip-permissions');
  });

  if (process.platform === 'win32') {
    it('T-279 H4: refuses cmd.exe metacharacters when spawning a .cmd/.bat agy wrapper through shell', () => {
      const dir = tmpDir('qed-agy-cmd-');
      const shim = path.join(dir, 'agy.bat');
      fs.writeFileSync(shim, '@echo ok\r\n');
      expect(() => spawnAgy(['--model', 'x&calc'], { cwd: dir, timeoutMs: 5_000, input: '', env: { ...process.env, QED_AGY_BIN: shim } })).toThrow(/cmd\.exe/);
      expect(() => spawnAgy(['--model', '%PATH%'], { cwd: dir, timeoutMs: 5_000, input: '', env: { ...process.env, QED_AGY_BIN: shim } })).toThrow(/cmd\.exe/);
    });
  }
});
