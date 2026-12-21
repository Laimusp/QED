/**
 * `qed hook agents` — the command of `subagentStatusLine` in the settings of the board's sessions (SPEC §«Сессии, обработчики, живое состояние»): from
 * Claude Code's JSON (fixtures/hooks/subagent-status.json, Claude Code 2.1.310) to `POST /hook/agents`, never a word.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selfCommand } from '../shared/self.js';
import { agentsIngest, runAgents } from './agents.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(here, '../../fixtures/hooks/subagent-status.json'), 'utf8');
const SAMPLE_SID = 'dddddddd-0000-4000-8000-000000500072';
const PTY = '9e9e9e9e-0000-4000-8000-000000000046';

// The tests may run inside a QED task session: its QED_ variables must not leak into the commands spawned here.
for (const k of Object.keys(process.env)) if (k.startsWith('QED_')) delete process.env[k];

/** The sample with `n` rows (copies of its one agent). */
function withRows(n: number): string {
  const j = JSON.parse(SAMPLE) as { tasks: Array<Record<string, unknown>> };
  j.tasks = Array.from({ length: n }, (_, i) => ({ ...j.tasks[0], id: `a${i}` }));
  return JSON.stringify(j);
}

/** Collects the bodies of POST /hook/agents on a free port while `fn` runs. */
async function withServer(fn: (port: number) => Promise<void>): Promise<Array<{ url: string; body: unknown }>> {
  const got: Array<{ url: string; body: unknown }> = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ url: req.url ?? '', body: JSON.parse(b) });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn((server.address() as net.AddressInfo).port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  return got;
}

describe('agentsIngest: Claude Code’s JSON → the body for the server', () => {
  it('the rows of the panel, running subagents, Claude Code’s id and the pty’s QED_SESSION', () => {
    expect(agentsIngest(SAMPLE, { QED_SESSION: PTY })).toEqual({ rows: 1, running: 1, session_id: SAMPLE_SID, qed_session: PTY });
    expect(agentsIngest(withRows(3), {})).toEqual({ rows: 3, running: 3, session_id: SAMPLE_SID });
    expect(agentsIngest('\u{FEFF}' + SAMPLE, {})!.rows).toBe(1);
    // completed rows and shell/monitor tasks count toward terminal rows, not running LLM subagents (T-273)
    const mixed = JSON.stringify({
      session_id: SAMPLE_SID,
      tasks: [
        { id: '1', type: 'local_agent', status: 'running' },
        { id: '2', type: 'local_agent', status: 'completed' },
        { id: '3', type: 'local_bash', status: 'running' },
        { id: '4', type: 'monitor', status: 'running' },
        { id: '5', type: 'in_process_teammate', status: 'running' },
      ],
    });
    expect(agentsIngest(mixed, {})).toEqual({ rows: 5, running: 2, session_id: SAMPLE_SID });
  });

  it('no list (a format this version does not know) → 0 rows; entries that are not objects do not count', () => {
    expect(agentsIngest(JSON.stringify({ session_id: 'abc' }), {})).toEqual({ rows: 0, running: 0, session_id: 'abc' });
    expect(agentsIngest(JSON.stringify({ session_id: 'abc', tasks: [{}, null, 3, 'x', {}] }), {})!.rows).toBe(2);
  });

  it('nothing to tell: not JSON, not an object, no id at all, a run QED spawned itself', () => {
    for (const text of ['', 'не json', '[]', '5', JSON.stringify({ tasks: [{}] })]) expect(agentsIngest(text, {}), text).toBeNull();
    expect(agentsIngest(SAMPLE, { QED_HOOK_SKIP: '1', QED_SESSION: PTY })).toBeNull();
    // the pty's id alone is enough
    expect(agentsIngest(JSON.stringify({ tasks: [{}] }), { QED_SESSION: PTY })).toEqual({ rows: 1, running: 1, qed_session: PTY });
  });
});

describe('runAgents → POST /hook/agents', () => {
  it('posts once to /hook/agents when QED_PORT is set', async () => {
    const got = await withServer(async (port) => {
      await runAgents(withRows(2), { QED_PORT: String(port), QED_SESSION: PTY });
    });
    expect(got).toEqual([{ url: '/hook/agents', body: { rows: 2, running: 2, session_id: SAMPLE_SID, qed_session: PTY } }]);
  });

  it('no QED_PORT, a dead port, a bad stdin — no post, no throw', async () => {
    await expect(runAgents(SAMPLE, {})).resolves.toBeUndefined();
    const dead = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    await expect(runAgents(SAMPLE, { QED_PORT: String(dead) })).resolves.toBeUndefined();
    const got = await withServer(async (port) => {
      await runAgents('{oops', { QED_PORT: String(port) });
    });
    expect(got).toEqual([]);
  });
});

describe('qed hook agents via the real CLI', () => {
  it('prints nothing (the panel keeps Claude Code’s rows), posts and exits promptly', async () => {
    let out = '';
    let err = '';
    let code: number | null = null;
    let ms = 0;
    const got = await withServer(async (port) => {
      const [cmd, ...pre] = selfCommand();
      const t0 = Date.now();
      const child = spawn(cmd, [...pre, 'hook', 'agents'], {
        env: { ...process.env, QED_PORT: String(port), QED_SESSION: PTY },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
      child.stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
      child.stdin.end(SAMPLE);
      code = await new Promise<number | null>((r) => child.on('close', r));
      ms = Date.now() - t0;
    });
    console.log(`[timing] qed hook agents via the CLI: ${ms} ms`);
    expect({ code, out, err }).toEqual({ code: 0, out: '', err: '' });
    expect(got).toEqual([{ url: '/hook/agents', body: { rows: 1, running: 1, session_id: SAMPLE_SID, qed_session: PTY } }]);
    expect(ms).toBeLessThan(5000);
  });

  it('a stdin that never closes: the command still exits, silent, with what came', async () => {
    let out = '';
    let code: number | null = null;
    const got = await withServer(async (port) => {
      const [cmd, ...pre] = selfCommand();
      const child = spawn(cmd, [...pre, 'hook', 'agents'], {
        env: { ...process.env, QED_PORT: String(port), QED_SESSION: PTY },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
      child.stdin.write(SAMPLE); // no end()
      const closed = new Promise<number | null>((r) => child.on('close', r));
      const timer = setTimeout(() => child.kill(), 15_000);
      code = await closed;
      clearTimeout(timer);
    });
    expect(code).toBe(0);
    expect(out).toBe('');
    expect(got).toHaveLength(1);
  });
});
