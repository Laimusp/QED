import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { AgyClient } from './client.js';
import { AgyHost, classifyAgyStartupFailure, hostTokenHash, journalCopy, readSpec, tuiModelArgs, type AgyHostOptions, type AgyHostSpec, type AgyHostStartStatus } from './host.js';
import { AGY_APP_DATA_DIR } from '../../shared/agypaths.js';
import { AGY_LS_TOKEN_ENV } from './ls.js';
import { CONVERSATION_BUSY, parseEntries, type AgyEntry } from './journal.js';

const FAKE = path.resolve(__dirname, '../../../fixtures/helpers/fake-agy-acp.mjs');
const TEST_TOKEN = 'a'.repeat(64);

const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('qed agy-host', () => {
  const dirs: string[] = [];
  const hosts: AgyHost[] = [];
  const clients: AgyClient[] = [];
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    const gone = hosts.splice(0).map((h) => {
      h.stop(0);
      return h.exited();
    });
    // agy must be gone before its folder goes (Windows: a file it holds cannot be removed)
    await Promise.all(gone);
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function start(opts: { tuiMs?: string; hostOpts?: AgyHostOptions; readOnly?: boolean; readAutoExec?: boolean; fullAccess?: boolean } = {}): Promise<{ host: AgyHost; spec: AgyHostSpec; dir: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyhost-'));
    dirs.push(dir);
    process.env.FAKE_AGY_STATE = path.join(dir, 'state');
    const spec: AgyHostSpec = {
      port: 0,
      token: TEST_TOKEN,
      journal: path.join(dir, 'j.jsonl'),
      log: path.join(dir, 'agy.log'),
      cwd: dir,
      acp: { file: process.execPath, args: [FAKE, 'acp'] },
      tui: { file: process.execPath, args: [FAKE], env: { FAKE_AGY_TUI_MS: opts.tuiMs ?? '50' } },
      fullAccess: opts.fullAccess,
      ...(opts.readOnly ? { readOnly: true } : {}),
      ...(opts.readOnly && opts.readAutoExec ? { readAutoExec: true } : {}),
    };
    const host = new AgyHost(spec, { isTuiBusy: async () => false, tuiPollMs: 20, ...opts.hostOpts });
    hosts.push(host);
    void host.run();
    await until(() => host.port > 0);
    spec.port = host.port;
    return { host, spec, dir };
  }

  async function connect(spec: AgyHostSpec, since = 0): Promise<{ c: AgyClient; seen: AgyEntry[] }> {
    let c: AgyClient | null = null;
    for (let i = 0; i < 100 && !c; i++) {
      try {
        c = await AgyClient.connect(`ws://127.0.0.1:${spec.port}`, spec.token, 2_000);
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!c) throw new Error('нет связи');
    clients.push(c);
    const seen: AgyEntry[] = [];
    c.on('entry', (e) => seen.push(e));
    await c.attach(since);
    return { c, seen };
  }

  it.each([false, true])('relays ACP, journals decisions and grants elevated access only when fullAccess=%s', async fullAccess => {
    const { spec } = await start({ fullAccess });
    const answer = fullAccess ? 'allow' : 'deny';
    const { c, seen } = await connect(spec);
    await c.request('initialize', { protocolVersion: 1 });
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    expect(s.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const r = await c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'perm: go' }] });
    expect(r.stopReason).toBe('end_turn');
    await until(() => seen.some((e) => JSON.stringify(e.m).includes('permission:' + answer)));
    const journal = parseEntries(fs.readFileSync(spec.journal, 'utf8')).entries;
    expect(journal.map((e) => e.s)).toEqual(journal.map((_, i) => i + 1));
    expect(journal.some((e) => e.d === 'h' && JSON.stringify(e.m).includes('"optionId":"' + answer + '"'))).toBe(true);
    expect(journal.some((e) => e.d === 'c' && e.m.method === 'session/prompt')).toBe(true);
  });

  it('a server connecting again gets the lines after what it saw, then the live ones', async () => {
    const { spec } = await start();
    const first = await connect(spec);
    await first.c.request('initialize', {});
    const s = await first.c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    await first.c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    const seenBefore = Math.max(...first.seen.map((e) => e.s));
    first.c.close();
    const again = await connect(spec, 2);
    expect(again.seen[0].s).toBe(3);
    expect(Math.max(...again.seen.map((e) => e.s))).toBeGreaterThanOrEqual(seenBefore);
    await again.c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'more' }] });
    await until(() => again.seen.some((e) => JSON.stringify(e.m).includes('ok: more')));
  });

  it('other host processes refuse a busy journal or known conversation before launching ACP', async () => {
    const { host, spec, dir } = await start();
    const { c, seen } = await connect(spec);
    await c.request('initialize', {});
    const { sessionId } = await c.request<{ sessionId: string }>('session/new', { cwd: dir });
    await until(() => seen.some((e) => e.m.method === 'session/update'));
    const original = fs.readFileSync(spec.journal, 'utf8');
    const marker = path.join(dir, 'second-acp');
    const launch = { file: process.execPath, args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] };
    const other = path.join(dir, 'other.jsonl');
    const file = path.join(dir, 'second.json');
    const root = path.resolve(__dirname, '../../..');
    const attempt = (journal: string, conversation?: string) => {
      fs.writeFileSync(file, JSON.stringify({ ...spec, acp: launch, journal, conversation }));
      return promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'agy-host', '--spec', file],
        { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 20_000 });
    };
    await expect(attempt(spec.journal)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('журнал Antigravity уже открыт') });
    await expect(attempt(other, sessionId)).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('разговор Antigravity уже открыт') });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(other)).toBe(false);
    expect(fs.readFileSync(spec.journal, 'utf8')).toBe(original);
    c.close();
    host.stop(0);
    await host.exited();
    await attempt(other, sessionId);
    expect(fs.existsSync(marker)).toBe(true);
  }, 60_000);

  it('refuses load and resume on other journals while the owner holds the conversation in its terminal', async () => {
    const owner = await start({ tuiMs: '60000' });
    const first = await connect(owner.spec);
    await first.c.request('initialize', {});
    const params = await first.c.request<{ sessionId: string }>('session/new', { cwd: owner.dir });
    const opened = owner.host.openTui();
    await until(() => owner.host.tuiOpen);
    const other = await start();
    const { c } = await connect(other.spec);
    await c.request('initialize', {});
    for (const method of ['session/load', 'session/resume'])
      await expect(c.request(method, params)).rejects.toMatchObject({ code: CONVERSATION_BUSY });
    const { entries } = parseEntries(fs.readFileSync(other.spec.journal, 'utf8'));
    expect(entries.filter((e) => e.d === 'c' && ['session/load', 'session/resume'].includes(String(e.m.method)))).toEqual([]);
    owner.host.stop(0);
    await opened;
  });

  it('the terminal takes the conversation by turns: a prompt during open TUI closes TUI, reloads history, restores model, and delivers', async () => {
    const { host, spec } = await start({ tuiMs: '60000' });
    const { c, seen } = await connect(spec);
    await c.request('initialize', {});
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    await c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
    await c.request('session/set_model', { sessionId: s.sessionId, modelId: 'gemini-3.8-flash-low' });
    expect(host.tuiProblem()).toBeNull();
    const opened = host.openTui();
    await until(() => host.tuiOpen);
    // a message while the terminal is open: the host closes the terminal itself, reloads the conversation, then sends it
    const fromChat = c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'right away' }] });
    await opened;
    expect(host.tuiOpen).toBe(false);
    expect((await fromChat).stopReason).toBe('end_turn');
    const at = (pred: (e: AgyEntry) => boolean) => seen.findIndex(pred);
    await until(() => seen.some((e) => e.d === 'e' && e.m.ev === 'tui-ready' && e.m.ok === true));
    expect(at((e) => e.d === 'c' && JSON.stringify(e.m).includes('right away'))).toBeGreaterThan(at((e) => e.d === 'h' && e.m.method === 'session/load'));
    const loadId = () => seen.find((e) => e.d === 'h' && e.m.method === 'session/load')?.m.id;
    await until(() => loadId() !== undefined && seen.some((e) => e.d === 'a' && e.m.id === loadId() && e.m.result !== undefined) && seen.some((e) => e.d === 'h' && e.m.method === 'session/set_model'));
    const methods = seen.filter((e) => e.d === 'h' && typeof e.m.method === 'string').map((e) => e.m.method);
    // a new agy after the terminal: the old one kept the conversation in memory (live 22.11)
    expect(methods).toEqual(['session/close', 'initialize', 'session/load', 'session/set_model']);
    expect(seen.filter((e) => e.d === 'e' && e.m.ev === 'start')).toHaveLength(2);
    expect(seen.filter((e) => e.d === 'e' && e.m.ev === 'tui').map((e) => e.m.open)).toEqual([true, false]);
    // the history came back with the load (before its answer): the prompt of before replayed
    expect(seen.some((e) => e.d === 'a' && JSON.stringify(e.m).includes('user_message_chunk') && JSON.stringify(e.m).includes('hello'))).toBe(true);
    // the chat writes again
    await c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'after' }] });
  });

  it('a model change and a prompt sent together while the terminal is open run in order after the terminal closes (T-258)', async () => {
    const { host, spec } = await start({ tuiMs: '60000' });
    const { c, seen } = await connect(spec);
    await c.request('initialize', {});
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    const opened = host.openTui();
    await until(() => host.tuiOpen);
    const setModel = c.request('session/set_model', { sessionId: s.sessionId, modelId: 'gemini-3.8-flash-low' });
    const prompt = c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'with model' }] });
    await opened;
    await setModel;
    expect((await prompt).stopReason).toBe('end_turn');
    const at = (pred: (e: AgyEntry) => boolean) => seen.findIndex(pred);
    const loadAt = at((e) => e.d === 'h' && e.m.method === 'session/load');
    const setAt = at((e) => e.d === 'c' && e.m.method === 'session/set_model');
    const promptAt = at((e) => e.d === 'c' && JSON.stringify(e.m).includes('with model'));
    expect(setAt).toBeGreaterThan(loadAt);
    expect(promptAt).toBeGreaterThan(setAt);
  });

  it('T-259: close-tui waits while a TUI turn is running, and switching back to terminal cancels pending close', async () => {
    let busy = true;
    let polls = 0;
    const { host, spec } = await start({
      tuiMs: '60000',
      hostOpts: {
        tuiPollMs: 30,
        isTuiBusy: async () => {
          polls++;
          return busy;
        },
      },
    });
    const { c } = await connect(spec);
    await c.request('initialize', {});
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    c.openTerminal();
    await until(() => host.tuiOpen);
    // user leaves terminal while TUI turn runs → TUI stays open
    c.closeTerminal();
    await until(() => polls >= 2);
    expect(host.tuiOpen).toBe(true);
    // user switches back to terminal → pending close is cancelled even when turn finishes
    c.openTerminal();
    // let the WS `{ qed: 'tui' }` frame reach the host before marking TUI idle
    await new Promise((r) => setTimeout(r, 80));
    const pollsAfterCancel = polls;
    busy = false;
    await new Promise((r) => setTimeout(r, 120));
    expect(polls).toBe(pollsAfterCancel);
    expect(host.tuiOpen).toBe(true);
    // now a message from chat closes the idle TUI and delivers
    const res = await c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'after tui' }] });
    expect(res.stopReason).toBe('end_turn');
    expect(host.tuiOpen).toBe(false);
  });

  it('leaving immediately after Enter holds an accepted input through submission and an unavailable language server', async () => {
    let status: boolean | null = false;
    let polls = 0;
    const { host, spec, dir } = await start({
      tuiMs: '60000',
      hostOpts: { isTuiBusy: async () => { polls++; return status; } },
    });
    const { c, seen } = await connect(spec);
    const { sessionId } = await c.request<{ sessionId: string }>('session/new', { cwd: dir });
    c.openTerminal();
    await until(() => host.tuiOpen);
    const log = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.tui'))!);
    fs.appendFileSync(log, 'I1123 19:37:05.123456     128 input_loop.go:104] HandleUserInput called with text: вопрос\n');
    c.closeTerminal();
    await until(() => polls >= 4);
    expect(host.tuiOpen).toBe(true);
    status = null;
    fs.appendFileSync(log, 'I1123 19:37:10.123456     128 latency_breakdown.go:168] SEND_USER_CASCADE_MESSAGE_LATENCY status:OK\n');
    const now = polls;
    await until(() => polls >= now + 3);
    expect(host.tuiOpen).toBe(true);
    status = false;
    await until(() => seen.some((e) => e.m.ev === 'tui-ready' && e.m.ok === true));
    expect(fs.existsSync(log)).toBe(false);
    expect(host.sessionId).toBe(sessionId);
    expect(seen.filter((e) => e.m.ev === 'tui').map((e) => e.m.open)).toEqual([true, false]);
  });

  it('a manual exit stays closed and a quick return cancels an opening before the native process takes ownership', async () => {
    const { host, spec, dir } = await start();
    const { c, seen } = await connect(spec);
    await c.request('session/new', { cwd: dir });
    c.openTerminal();
    c.closeTerminal();
    await until(() => seen.some((e) => e.m.ev === 'tui-ready'));
    expect(seen.filter((e) => e.m.ev === 'tui')).toEqual([]);
    expect(seen.filter((e) => e.m.ev === 'start')).toHaveLength(1);
    c.openTerminal();
    await until(() => seen.filter((e) => e.m.ev === 'tui-ready').length === 2);
    await c.request('session/list', {});
    expect(host.tuiOpen).toBe(false);
    expect(seen.filter((e) => e.m.ev === 'tui').map((e) => e.m.open)).toEqual([true, false]);
    expect(seen.filter((e) => e.m.method === 'session/close')).toHaveLength(2);
  });

  it('a failed reload refuses the queued prompt and retries the original conversation on the next send', async () => {
    const { host, spec, dir } = await start({ tuiMs: '60000' });
    const { c, seen } = await connect(spec);
    const { sessionId } = await c.request<{ sessionId: string }>('session/new', { cwd: dir });
    c.openTerminal();
    await until(() => host.tuiOpen);
    const state = path.join(dir, 'state', sessionId + '.json');
    const saved = fs.readFileSync(state);
    fs.unlinkSync(state);
    const prompt = { sessionId, prompt: [{ type: 'text', text: 'ещё раз' }] };
    await expect(c.request('session/prompt', prompt)).rejects.toThrow(/not found/);
    expect(seen.some((e) => e.d === 'c' && e.m.method === 'session/prompt')).toBe(false);
    fs.writeFileSync(state, saved);
    await expect(c.request('session/prompt', prompt)).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(seen.filter((e) => e.d === 'c' && e.m.method === 'session/prompt')).toHaveLength(1);
    expect(seen.filter((e) => e.m.ev === 'tui-ready').map((e) => e.m.ok)).toEqual([false, true]);
  });

  it('the terminal does not open while a turn runs', async () => {
    const { host, spec } = await start();
    const { c } = await connect(spec);
    await c.request('initialize', {});
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    void c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'slow: wait' }] }).catch(() => undefined);
    await until(() => host.busy());
    expect(host.tuiProblem()).toMatch(/работает/);
    c.notify('session/cancel', { sessionId: s.sessionId });
    await until(() => !host.busy());
  });

  it('the terminal’s model: the family and its level', () => {
    expect(tuiModelArgs({ id: 'gemini-3.8-flash-low', family: '', level: '' })).toEqual(['--model', 'gemini-3.8-flash', '--effort', 'low']);
    expect(tuiModelArgs({ id: 'gpt-oss-120b', family: '', level: '' })).toEqual(['--model', 'gpt-oss-120b']);
    expect(tuiModelArgs({ id: '', family: 'gemini-4-neon', level: 'xhigh' })).toEqual(['--model', 'gemini-4-neon', '--effort', 'xhigh']);
  });

  it('journalCopy leaves the data of pictures out and redacts authenticate _meta.apiKey (T-303)', () => {
    const m = { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { prompt: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }] } };
    expect(journalCopy(m)).toEqual({ ...m, params: { prompt: [{ type: 'text', text: 'a' }, { type: 'image', mimeType: 'image/png', data: '', bytes: 3 }] } });
    const auth = { jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'gemini-api-key', _meta: { apiKey: 'bridge-secret-123', other: 1 } } };
    const copy = journalCopy(auth);
    expect(JSON.stringify(copy)).not.toContain('bridge-secret-123');
    expect(copy).toEqual({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'gemini-api-key', _meta: { apiKey: '[redacted]', other: 1 } } });
  });

  it('T-279 K2: rejects missing/wrong token (401) and any Origin header (403) without dropping active client; readSpec requires token', async () => {
    const { spec, dir } = await start();
    const { c } = await connect(spec);
    let closed = false;
    c.on('close', () => {
      closed = true;
    });
    await c.request('initialize', { protocolVersion: 1 });
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });

    const attempt = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${spec.port}`, { headers });
        ws.once('open', () => {
          ws.close();
          resolve(200);
        });
        ws.once('unexpected-response', (_req, res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        ws.once('error', (e) => {
          if (!/Unexpected server response/.test(e.message)) reject(e);
        });
      });

    expect(await attempt({})).toBe(401);
    expect(await attempt({ Authorization: `Bearer ${'b'.repeat(64)}` })).toBe(401);
    expect(await attempt({ Authorization: `Bearer ${spec.token}`, Origin: 'http://evil.example' })).toBe(403);
    expect(await attempt({ Authorization: `Bearer ${spec.token}`, Origin: 'null' })).toBe(403);

    // An authenticated probe that does NOT send `attach` must not disconnect the active client either
    const probe = await AgyClient.connect(`ws://127.0.0.1:${spec.port}`, spec.token, 2_000);
    probe.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(closed).toBe(false);
    expect(c.isOpen()).toBe(true);
    const r = await c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'still alive' }] });
    expect(r.stopReason).toBe('end_turn');

    const badSpec = path.join(dir, 'no-token.json');
    const { token: _gone, ...withoutToken } = spec;
    fs.writeFileSync(badSpec, JSON.stringify(withoutToken));
    expect(() => readSpec(badSpec)).toThrow(/нет токена/);
  });

  it('T-279 H1 / T-306 / T-349: readOnly host allows safe reads & full-policy read-only git commands via allow_once, denies shell in safe mode and mutating/unknown commands via reject_once', async () => {
    const { spec } = await start({ readOnly: true, readAutoExec: true });
    const { c, seen } = await connect(spec);
    await c.request('initialize', { protocolVersion: 1 });
    const s = await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    // Unknown run_command without CommandLine fails closed
    const r = await c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'perm: go' }] });
    expect(r.stopReason).toBe('end_turn');
    await until(() => seen.some((e) => JSON.stringify(e.m).includes('permission:deny')));
    expect(seen.some((e) => JSON.stringify(e.m).includes('permission:allow'))).toBe(false);

    // Safe read_file tool is allowed with allow_once (never allow_always)
    seen.length = 0;
    await c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'perm: read' }] });
    await until(() => seen.some((e) => JSON.stringify(e.m).includes('permission:allow_once')));
    expect(seen.some((e) => JSON.stringify(e.m).includes('permission:allow_always'))).toBe(false);

    // Safe read-only git command is allowed with allow_once when readAutoExec is enabled (owner policy = full)
    seen.length = 0;
    await c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'perm: git' }] });
    await until(() => seen.some((e) => JSON.stringify(e.m).includes('permission:allow_once')));

    // Last-resort ACP denial if a mutating command reaches the host despite PreToolUse.
    seen.length = 0;
    await c.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'perm: write' }] });
    await until(() => seen.some((e) => JSON.stringify(e.m).includes('permission:reject_once')));
    expect(seen.some((e) => JSON.stringify(e.m).includes('permission:reject_always'))).toBe(false);

    // Safe mode (readOnly without readAutoExec): verified read_file passes, but allowlisted shell command is refused
    const safe = await start({ readOnly: true });
    const safeConn = await connect(safe.spec);
    await safeConn.c.request('initialize', { protocolVersion: 1 });
    const safeSess = await safeConn.c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    safeConn.seen.length = 0;
    await safeConn.c.request('session/prompt', { sessionId: safeSess.sessionId, prompt: [{ type: 'text', text: 'perm: read' }] });
    await until(() => safeConn.seen.some((e) => JSON.stringify(e.m).includes('permission:allow_once')));
    safeConn.seen.length = 0;
    await safeConn.c.request('session/prompt', { sessionId: safeSess.sessionId, prompt: [{ type: 'text', text: 'perm: git' }] });
    await until(() => safeConn.seen.some((e) => JSON.stringify(e.m).includes('permission:reject_once')));
  });

  it('T-326 (В8): writeNote reports ok: false and skips WS broadcast when journal append fails (ENOSPC)', async () => {
    const { spec } = await start();
    const { c, seen } = await connect(spec);
    await c.request('initialize', { protocolVersion: 1 });
    await c.request<{ sessionId: string }>('session/new', { cwd: '.', mcpServers: [] });
    const failingNote = 'важная заметка о файле';
    const recoveredNote = 'заметка после восстановления';

    const origAppend = fs.appendFileSync.bind(fs);
    const spy = vi.spyOn(fs, 'appendFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) => {
      const payload = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      if (typeof file === 'string' && path.resolve(file) === path.resolve(spec.journal) && payload.includes(failingNote)) {
        const err = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        throw err;
      }
      return origAppend(file, data, options);
    }) as typeof fs.appendFileSync);
    try {
      const ack = await c.writeNote(failingNote, { keep: true });
      expect(ack.ok).toBe(false);
      expect(ack.error).toContain('ENOSPC');
    } finally {
      spy.mockRestore();
    }

    // Once disk space recovers, a control note succeeds, persists to disk and is broadcast over WS;
    // arriving after the failed note on the same ordered WS stream proves the failed one was never sent.
    const okAck = await c.writeNote(recoveredNote, { keep: true });
    expect(okAck).toEqual({ ok: true });
    await until(() => seen.some((e) => e.d === 'e' && e.m.ev === 'note' && e.m.text === recoveredNote));
    expect(seen.some((e) => e.d === 'e' && e.m.ev === 'note' && e.m.text === failingNote)).toBe(false);
    const disk = fs.readFileSync(spec.journal, 'utf8');
    expect(disk).not.toContain(failingNote);
    expect(disk).toContain(recoveredNote);
  });

  it('T-360: binds port 0 directly on 127.0.0.1 across parallel hosts and publishes token-bound portFile', async () => {
    const launched = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qed-agyhost-dyn-${n}-`));
        dirs.push(dir);
        const token = String(n).repeat(64);
        const portFile = path.join(dir, 'host.port.json');
        const spec: AgyHostSpec = {
          port: 0,
          portFile,
          token,
          journal: path.join(dir, 'j.jsonl'),
          log: path.join(dir, 'agy.log'),
          cwd: dir,
          acp: { file: process.execPath, args: [FAKE, 'acp'] },
          tui: null,
        };
        const host = new AgyHost(spec);
        hosts.push(host);
        void host.run();
        await until(() => fs.existsSync(portFile));
        const published = JSON.parse(fs.readFileSync(portFile, 'utf8')) as { port: number; tokenHash: string };
        expect(published.port).toBeGreaterThan(0);
        expect(published.port).toBe(host.port);
        expect(published.tokenHash).toBe(hostTokenHash(token));
        const { c } = await connect({ ...spec, port: published.port });
        await c.request('initialize', { protocolVersion: 1 });
        const s = await c.request<{ sessionId: string }>('session/new', { cwd: dir, mcpServers: [] });
        const r = await c.request<{ stopReason: string }>('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: `dyn ${n}` }] });
        expect(r.stopReason).toBe('end_turn');
        return published.port;
      }),
    );
    expect(new Set(launched).size).toBe(3);
  });

  it('T-415: classifyAgyStartupFailure distinguishes timeout, auth, proxy, blocked and leaks no OAuth URL or raw stderr', () => {
    const oauthLeak = 'https://accounts.google.com/o/oauth2/auth?client_id=secret123&state=xyz999';
    const timeoutThenPrompt = classifyAgyStartupFailure(
      `Post "https://oauth2.googleapis.com/token": context deadline exceeded\nPlease visit ${oauthLeak}\nEnter the authorization code:`,
    );
    expect(timeoutThenPrompt.code).toBe('network-timeout');
    expect(timeoutThenPrompt.retryable).toBe(true);
    expect(timeoutThenPrompt.message).not.toContain('accounts.google.com');
    expect(timeoutThenPrompt.message).not.toContain('secret123');
    expect(timeoutThenPrompt.message).not.toContain('context deadline exceeded');

    const pureAuth = classifyAgyStartupFailure(`Please visit ${oauthLeak}\nEnter the authorization code:`);
    expect(pureAuth.code).toBe('auth');
    expect(pureAuth.retryable).toBe(false);
    expect(pureAuth.message).not.toContain('accounts.google.com');
    expect(pureAuth.message).not.toContain('xyz999');

    expect(classifyAgyStartupFailure('proxyconnect tcp: dial tcp 127.0.0.1:17810: connection refused').code).toBe('proxy');
    expect(classifyAgyStartupFailure('dial tcp 127.0.0.1:504: connection refused').code).toBe('proxy');
    expect(classifyAgyStartupFailure('pid=504 invalid_grant')).toMatchObject({ code: 'auth', retryable: false });
    expect(classifyAgyStartupFailure('HTTP 504 Gateway Timeout')).toMatchObject({ code: 'network-timeout', retryable: true });
    expect(classifyAgyStartupFailure('HTTP/1.1 504')).toMatchObject({ code: 'network-timeout', retryable: true });
    expect(classifyAgyStartupFailure('request failed status:504')).toMatchObject({ code: 'network-timeout', retryable: true });
    expect(classifyAgyStartupFailure('request failed with status 504')).toMatchObject({ code: 'network-timeout', retryable: true });
    expect(classifyAgyStartupFailure('upstream error code 504')).toMatchObject({ code: 'network-timeout', retryable: true });
    expect(classifyAgyStartupFailure('Переходник Antigravity не дождался ответа вовремя')).toMatchObject({
      code: 'network-timeout',
      retryable: true,
    });
    expect(classifyAgyStartupFailure('UNSUPPORTED_LOCATION').code).toBe('blocked');
    expect(classifyAgyStartupFailure('eligibility check failed').code).toBe('eligibility');
    expect(classifyAgyStartupFailure('', { timedOut: true }).code).toBe('startup-timeout');
    expect(classifyAgyStartupFailure('mystery crash').code).toBe('exit');
  });

  it('T-415: agy server run closes stdin, retries once on definite network timeout, stops without retry on auth prompt and leaks no OAuth URL', async () => {
    const prevLsToken = process.env[AGY_LS_TOKEN_ENV];
    process.env[AGY_LS_TOKEN_ENV] = 'tok-t415-host';
    try {
      // 1) Attempt 1 gets immediate stdin EOF + prints context deadline exceeded & OAuth prompt -> retries once and succeeds on attempt 2
      const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyhost-t415-retry-'));
      dirs.push(dir1);
      const daemon1 = path.join(dir1, '.gemini', AGY_APP_DATA_DIR, 'daemon');
      fs.mkdirSync(daemon1, { recursive: true });
      const countFile1 = path.join(dir1, 'attempts.txt');
      const stdinCheckFile = path.join(dir1, 'stdin.txt');
      const retryScript = `
        const fs = require('node:fs');
        const n = (fs.existsSync(${JSON.stringify(countFile1)}) ? Number(fs.readFileSync(${JSON.stringify(countFile1)}, 'utf8')) : 0) + 1;
        fs.writeFileSync(${JSON.stringify(countFile1)}, String(n));
        let eof = false;
        process.stdin.resume();
        process.stdin.on('end', () => {
          eof = true;
          fs.writeFileSync(${JSON.stringify(stdinCheckFile)}, 'eof');
          if (n === 1) {
            process.stderr.write('Post "https://oauth2.googleapis.com/token": context deadline exceeded\\n');
            process.stderr.write('Please visit https://accounts.google.com/o/oauth2/auth?state=secret1\\nEnter the authorization code:\\n');
            process.exit(1);
          }
          fs.writeFileSync(${JSON.stringify(path.join(daemon1, 'cli-server.json'))}, JSON.stringify({ pid: process.pid, port: 44555, csrfToken: process.env.${AGY_LS_TOKEN_ENV} }));
          setInterval(() => {}, 60000);
        });
        setTimeout(() => { if (!eof) process.exit(99); }, 5000);
      `;
      const status1 = path.join(dir1, 'host.status.json');
      const port1 = path.join(dir1, 'host.port.json');
      const host1 = new AgyHost({
        port: 0,
        portFile: port1,
        statusFile: status1,
        token: TEST_TOKEN,
        journal: path.join(dir1, 'j.jsonl'),
        log: path.join(dir1, 'agy.log'),
        cwd: dir1,
        acp: { file: process.execPath, args: ['--invalid'] },
        server: { home: dir1, args: ['-e', retryScript], provider: false, readyTimeoutMs: 5_000, startBudgetMs: 10_000, startRetries: 1 },
        tui: { file: process.execPath, args: ['-e', ''], env: {} },
      });
      hosts.push(host1);
      void host1.run();
      await until(() => fs.existsSync(port1) && host1.port > 0, 10_000);
      expect(fs.readFileSync(stdinCheckFile, 'utf8')).toBe('eof');
      expect(Number(fs.readFileSync(countFile1, 'utf8'))).toBe(2);
      const st1 = JSON.parse(fs.readFileSync(status1, 'utf8')) as AgyHostStartStatus;
      expect(st1).toMatchObject({ state: 'ready', port: host1.port, tokenHash: hostTokenHash(TEST_TOKEN) });
      host1.stop(0);
      await host1.exited();

      // 2) Hung interactive OAuth prompt (no timeout error, process does NOT exit on its own): aborts fast, no retry, safe statusFile with zero URL leak
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyhost-t415-auth-'));
      dirs.push(dir2);
      const countFile2 = path.join(dir2, 'attempts.txt');
      const authHangScript = `
        const fs = require('node:fs');
        const n = (fs.existsSync(${JSON.stringify(countFile2)}) ? Number(fs.readFileSync(${JSON.stringify(countFile2)}, 'utf8')) : 0) + 1;
        fs.writeFileSync(${JSON.stringify(countFile2)}, String(n));
        process.stderr.write('Please visit https://accounts.google.com/o/oauth2/auth?client_id=topsecret&code=42\\nEnter the authorization code:\\n');
        setInterval(() => {}, 60000);
      `;
      const status2 = path.join(dir2, 'host.status.json');
      const port2 = path.join(dir2, 'host.port.json');
      const startedAt = Date.now();
      const host2 = new AgyHost({
        port: 0,
        portFile: port2,
        statusFile: status2,
        token: TEST_TOKEN,
        journal: path.join(dir2, 'j.jsonl'),
        log: path.join(dir2, 'agy.log'),
        cwd: dir2,
        acp: { file: process.execPath, args: ['--invalid'] },
        server: { home: dir2, args: ['-e', authHangScript], provider: false, readyTimeoutMs: 15_000, startBudgetMs: 20_000, startRetries: 1 },
        tui: { file: process.execPath, args: ['-e', ''], env: {} },
      });
      hosts.push(host2);
      const code2 = await host2.run();
      expect(code2).not.toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(8_000);
      expect(Number(fs.readFileSync(countFile2, 'utf8'))).toBe(1);
      expect(fs.existsSync(port2)).toBe(false);
      const rawStatus2 = fs.readFileSync(status2, 'utf8');
      expect(rawStatus2).not.toContain('accounts.google.com');
      expect(rawStatus2).not.toContain('topsecret');
      const st2 = JSON.parse(rawStatus2) as AgyHostStartStatus;
      expect(st2).toMatchObject({ state: 'failed', code: 'auth', retryable: false, tokenHash: hostTokenHash(TEST_TOKEN) });
      const rawJournal2 = fs.readFileSync(path.join(dir2, 'j.jsonl'), 'utf8');
      expect(rawJournal2).not.toContain('accounts.google.com');
      expect(rawJournal2).not.toContain('topsecret');

      // 3) Double network timeout exhausts the single retry and writes safe network-timeout failure
      const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyhost-t415-fail2-'));
      dirs.push(dir3);
      const countFile3 = path.join(dir3, 'attempts.txt');
      const failTwiceScript = `
        const fs = require('node:fs');
        const n = (fs.existsSync(${JSON.stringify(countFile3)}) ? Number(fs.readFileSync(${JSON.stringify(countFile3)}, 'utf8')) : 0) + 1;
        fs.writeFileSync(${JSON.stringify(countFile3)}, String(n));
        process.stderr.write('TLS handshake timeout\\n');
        process.exit(1);
      `;
      const status3 = path.join(dir3, 'host.status.json');
      const host3 = new AgyHost({
        port: 0,
        statusFile: status3,
        token: TEST_TOKEN,
        journal: path.join(dir3, 'j.jsonl'),
        log: path.join(dir3, 'agy.log'),
        cwd: dir3,
        acp: { file: process.execPath, args: ['--invalid'] },
        server: { home: dir3, args: ['-e', failTwiceScript], provider: false, readyTimeoutMs: 5_000, startBudgetMs: 10_000, startRetries: 1 },
        tui: { file: process.execPath, args: ['-e', ''], env: {} },
      });
      hosts.push(host3);
      expect(await host3.run()).not.toBe(0);
      expect(Number(fs.readFileSync(countFile3, 'utf8'))).toBe(2);
      const st3 = JSON.parse(fs.readFileSync(status3, 'utf8')) as AgyHostStartStatus;
      expect(st3).toMatchObject({ state: 'failed', code: 'network-timeout', retryable: false });
    } finally {
      if (prevLsToken === undefined) delete process.env[AGY_LS_TOKEN_ENV];
      else process.env[AGY_LS_TOKEN_ENV] = prevLsToken;
    }
  }, 30_000);
});
