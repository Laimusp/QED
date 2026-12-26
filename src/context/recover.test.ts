import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { type SessionState, nowIso } from '../shared/schema.js';
import { configPath, nextRecordId, readRecord, readTask, recordPath, setTaskStatus, writeRecord, writeSession, writeTask } from '../shared/store.js';
import type { RunSelfResult } from '../shared/self.js';
import type { ClaudeRunOptions, ClaudeRunner } from './claude.js';
import { sectionLines } from './common.js';
import type { AgyResumeOptions, AgyResumeRunner } from './agy.js';
import type { CodexResumeOptions, CodexResumeRunner } from './codex.js';
import { agyResumePrompt, codexResumePrompt, recoverTasks, renderRecover, resumePrompt } from './recover.js';
import { FAKE_CLAUDE, SID, fixtureRepo, makeRecord, tmpDir } from './helpers-testkit.js';

function session(root: string, state: SessionState, task = 'T-002', sid = SID): void {
  const now = nowIso();
  writeSession(root, { session_id: sid, task, state, started: now, updated: now, cwd: root, ...(state === 'ended' ? { ended: now, end_reason: 'other' } : {}) });
}

const okJson = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: SID }) + '\n';
const noopRunner: ClaudeRunner = () => ({ code: 0, stdout: okJson, stderr: '', timedOut: false });
const okSelf = (): RunSelfResult => ({ code: 0, stdout: 'ok\n', stderr: '' });

/** Stand-in for core's `qed draft`: writes a class-1 skeleton with status draft and prints its path. */
function fakeDraft(root: string, task: string): RunSelfResult {
  const id = nextRecordId(root, task);
  writeRecord(root, {
    id,
    task,
    date: id.slice(2, 12),
    title: 'Черновик',
    class: 1,
    status: 'draft',
    supersedes: [],
    files: [],
    tags: [],
    reusable: false,
    revisit_when: '',
    model: 'test',
    confidence: 'medium',
    human_reviewed: false,
    body: '## Проблема\n<!-- что решали -->\n\n## Альтернативы\n\n## Решение\n\n## Что опровергнет решение\n\n## Доказательства\n\n## Не проверено\n<!-- что осталось -->\n',
    path: '',
  });
  return { code: 0, stdout: `${recordPath(root, id)}\n`, stderr: '' };
}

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

describe('recover', () => {
  it('fake claude writes nothing → draft fallback: provisional, confidence low, recovery note', () => {
    const root = fixtureRepo();
    session(root, 'ended');
    const log = path.join(tmpDir('qed-rec-'), 'calls.jsonl');
    const items = withEnv({ QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_LOG: log }, () => recoverTasks(root, { task: 'T-002', deps: { draft: fakeDraft } }));
    expect(items).toHaveLength(1);
    const it0 = items[0];
    expect(it0.action).toBe('drafted');
    expect(it0.session).toBe(SID);
    expect(it0.record).toMatch(/^D-\d{4}-\d{2}-\d{2}-T002(-\d+)?$/);
    expect(it0.detail).toBe(`сессия 1a2b3c4d возобновлена, но запись не появилась; создан черновик ${it0.record} (временная, уверенность низкая) — допиши его и проверь (qed validate)`);
    const r = readRecord(root, it0.record!);
    expect(r.status).toBe('provisional');
    expect(r.confidence).toBe('low');
    expect(sectionLines(r.body, 'Не проверено')).toEqual([expect.stringMatching(/^восстановлено без сессии \d{2}\.\d{2}\.\d{4}$/)]);
    expect(r.body).toContain('## Проблема');
    const call = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()!) as { argv: string[]; stdin: string; env: Record<string, string> };
    // fixtures/repo config: ai.effort = max → flag and env, as in `qed link`; the prompt — on stdin
    expect(call.argv).toEqual(['-p', '--resume', SID, '--output-format', 'json', '--effort', 'max']);
    expect(call.stdin).toBe(resumePrompt('T-002'));
    expect(call.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('max');
    expect(resumePrompt('T-002')).toBe('Выполни /done для T-002: напиши запись решения через qed draft и qed validate, не коммить');
    expect(renderRecover(items)[0]).toMatch(/^T-002: сессия 1a2b3c4d возобновлена, но запись не появилась; создан черновик D-/);
    expect(renderRecover(items, (id) => (id === 'T-002' ? 'Кэш ответов API' : undefined))[0]).toMatch(/^T-002 «Кэш ответов API»: сессия 1a2b3c4d возобновлена/);
    for (const l of renderRecover(items)) expect(l).not.toMatch(/resume|provisional|confidence|\bdoing\b|завершил/);
  });

  it('passes ai.model / ai.effort from config.yaml to the resumed claude; an empty effort keeps the environment’s CLAUDE_CODE_EFFORT_LEVEL', () => {
    const run = (config: string) => {
      const root = fixtureRepo();
      fs.writeFileSync(configPath(root), config, 'utf8');
      session(root, 'ended');
      const log = path.join(tmpDir('qed-rec-'), 'calls.jsonl');
      // the user's environment pins CLAUDE_CODE_EFFORT_LEVEL (Claude Code ranks it above --effort); config.yaml wins
      // over it, an empty ai.effort leaves it
      withEnv({ QED_CLAUDE_BIN: FAKE_CLAUDE, QED_FAKE_LOG: log, CLAUDE_CODE_EFFORT_LEVEL: 'low' }, () => recoverTasks(root, { task: 'T-002', deps: { draft: fakeDraft } }));
      return JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()!) as { argv: string[]; env: Record<string, string> };
    };
    const pinned = run('ai:\n  model: opus\n  effort: high\n');
    expect(pinned.argv).toEqual(['-p', '--resume', SID, '--output-format', 'json', '--model', 'opus', '--effort', 'high']);
    expect(pinned.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
    const inherit = run('ai:\n  model: ""\n  effort: ""\n');
    expect(inherit.argv).toEqual(['-p', '--resume', SID, '--output-format', 'json']);
    expect(inherit.env.CLAUDE_CODE_EFFORT_LEVEL).toBe('low');
  });

  it('resume succeeds when a record appears (new file or a draft that became ≠ draft), then validate runs', () => {
    const root = fixtureRepo();
    session(root, 'crashed');
    const seen: ClaudeRunOptions[] = [];
    const runner: ClaudeRunner = (o) => {
      seen.push(o);
      makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', status: 'accepted' });
      return { code: 0, stdout: okJson, stderr: '', timedOut: false };
    };
    const validated: string[] = [];
    const items = recoverTasks(root, { task: 'T-002', deps: { runner, draft: fakeDraft, validate: (_r, id) => (validated.push(id), okSelf()) } });
    expect(items[0]).toMatchObject({ task: 'T-002', session: SID, action: 'resumed', record: 'D-2026-10-21-T002' });
    expect(items[0].detail).toBe('сессия 1a2b3c4d возобновлена, запись D-2026-10-21-T002 «Запись D-2026-10-21-T002»; проверка: нарушений нет');
    expect(validated).toEqual(['D-2026-10-21-T002']);
    // fixtures/repo config: ai.effort = max → passed like in `qed link`
    expect(seen[0]).toMatchObject({ cwd: root, timeoutMs: 600_000, args: ['--resume', SID, '--output-format', 'json', '--effort', 'max'], env: { CLAUDE_CODE_EFFORT_LEVEL: 'max' } });

    // a filled draft counts too
    const root2 = fixtureRepo();
    session(root2, 'ended');
    const fill: ClaudeRunner = () => {
      const d = readRecord(root2, 'D-2026-10-18-T002');
      writeRecord(root2, { ...d, status: 'accepted' });
      return { code: 0, stdout: okJson, stderr: '', timedOut: false };
    };
    const items2 = recoverTasks(root2, { task: 'T-002', deps: { runner: fill, draft: fakeDraft, validate: () => ({ code: 1, stdout: '', stderr: 'нет доказательств\nещё' }) } });
    expect(items2[0]).toMatchObject({ action: 'resumed', record: 'D-2026-10-18-T002' });
    expect(items2[0].detail).toContain('; проверка не прошла (код 1): нет доказательств');
    expect(items2[0].detail).not.toContain('ещё'); // the first line of the output only
  });

  it('skips live sessions, tasks with a record ≠ draft and tasks not in doing', () => {
    const root = fixtureRepo();
    session(root, 'waiting');
    let called = 0;
    const runner: ClaudeRunner = () => (called++, { code: 0, stdout: okJson, stderr: '', timedOut: false });
    const deps = { runner, draft: fakeDraft, validate: okSelf };
    expect(recoverTasks(root, { task: 'T-002', deps })[0]).toMatchObject({ action: 'skipped', detail: 'сессия 1a2b3c4d ещё идёт — ждёт тебя' });
    expect(recoverTasks(root, { task: 'T-003', deps })[0]).toMatchObject({ action: 'skipped', detail: 'задача в очереди — восстанавливать нечего' });
    expect(recoverTasks(root, { task: 'T-001', deps })[0]).toMatchObject({ action: 'skipped', detail: 'задача готова — восстанавливать нечего' });
    session(root, 'ended');
    makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', status: 'provisional' });
    expect(recoverTasks(root, { task: 'T-002', deps })[0]).toMatchObject({
      action: 'skipped',
      detail: 'уже есть запись D-2026-10-21-T002 «Запись D-2026-10-21-T002» (временная)',
    });
    expect(called).toBe(0);
    expect(() => recoverTasks(root, { task: 'T-999', deps })).toThrow(/T-999/);
    expect(renderRecover([])).toEqual(['нет задач в работе — восстанавливать нечего']);
  });

  it('without a session file resumes the last id from the card; without any session goes straight to draft', () => {
    const root = fixtureRepo();
    const seen: string[][] = [];
    const runner: ClaudeRunner = (o) => (seen.push(o.args), { code: 0, stdout: okJson, stderr: '', timedOut: false });
    const items = recoverTasks(root, { deps: { runner, draft: fakeDraft, validate: okSelf } });
    expect(items.map((x) => x.task)).toEqual(['T-002']);
    expect(items[0]).toMatchObject({ action: 'drafted', session: SID });
    expect(seen).toEqual([['--resume', SID, '--output-format', 'json', '--effort', 'max']]);

    setTaskStatus(root, 'T-003', 'doing');
    writeTask(root, { ...readTask(root, 'T-003'), sessions: [] });
    const items2 = recoverTasks(root, { task: 'T-003', deps: { runner, draft: fakeDraft, validate: okSelf } });
    expect(seen).toHaveLength(1);
    expect(items2[0]).toMatchObject({ action: 'drafted', session: null, detail: expect.stringMatching(/^сессий не было — возобновлять нечего; создан черновик /) });
    expect(readRecord(root, items2[0].record!).task).toBe('T-003');
  });

  it('explains resume failures (timeout, exit code, spawn error) before falling back', () => {
    const run = (r: ReturnType<ClaudeRunner>) => {
      const root = fixtureRepo();
      session(root, 'ended');
      return recoverTasks(root, { task: 'T-002', deps: { runner: () => r, draft: fakeDraft, validate: okSelf } })[0];
    };
    expect(run({ code: null, stdout: '', stderr: '', timedOut: true }).detail).toMatch(/^возобновлённая сессия 1a2b3c4d не ответила за 10 мин; /);
    expect(run({ code: 1, stdout: '{"type":"result","is_error":true,"result":"no such session"}', stderr: '', timedOut: false }).detail).toMatch(
      /^возобновление сессии 1a2b3c4d: Claude вышел с кодом 1 \(no such session\); /,
    );
    expect(run({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT spawn claude' }).detail).toMatch(/^Claude не запустился: программа claude не найдена \(ENOENT\); /);
    expect(run({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: 'EBUSY resource busy' }).detail).toMatch(/^Claude не запустился: EBUSY resource busy; /);
  });

  it('reports a failed item when `qed draft` fails instead of crashing', () => {
    const root = fixtureRepo();
    session(root, 'ended');
    const failingDraft = () => ({ code: 2, stdout: '', stderr: "error: unknown command 'draft'" });
    const items = recoverTasks(root, { task: 'T-002', deps: { runner: noopRunner, validate: okSelf, draft: failingDraft } });
    expect(items[0].action).toBe('failed');
    expect(items[0].detail).toBe("сессия 1a2b3c4d возобновлена, но запись не появилась; черновик не создан: qed draft вышел с кодом 2: error: unknown command 'draft'");
    expect(renderRecover(items)[0]).toMatch(/^T-002: восстановление не удалось — /);
  });
});

describe('recover a session on Codex (T-243)', () => {
  const thread = 'dddddddd-0000-4000-8000-000000500075';
  function codexSession(root: string, withThread = true): void {
    const now = nowIso();
    writeSession(root, { session_id: SID, task: 'T-002', state: 'crashed', started: now, updated: now, cwd: root, agent: 'codex', ...(withThread ? { codex_thread: thread } : {}) });
  }

  it('its thread goes on with codex exec resume and writes the record; Claude is not asked', () => {
    const root = fixtureRepo();
    codexSession(root);
    const seen: CodexResumeOptions[] = [];
    const codexRunner: CodexResumeRunner = (o) => {
      seen.push(o);
      makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', status: 'accepted' });
      return { code: 0, stdout: '', stderr: '', timedOut: false, answer: null };
    };
    const claude: ClaudeRunner = () => {
      throw new Error('claude asked');
    };
    const items = recoverTasks(root, { task: 'T-002', deps: { runner: claude, codexRunner, draft: fakeDraft, validate: okSelf } });
    expect(items[0]).toMatchObject({ action: 'resumed', record: 'D-2026-10-21-T002', session: SID });
    expect(items[0].detail).toBe('разговор Codex сессии 1a2b3c4d возобновлён, запись D-2026-10-21-T002 «Запись D-2026-10-21-T002»; проверка: нарушений нет');
    expect(seen[0]).toMatchObject({ cwd: root, thread, timeoutMs: 600_000, prompt: codexResumePrompt('T-002') });
    expect(codexResumePrompt('T-002')).toMatch(/^Выполни навык qed-done \(его правила — в файле .*SKILL\.md\) для T-002: напиши запись решения через qed draft и qed validate, не коммить$/);
  });

  it('Codex failed or wrote nothing → the draft, with Codex’s words; no thread recorded → the draft at once', () => {
    const root = fixtureRepo();
    codexSession(root);
    const failed = recoverTasks(root, { task: 'T-002', deps: { codexRunner: () => ({ code: 1, stdout: '', stderr: 'ERROR: thread not found\n', timedOut: false, answer: null }), draft: fakeDraft } });
    expect(failed[0].action).toBe('drafted');
    expect(failed[0].detail).toMatch(/^возобновление разговора Codex сессии 1a2b3c4d: Codex вышел с кодом 1 \(thread not found\); создан черновик D-/);
    const root2 = fixtureRepo();
    codexSession(root2, false);
    const asked: string[] = [];
    const none = recoverTasks(root2, { task: 'T-002', deps: { codexRunner: (o) => (asked.push(o.thread), { code: 0, stdout: '', stderr: '', timedOut: false, answer: null }), draft: fakeDraft } });
    expect(asked).toEqual([]);
    expect(none[0].detail).toMatch(/^сессия 1a2b3c4d шла на Codex, а её разговора Codex не записано — возобновлять нечего; создан черновик/);
  });
});

describe('recover a session on Antigravity (T-253)', () => {
  const conv = 'dddddddd-0000-4000-8000-000000500083';
  function agySession(root: string, withConversation = true): void {
    const now = nowIso();
    writeSession(root, { session_id: SID, task: 'T-002', state: 'ended', started: now, updated: now, ended: now, cwd: root, agent: 'antigravity', agy_model: 'gemini-4-neon', agy_effort: 'high', ...(withConversation ? { agy_session: conv } : {}) });
  }

  it('its conversation goes on with agy -p on the model and level it ran with and writes the record; Claude is not asked', () => {
    const root = fixtureRepo();
    agySession(root);
    const seen: AgyResumeOptions[] = [];
    const agyRunner: AgyResumeRunner = (o) => {
      seen.push(o);
      makeRecord(root, { id: 'D-2026-10-21-T002', task: 'T-002', status: 'accepted' });
      return { code: 0, stdout: '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}\n', stderr: '', timedOut: false };
    };
    const claude: ClaudeRunner = () => {
      throw new Error('claude asked');
    };
    const items = recoverTasks(root, { task: 'T-002', deps: { runner: claude, agyRunner, draft: fakeDraft, validate: okSelf } });
    expect(items[0]).toMatchObject({ action: 'resumed', record: 'D-2026-10-21-T002', session: SID });
    expect(items[0].detail).toBe('разговор Antigravity сессии 1a2b3c4d возобновлён, запись D-2026-10-21-T002 «Запись D-2026-10-21-T002»; проверка: нарушений нет');
    expect(seen[0]).toMatchObject({ cwd: root, conversation: conv, model: 'gemini-4-neon', effort: 'high', timeoutMs: 600_000, prompt: agyResumePrompt('T-002') });
  });

  it('agy failed (exit 0 with an ERROR result too) → the draft with agy’s words; no conversation recorded → the draft at once', () => {
    const root = fixtureRepo();
    agySession(root);
    const quota = recoverTasks(root, { task: 'T-002', deps: { agyRunner: () => ({ code: 0, stdout: '{"event":"result","result":{"status":"ERROR","error":"You have exhausted your quota on this model."}}\n', stderr: '', timedOut: false }), draft: fakeDraft } });
    expect(quota[0].action).toBe('drafted');
    expect(quota[0].detail).toMatch(/^возобновление разговора Antigravity сессии 1a2b3c4d: agy вернул ошибку \(You have exhausted your quota on this model\.\); создан черновик D-/);
    const root1 = fixtureRepo();
    agySession(root1);
    const exit = recoverTasks(root1, { task: 'T-002', deps: { agyRunner: () => ({ code: 1, stdout: '', stderr: 'error: conversation not found\n', timedOut: false }), draft: fakeDraft } });
    expect(exit[0].detail).toMatch(/^возобновление разговора Antigravity сессии 1a2b3c4d: agy вышел с кодом 1 \(conversation not found\); создан черновик/);
    const root2 = fixtureRepo();
    agySession(root2, false);
    const asked: string[] = [];
    const none = recoverTasks(root2, { task: 'T-002', deps: { agyRunner: (o) => (asked.push(o.conversation), { code: 0, stdout: '', stderr: '', timedOut: false }), draft: fakeDraft } });
    expect(asked).toEqual([]);
    expect(none[0].detail).toMatch(/^сессия 1a2b3c4d шла на Antigravity, а её разговора Antigravity не записано — возобновлять нечего; создан черновик/);
  });
});
