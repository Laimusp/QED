/**
 * The chat of a session over the real HTTP and WebSocket of `qed serve` (T-053): boards that opened one chat get the
 * same changes; the http hooks of Claude Code — the text while it is printed (answered at once), a question or the plan
 * held until a board answers; a message of the chat typed into the pty. The journal side is a fake behind the hub's
 * seam (chat/types.ts), the pty a fake that records what is written: no `claude`, no ConPTY.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  CHAT_SESSION_HEADER,
  chatHooks,
  type ChatAgent,
  type ChatFileDbResponse,
  type ChatFileSaveResponse,
  type ChatItem,
  type ChatJournalState,
  type ChatHistoryResponse,
  type ChatOp,
  type ChatRewindResponse,
  type CommandsResponse,
  type CreateSessionResponse,
  type ErrorResponse,
  type ProfilesResponse,
  type SettingsResponse,
  type Provider,
  type ProvidersResponse,
  type ServerMessage,
  type SessionInfo,
  type ThinkLevel,
} from '../shared/api.js';
import { commit, initTestRepo } from '../shared/git.js';
import { copyCachedRepo } from '../../test/helpers/repo.js';
import { readSession, readTask, writeSession, writeTask } from '../shared/store.js';
import { DONE_MARKER_RE } from '../shared/schema.js';
import { ASK_GONE } from './chat/asks.js';
import { CLEAR_INPUT, ESC_DOUBLE_MS, SEND_NOT_LIVE, SEND_WINDOW_OPEN } from './chat/input.js';
import { ESC_SETTLE_MS } from './chat/journal.js';
import { ESC_TURN_LOOK_MS } from './app.js';
import { REWIND_FILES_CLAUDE, REWIND_GONE, REWIND_NOT_HERE, REWIND_RUNNING, REWIND_STARTING } from './chat/rewind.js';
import { rewindMark } from './chat/rewindmark.js';
import { RewindScreen } from '../../fixtures/claude-rewind.mjs';
import { projectKey } from './chat/paths.js';
import type { CutPoint, JournalChat, JournalChatOptions } from './chat/types.js';
import { CodexRpc } from './codex/rpc.js';
import { CodexSession } from './codex/session.js';
import { createRequestHandler } from './http.js';
import type { PtyManager, PtySpawnOptions } from './pty.js';
import type { Runner } from './runner.js';
import { startServer, type RunningServer } from './serve.js';
import { ProvidersService } from './providers/service.js';
import { fileKeyStore } from './providers/keys.js';
import { writeProviders } from './providers/store.js';

import {
  FAKE_CLAUDE,
  FIXTURES,
  FakeJournal,
  FakePty,
  QUESTIONS,
  api,
  askBody,
  connect,
  is,
  itemIn,
  makeRepo,
  noRunner,
  postAsk,
  putOf,
  sleep,
  waitFor,
  type Conn,
  type Of,
} from './chat-testkit.js';

describe('the chat of a session over HTTP and WebSocket', () => {
  let root: string;
  let home: string;
  let srv: RunningServer;
  let base: string;
  let wsUrl: string;
  let pty: FakePty;
  const journals: FakeJournal[] = [];
  const logs: string[] = [];
  const conns: Conn[] = [];
  const saved = { ...process.env };

  beforeAll(async () => {
    root = makeRepo('qed-чат-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-claude-home-'));
    process.env.QED_CLAUDE_HOME = home;
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile: path.join(home, 'settings.json'),
      log: (l) => void logs.push(l),
      watch: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        journals.push(j);
        return j;
      },
      imageDir: path.join(home, 'images'),
      providers: new ProvidersService({
        settingsFile: path.join(home, 'settings.json'),
        log: (l) => void logs.push(l),
        keys: fileKeyStore(path.join(home, 'provider-keys.json')),
        modelsDev: async () => null,
        keyCommand: (pid) => `qed-test-key ${pid}`,
      }),
      moveSettleMs: 300,
    });
    base = srv.url;
    wsUrl = `${base.replace('http', 'ws')}/ws`;
  });

  afterEach(() => {
    for (const c of conns.splice(0)) c.close();
  });

  afterAll(async () => {
    await srv?.close();
    for (const k of ['QED_CLAUDE_HOME', 'QED_CLAUDE_BIN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const dir of [root, home]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const board = async (): Promise<Conn> => {
    const c = await connect(wsUrl);
    conns.push(c);
    await c.wait(is('state'));
    return c;
  };
  /** A chat without a task opened from the board: its pty (fake), its channel, its journal (fake). */
  const openChat = async (): Promise<{ id: string; journal: FakeJournal }> => {
    const before = journals.length;
    const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: null, cols: 100, rows: 30 });
    expect(r.status, r.text).toBe(201);
    expect(journals).toHaveLength(before + 1);
    return { id: r.body.session.session_id, journal: journals.at(-1)! };
  };


  it('a session of the board: its --settings carry the chat hooks on this port; its chat reads the journal Claude Code will write', async () => {
    const { id, journal } = await openChat();
    const args = pty.spawned.at(-1)!.args;
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ url: string; headers: Record<string, string> }> }>> };
    // the contract's own hooks (shared), on the port this server listens on
    expect(settings.hooks).toEqual(chatHooks(srv.port));
    expect(settings.hooks.MessageDisplay[0].hooks[0]).toMatchObject({ url: `http://127.0.0.1:${srv.port}/hook/display`, headers: { [CHAT_SESSION_HEADER]: '$QED_SESSION' } });
    // a question, plan and built-in subagents — to /hook/ask; write/shell tools — to /hook/guard (T-376); every tool — through /hook/gate (T-101)
    const askUrl = `http://127.0.0.1:${srv.port}/hook/ask`;
    const guardUrl = `http://127.0.0.1:${srv.port}/hook/guard`;
    expect(settings.hooks.PreToolUse.filter((e) => e.matcher).every((e) => e.hooks[0].url === askUrl || e.hooks[0].url === guardUrl)).toBe(true);
    expect(settings.hooks.PreToolUse.filter((e) => e.hooks[0].url === guardUrl).map((e) => e.matcher)).toEqual([
      'Write',
      'Edit',
      'MultiEdit',
      'NotebookEdit',
      'Bash',
      'PowerShell',
    ]);
    expect(settings.hooks.PreToolUse.filter((e) => !e.matcher).map((e) => e.hooks[0].url)).toEqual([`http://127.0.0.1:${srv.port}/hook/gate`]);
    expect(settings.hooks.UserPromptSubmit.map((e) => e.hooks[0].url)).toEqual([`http://127.0.0.1:${srv.port}/hook/gate`]);
    expect(journal.o.file).toBe(path.join(home, 'projects', projectKey(root), `${id}.jsonl`));
    expect(journal.o.cwd).toBe(root);
    await api(base, 'DELETE', `/api/sessions/${id}`);
    expect(journal.stopped).toBe(true);
  });

  it('T-248: a board watching a Codex task before its pty starts gets the live conversation', async () => {
    const launch = Promise.withResolvers<void>();
    const run = vi.spyOn(noRunner, 'run').mockImplementation(async (args) => {
      if (args[0] !== 'start') return { code: 2, stdout: '', stderr: 'нет CLI в этом тесте' };
      await launch.promise;
      return { code: 0, stdout: '', stderr: '' };
    });
    const threadId = 'test-codex-thread';
    const turnId = 'test-codex-turn';
    const request = vi.fn(async (method: string) => {
      if (method === 'thread/start') return { thread: { id: threadId }, model: 'test-model' };
      if (method === 'turn/start') return { turn: { id: turnId, status: 'inProgress' } };
      if (method === 'skills/list' || method === 'thread/turns/list' || method === 'thread/items/list') return { data: [] };
      return {};
    });
    const rpc = Object.assign(new EventEmitter(), { request, close: () => undefined });
    const connect = vi.spyOn(CodexRpc, 'connect').mockResolvedValue(rpc as unknown as CodexRpc);
    const ready = vi.spyOn(CodexSession.prototype, 'waitReady').mockResolvedValue(true);
    const hook = vi.spyOn(CodexSession.prototype, 'hook').mockResolvedValue({ context: '', block: null });
    const settings = srv.app.settingsFile;
    const savedSettings = fs.existsSync(settings) ? fs.readFileSync(settings) : null;
    let id: string | undefined;
    try {
      fs.writeFileSync(settings, JSON.stringify({ chat_agent: 'codex' }));
      const c = await board();
      const r = await api<CreateSessionResponse>(base, 'POST', '/api/sessions', { task: 'T-002', background: true, prompt: 'Проверь чат' });
      expect(r.status, r.text).toBe(201);
      id = r.body.session.session_id;
      expect(r.body.session).toMatchObject({ agent: 'codex', state: 'starting' });
      expect(pty.isLive(id)).toBe(false);
      c.send({ type: 'chat-open', session: id });
      expect((await c.wait(is('chat', id))).snapshot.items).toEqual([]);

      launch.resolve();
      await waitFor(() => request.mock.calls.some(([method]) => method === 'turn/start'), 10_000, 'первый ход Codex');
      await srv.app.chat.whenReady(id);
      const item = { type: 'agentMessage', id: 'reply', text: 'Чат работает', phase: 'final_answer' };
      rpc.emit('notification', 'item/completed', { threadId, turnId, item });
      expect(srv.app.chat.snapshot(id)?.items).toMatchObject([{ kind: 'text', id: item.id, text: item.text }]);
      expect(itemIn(await putOf(c, id, item.id), item.id)).toMatchObject({ kind: 'text', text: item.text });
      rpc.emit('notification', 'turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      await expect.poll(() => hook.mock.calls.find(([event]) => event === 'stop')?.[1].last_assistant_message).toBe(item.text);
    } finally {
      launch.resolve();
      try {
        if (id) await api(base, 'DELETE', `/api/sessions/${id}`);
      } finally {
        hook.mockRestore();
        ready.mockRestore();
        connect.mockRestore();
        run.mockRestore();
        if (savedSettings) fs.writeFileSync(settings, savedSettings);
        else fs.rmSync(settings, { force: true });
      }
    }
  });

  it('GET /api/sessions/:id/commands (T-078): what Claude Code takes after «/» in the session’s folder; no such session → 404', async () => {
    const { id } = await openChat();
    const r = await api<CommandsResponse>(base, 'GET', `/api/sessions/${id}/commands`);
    expect(r.status, r.text).toBe(200);
    expect(r.body.problem).toBeUndefined();
    expect(r.body.commands.map((c) => c.name)).toContain('compact');
    expect(r.body.commands.find((c) => c.name === 'usage')).toEqual({ name: 'usage', description: expect.any(String), hint: '', aliases: ['cost', 'stats'], builtin: true });
    expect((await api<ErrorResponse>(base, 'GET', '/api/sessions/00000000-0000-4000-8000-000000000000/commands')).status).toBe(404);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('GET /api/sessions/:id/file (T-206): only a file a text of the chat names; Range → 206, past the end → 416; a download; a page sandboxed; open on the PC', async () => {
    const { id, journal } = await openChat();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-файлы-чата-'));
    const clip = path.join(dir, 'клип.mp4');
    const sound = path.join(dir, 'звук.wav');
    fs.writeFileSync(sound, 'audio');
    const page = path.join(dir, 'page.html');
    const book = path.join(dir, 'итоги.xlsx');
    const secret = path.join(dir, 'secret.png');
    fs.writeFileSync(clip, Buffer.from(Array.from({ length: 100 }, (_, i) => i)));
    fs.writeFileSync(page, '<script>fetch("/api/state")</script>');
    fs.writeFileSync(book, 'xlsx');
    fs.writeFileSync(secret, 'png');
    const file = (p: string, kind: 'video' | 'audio' | 'page' | 'table') => ({ path: p, name: path.basename(p), size: fs.statSync(p).size, kind });
    journal.push([{ op: 'put', item: { kind: 'text', id: 'files-1', at: new Date().toISOString(), text: 'Видео, звук, страница и таблица', files: [file(clip, 'video'), file(sound, 'audio'), file(page, 'page'), file(book, 'table')] } }]);
    const url = (p: string, extra = '') => `${base}/api/sessions/${id}/file?path=${encodeURIComponent(p)}${extra}`;

    const whole = await fetch(url(clip));
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('content-disposition')).toBe(`inline; filename="____.mp4"; filename*=UTF-8''${encodeURIComponent('клип.mp4')}`);
    expect(Buffer.from(await whole.arrayBuffer())).toHaveLength(100);
    const part = await fetch(url(clip), { headers: { Range: 'bytes=10-19' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 10-19/100');
    expect([...Buffer.from(await part.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    const past = await fetch(url(clip), { headers: { Range: 'bytes=100-' } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe('bytes */100');
    const same = await fetch(url(clip), { headers: { 'If-None-Match': whole.headers.get('etag')! } });
    expect(same.status).toBe(304);
    const head = await fetch(url(clip), { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length')]).toEqual([200, '100']);

    const down = await fetch(url(book, '&download=1'));
    expect(down.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(down.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const html = await fetch(url(page));
    const htmlCsp = html.headers.get('content-security-policy');
    expect(htmlCsp).toMatch(/^sandbox allow-scripts/);
    expect(htmlCsp).toContain('allow-popups-to-escape-sandbox');
    expect(htmlCsp).toContain("frame-ancestors 'none'");
    expect(htmlCsp).not.toMatch(/allow-same-origin/);
    // board routes keep strict framing denial
    const stateRes = await fetch(`${base}/api/state`);
    expect(stateRes.headers.get('x-frame-options')).toBe('DENY');
    expect(stateRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");

    // a file on the disk no text names, a path not given, an unknown session
    expect((await api<ErrorResponse>(base, 'GET', `/api/sessions/${id}/file?path=${encodeURIComponent(secret)}`)).body).toEqual({ error: 'этого файла в чате нет' });
    expect((await api(base, 'GET', `/api/sessions/${id}/file`)).status).toBe(400);
    expect((await api(base, 'GET', `/api/sessions/00000000-0000-4000-8000-000000000000/file?path=${encodeURIComponent(clip)}`)).status).toBe(404);
    // gone from the disk since
    fs.rmSync(page);
    expect((await api<ErrorResponse>(base, 'GET', `/api/sessions/${id}/file?path=${encodeURIComponent(page)}`)).body).toEqual({ error: 'файла уже нет на диске' });

    // Associated programs are available only for named documents and media. Nothing starts in this test.
    process.env.QED_OPEN_DRY = '1';
    try {
      expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path: book })).status).toBe(204);
      expect(logs.some((l) => l.includes(`открыл файл чата программой ПК: ${book}`))).toBe(true);
      for (const path of [clip, sound]) {
        expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path, item: 'files-1' })).status).toBe(204);
        expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path, item: 'other' })).status).toBe(404);
      }
      expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path: page })).status).toBe(400);
      expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path: secret })).status).toBe(404);
      expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path: book }, { Origin: 'https://evil.example' })).status).toBe(403);
    } finally {
      delete process.env.QED_OPEN_DRY;
    }
    await api(base, 'DELETE', `/api/sessions/${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('GET /api/sessions/:id/file (T-221): a file a SendUserFile call sent; one of no kind — bytes to save, never shown or opened on the PC', async () => {
    const { id, journal } = await openChat();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-отправка-'));
    const notes = path.join(dir, 'итог.md');
    const shot = path.join(dir, 'shot.png');
    fs.writeFileSync(notes, '<script>alert(1)</script>');
    fs.writeFileSync(shot, 'png');
    const file = (p: string, kind: 'file' | 'image') => ({ path: p, name: path.basename(p), size: fs.statSync(p).size, kind });
    const call = { kind: 'tool' as const, id: 'send-1', at: new Date().toISOString(), name: 'SendUserFile', title: 'Итог', status: 'ok' as const };
    journal.push([{ op: 'put', item: { ...call, files: [file(notes, 'file'), file(shot, 'image')] } }]);
    const url = (p: string, extra = '') => `${base}/api/sessions/${id}/file?path=${encodeURIComponent(p)}${extra}`;

    const md = await fetch(url(notes));
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toBe('application/octet-stream');
    expect(md.headers.get('content-disposition')).toMatch(/^attachment; /);
    expect(md.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await md.text()).toBe('<script>alert(1)</script>');
    const png = await fetch(url(shot));
    expect([png.status, png.headers.get('content-type')]).toEqual([200, 'image/png']);
    expect(png.headers.get('content-disposition')).toMatch(/^inline; /);
    process.env.QED_OPEN_DRY = '1';
    try {
      expect((await api(base, 'POST', `/api/sessions/${id}/file/open`, { path: notes })).status).toBe(400);
    } finally {
      delete process.env.QED_OPEN_DRY;
    }
    await api(base, 'DELETE', `/api/sessions/${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('PUT /api/sessions/:id/file (T-309): an edited text of the chat saved by its ETag, whole, in place; a changed file, another kind, no If-Match — refused', async () => {
    const { id, journal } = await openChat();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-правка-'));
    const note = path.join(dir, 'заметки.md');
    const clip = path.join(dir, 'clip.mp4');
    const other = path.join(dir, 'other.md');
    fs.writeFileSync(note, 'было\r\n');
    fs.writeFileSync(clip, 'mp4');
    fs.writeFileSync(other, 'чужой');
    const file = (p: string, kind: 'file' | 'video') => ({ path: p, name: path.basename(p), size: fs.statSync(p).size, kind });
    const call = { kind: 'tool' as const, id: 'send-save', at: new Date().toISOString(), name: 'SendUserFile', title: 'Заметки', status: 'ok' as const };
    journal.push([{ op: 'put', item: { ...call, files: [file(note, 'file'), file(clip, 'video')] } }]);
    const url = (p: string) => `${base}/api/sessions/${id}/file?path=${encodeURIComponent(p)}`;
    const put = (p: string, body: string, etag?: string, headers: Record<string, string> = {}) =>
      fetch(url(p), { method: 'PUT', headers: { 'content-type': 'application/octet-stream', ...(etag ? { 'if-match': etag } : {}), ...headers }, body });

    const read = await fetch(url(note));
    const etag = read.headers.get('etag')!;
    expect(etag).toMatch(/^W\/"/);
    const saved = await put(note, 'стало\r\n', etag);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const body = (await saved.json()) as ChatFileSaveResponse;
    expect(body.size).toBe(Buffer.byteLength('стало\r\n'));
    expect(body.etag).not.toBe(etag);
    expect(fs.readFileSync(note, 'utf8')).toBe('стало\r\n');
    // the new ETag is the one the next read gives: the next save goes with it
    expect((await fetch(url(note))).headers.get('etag')).toBe(body.etag);
    expect(logs.some((l) => l.includes(`сохранил файл чата: ${note}`))).toBe(true);

    // the ETag of before the save: the file changed since → 409 changed, the bytes stay
    const stale = await put(note, 'чужая правка', etag);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'файл изменился на диске, пока ты его правил — открой его заново', code: 'changed' });
    expect(fs.readFileSync(note, 'utf8')).toBe('стало\r\n');
    // no If-Match, a video, a file the chat does not name, a page of another site
    expect((await put(note, 'x')).status).toBe(428);
    expect((await put(clip, 'x', (await fetch(url(clip))).headers.get('etag')!)).status).toBe(400);
    expect((await put(other, 'x', '*')).status).toBe(404);
    expect((await put(note, 'x', body.etag, { Origin: 'https://evil.example' })).status).toBe(403);
    expect(fs.readFileSync(other, 'utf8')).toBe('чужой');
    // no copy left beside the file
    expect(fs.readdirSync(dir).sort()).toEqual(['clip.mp4', 'other.md', 'заметки.md']);
    await api(base, 'DELETE', `/api/sessions/${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('GET|POST /api/sessions/:id/file/db (T-309): a SQLite base of the chat — its tables, a page of rows, a read-only query; a change, ATTACH, not a base — why', async () => {
    const { id, journal } = await openChat();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-база-'));
    const shop = path.join(dir, 'магазин.db');
    const note = path.join(dir, 'note.md');
    fs.writeFileSync(note, 'не база');
    const { DatabaseSync } = await import('node:sqlite');
    const w = new DatabaseSync(shop);
    w.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, client TEXT, total REAL, blob BLOB); CREATE VIEW big AS SELECT * FROM orders WHERE total > 100; CREATE TABLE "two words"(a);');
    w.exec('BEGIN');
    const ins = w.prepare('INSERT INTO orders(client, total, blob) VALUES (?, ?, ?)');
    for (let i = 0; i < 700; i++) ins.run(`клиент ${i}`, i, i === 0 ? Buffer.from([1, 2, 3]) : null);
    w.exec('COMMIT');
    w.close();
    const file = (p: string) => ({ path: p, name: path.basename(p), size: fs.statSync(p).size, kind: 'file' as const });
    const call = { kind: 'tool' as const, id: 'send-db', at: new Date().toISOString(), name: 'SendUserFile', title: 'База', status: 'ok' as const };
    journal.push([{ op: 'put', item: { ...call, files: [file(shop), file(note)] } }]);
    const dbUrl = (p: string, extra = '') => `/api/sessions/${id}/file/db?path=${encodeURIComponent(p)}${extra}`;

    const first = await api<ChatFileDbResponse>(base, 'GET', dbUrl(shop));
    expect(first.status, first.text).toBe(200);
    expect(first.body.tables).toEqual([
      { name: 'orders', kind: 'table', rows: 700 },
      { name: 'two words', kind: 'table', rows: 0 },
      { name: 'big', kind: 'view', rows: null },
    ]);
    expect(first.body.table).toBe('orders');
    expect(first.body.columns).toEqual(['id', 'client', 'total', 'blob']);
    expect(first.body.rows).toHaveLength(500);
    expect(first.body.rows[0]).toEqual([1, 'клиент 0', 0, '[двоичные данные, 3 Б]']);
    expect([first.body.offset, first.body.total]).toEqual([0, 700]);
    const next = await api<ChatFileDbResponse>(base, 'GET', dbUrl(shop, '&table=orders&offset=500&limit=500'));
    expect([next.body.rows.length, next.body.rows[0][0], next.body.offset]).toEqual([200, 501, 500]);
    expect((await api<ChatFileDbResponse>(base, 'GET', dbUrl(shop, `&table=${encodeURIComponent('two words')}`))).body.columns).toEqual(['a']);
    expect((await api<ErrorResponse>(base, 'GET', dbUrl(shop, '&table=nope'))).body).toEqual({ error: 'таблицы «nope» в базе нет' });

    const dbPost = (params: object) => api<ChatFileDbResponse>(base, 'POST', `/api/sessions/${id}/file/db`, { path: shop, ...params });
    const filtered = await dbPost({ mode:'table', table:'orders', search:'КЛИЕНТ 69', sort:2, desc:true, meta:true });
    expect(filtered.body.rows[0][1]).toBe('клиент 699');
    expect(filtered.body.schema?.create).toContain('CREATE TABLE orders');
    const one = await dbPost({ mode:'cell', table:'orders', search:'КЛИЕНТ 69', sort:2, desc:true, row:1, column:1 });
    expect(one.body.rows).toEqual([['клиент 698']]);
    expect((await dbPost({ mode:'table', sort:-1 })).status).toBe(400);
    expect((await dbPost({ mode:'cell', row:0, path:note })).status).toBe(400);

    const q = await api<ChatFileDbResponse>(base, 'POST', `/api/sessions/${id}/file/db`, { path: shop, sql: 'SELECT client, total FROM big ORDER BY total DESC LIMIT 2' });
    expect(q.status, q.text).toBe(200);
    expect([q.body.table, q.body.columns, q.body.rows, q.body.total]).toEqual([null, ['client', 'total'], [['клиент 699', 699], ['клиент 698', 698]], 2]);
    const change = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/file/db`, { path: shop, sql: 'DELETE FROM orders' });
    expect([change.status, change.body.error]).toEqual([400, 'база открыта только для чтения: изменения здесь не делаются']);
    expect((await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/file/db`, { path: shop, sql: `ATTACH '${note}' AS x` })).status).toBe(400);
    expect((await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/file/db`, { path: shop, sql: 'SELEKT 1' })).body.error).toMatch(/^запрос не разобран: /);
    expect((await api<ErrorResponse>(base, 'GET', dbUrl(note))).body).toEqual({ error: 'это не база SQLite (или она зашифрована)' });
    expect((await api(base, 'GET', dbUrl(path.join(dir, 'secret.db')))).status).toBe(404);
    // the base is whole after all of it
    const r = new DatabaseSync(shop, { readOnly: true });
    expect(r.prepare('SELECT count(*) AS n FROM orders').get()).toEqual({ n: 700 });
    r.close();
    await api(base, 'DELETE', `/api/sessions/${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('POST /api/sessions/:id/rewind to the person’s message (T-078, T-210): Claude Code’s keys, checked on its screen, the rewind’s line after them — no new start', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const file = journal.o.file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const at = new Date().toISOString();
    journal.push([
      { op: 'put', item: { kind: 'user', id: 'k1', at, text: 'раз' } },
      { op: 'put', item: { kind: 'text', id: 'k1a', at, text: 'Раз' } },
      { op: 'put', item: { kind: 'user', id: 'k2', at, text: 'два' } },
      { op: 'put', item: { kind: 'text', id: 'k2a', at, text: 'Два' } },
    ]);
    journal.points.set('k2', { leaf: 'line-k1a', cut: 'line-k2', person: { line: 'line-k2', text: 'два' } });
    const screen = new RewindScreen(['раз', 'два']);
    pty.screens.set(id, screen);
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    const spawned = pty.spawned.length;
    const r = await api<ChatRewindResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/rewind`, { to: 'k2' });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ text: 'два', files: false });
    expect(screen.restored).toEqual({ index: 1, code: false, conversation: true });
    expect(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)).toBe(JSON.stringify(rewindMark(file, 'line-k2', 'line-k1a')));
    expect(pty.spawned).toHaveLength(spawned);
    expect(logs.some((l) => l.includes('разговор откачен до сообщения человека клавишами'))).toBe(true);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /api/sessions/:id/rewind (T-212): to Claude’s item and when the keys did not go — Claude Code started again on the cut conversation, the same tab; files back; refusals', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const file = journal.o.file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"type":"user"}\n');
    const at = new Date().toISOString();
    journal.push([
      { op: 'put', item: { kind: 'user', id: 'r1', at, text: 'раз' } },
      { op: 'put', item: { kind: 'text', id: 'r1a', at, text: 'Раз' } },
      { op: 'put', item: { kind: 'user', id: 'r2', at, text: 'два' } },
      { op: 'put', item: { kind: 'text', id: 'r2a', at, text: 'Два' } },
      { op: 'put', item: { kind: 'text', id: 'r2b', at, text: 'Бред' } },
    ]);
    journal.points.set('r2', { leaf: 'line-r1a', cut: 'line-r2', person: { line: 'line-r2', text: 'два' } });
    journal.points.set('r2a', { leaf: 'line-r2a' });
    const rewind = (body: object) => api<ChatRewindResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/rewind`, body);
    const lines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    // Claude Code is still starting: nothing done
    expect((await rewind({ to: 'r2a' })).body.error).toBe(REWIND_STARTING);
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    // to an answer of Claude's: the old Claude Code closes, the line goes into the journal, `--resume` on the same pty
    const spawned = pty.spawned.length;
    const r = await rewind({ to: 'r2a' });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toEqual({ text: '', files: false });
    expect(lines().at(-1)).toBe(JSON.stringify(rewindMark(file, undefined, 'line-r2a')));
    expect(pty.spawned).toHaveLength(spawned + 1);
    const next = pty.spawned.at(-1)!;
    expect(next.id).toBe(id);
    expect(next.args[next.args.indexOf('--resume') + 1]).toBe(id);
    expect(pty.writes.filter((w) => w.id === id)).toEqual([]);
    expect(logs.some((l) => l.includes('разговор откачен до ответа Claude'))).toBe(true);
    // files only to the person's message
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    const filesOfClaude = await rewind({ to: 'r2a', files: true });
    expect(filesOfClaude.status).toBe(400);
    expect(filesOfClaude.body.error).toBe(`откат: ${REWIND_FILES_CLAUDE}`);
    // to before the person's message, the files too: no screen to rewind by keys (a mirror that does not read) — a new
    // start then: `--rewind-files` ran with the old one gone, then the line
    const back = await rewind({ to: 'r2', files: true });
    expect(back.status, back.text).toBe(200);
    expect(back.body).toEqual({ text: 'два', files: true });
    expect(lines().at(-1)).toBe(JSON.stringify(rewindMark(file, 'line-r2', 'line-r1a')));
    expect(pty.spawned).toHaveLength(spawned + 2);
    // the files did not go back: no line, Claude Code goes on with the conversation as it was
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    process.env.QED_FAKE_REWIND_FILES = 'none';
    try {
      const count = lines().length;
      const no = await rewind({ to: 'r2', files: true });
      expect(no.status).toBe(409);
      expect(no.body.error).toBe('файлы не вернулись: Claude Code не хранит снимок файлов к этому сообщению → откати без файлов; разговор не тронут');
      expect(lines()).toHaveLength(count);
      expect(pty.spawned).toHaveLength(spawned + 3);
      expect(pty.isLive(id)).toBe(true);
    } finally {
      delete process.env.QED_FAKE_REWIND_FILES;
    }
    // refusals in plain words
    await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    expect((await rewind({})).status).toBe(400);
    expect((await rewind({ to: 'r1', files: 'да' })).status).toBe(400);
    expect((await rewind({ to: 'r2b' })).body.error).toBe(REWIND_NOT_HERE);
    expect((await rewind({ to: 'нет такого' })).body.error).toBe(REWIND_GONE);
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'ещё' }, state: 'running' });
    expect((await rewind({ to: 'r2a' })).body.error).toBe(REWIND_RUNNING);
    expect((await api(base, 'POST', '/api/sessions/00000000-0000-4000-8000-000000000000/rewind', { to: 'r1' })).status).toBe(404);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /api/sessions/:id/rewind past a compaction: the journal cut up to the leaf before the new start (`--resume` reads from the last compaction on); no keys; files through the message; their failure — the journal as it was', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const file = journal.o.file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = (type: string, uuid: string, parent: string | null, extra: object = {}) => JSON.stringify({ parentUuid: parent, isSidechain: false, type, ...extra, uuid, sessionId: id });
    const said = (role: 'user' | 'assistant', text: string) => ({ message: { role, content: role === 'user' ? text : [{ type: 'text', text }] } });
    const rows = [
      row('user', 'p1', null, said('user', 'раз')),
      row('assistant', 'p1a', 'p1', said('assistant', 'Раз')),
      row('user', 'p2', 'p1a', said('user', 'два')),
      row('assistant', 'p2a', 'p2', said('assistant', 'Не буду')),
      row('system', 'pc', null, { subtype: 'compact_boundary', content: 'Conversation compacted', logicalParentUuid: 'p2a' }),
      row('user', 'ps', 'pc', { ...said('user', 'This session is being continued… раз, не буду'), isCompactSummary: true }),
      row('user', 'p3', 'ps', said('user', 'ты тут?')),
      row('assistant', 'p3a', 'p3', said('assistant', 'Позиция та же')),
    ];
    const text = `${rows.join('\n')}\n`;
    const at = new Date().toISOString();
    journal.push([
      { op: 'put', item: { kind: 'user', id: 'p1', at, text: 'раз' } },
      { op: 'put', item: { kind: 'text', id: 'p1a', at, text: 'Раз' } },
      { op: 'put', item: { kind: 'user', id: 'p2', at, text: 'два' } },
      { op: 'put', item: { kind: 'text', id: 'p2a', at, text: 'Не буду' } },
      { op: 'put', item: { kind: 'user', id: 'p3', at, text: 'ты тут?' } },
      { op: 'put', item: { kind: 'text', id: 'p3a', at, text: 'Позиция та же' } },
    ]);
    journal.points.set('p1a', { leaf: 'p1a' });
    journal.points.set('p2', { leaf: 'p1a', cut: 'p2', person: { line: 'p2', text: 'два' } });
    // the keys would go: the message is on the screen's list — they must not be pressed
    const screen = new RewindScreen(['раз', 'два', 'ты тут?']);
    pty.screens.set(id, screen);
    const rewound = path.join(path.dirname(file), id, 'rewound');
    const copies = () => (fs.existsSync(rewound) ? fs.readdirSync(rewound).map((n) => fs.readFileSync(path.join(rewound, n), 'utf8')) : []);
    const lines = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const rewind = (body: object) => api<ChatRewindResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/rewind`, body);
    const fresh = async () => {
      fs.writeFileSync(file, text);
      fs.rmSync(rewound, { recursive: true, force: true });
      await api(base, 'POST', '/hook', { event: 'stop', session_id: id, task: null, cwd: root, payload: {}, state: 'waiting' });
    };

    // to Claude's answer before the compaction: the lines up to it, the mark; the journal as it was beside it
    await fresh();
    const spawned = pty.spawned.length;
    const r = await rewind({ to: 'p1a' });
    expect(r.status, r.text).toBe(200);
    expect(lines()).toEqual([rows[0], rows[1], JSON.stringify(rewindMark(file, undefined, 'p1a'))]);
    expect(copies()).toEqual([text]);
    expect(pty.spawned).toHaveLength(spawned + 1);
    expect(pty.spawned.at(-1)!.args).toContain('--resume');
    expect(logs.some((l) => l.includes('журнал срезан по точку отката'))).toBe(true);

    process.env.QED_FAKE_REWIND_JOURNAL = file;
    try {
      // to the person's message before it, the files too: a new start at once, `--rewind-files` sees the message (the
      // fake refuses one before the journal's last compaction, as 2.1.319 does)
      await fresh();
      const back = await rewind({ to: 'p2', files: true });
      expect(back.status, back.text).toBe(200);
      expect(back.body).toEqual({ text: 'два', files: true });
      expect(screen.restored).toBeNull();
      expect(pty.writes.filter((w) => w.id === id)).toEqual([]);
      expect(lines()).toEqual([rows[0], rows[1], JSON.stringify(rewindMark(file, 'p2', 'p1a'))]);
      expect(copies()).toEqual([text]);

      // the files did not go back: the journal byte for byte as it was, no copy left
      await fresh();
      process.env.QED_FAKE_REWIND_FILES = 'none';
      const no = await rewind({ to: 'p2', files: true });
      expect(no.status).toBe(409);
      expect(no.body.error).toBe('файлы не вернулись: Claude Code не хранит снимок файлов к этому сообщению → откати без файлов; разговор не тронут');
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      expect(copies()).toEqual([]);
    } finally {
      delete process.env.QED_FAKE_REWIND_JOURNAL;
      delete process.env.QED_FAKE_REWIND_FILES;
    }
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('a rewind from the chat outlives Claude Code’s exit stamp of the old branch (T-210): written again before `--resume` and after an exit', async () => {
    const { id, journal } = await openChat();
    const file = journal.file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const mark = { type: 'last-prompt', leafUuid: 'a1', explicit: true, rewound: true, cutUuid: 'u2', sessionId: id };
    const stamp = `${JSON.stringify({ type: 'last-prompt', lastPrompt: 'два', leafUuid: 'old', sessionId: id })}\n`;
    const row = JSON.stringify({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content: 'раз' }, uuid: 'u1', timestamp: '2026-11-09T10:00:00.000Z' });
    fs.writeFileSync(file, `${row}\n${JSON.stringify(mark)}\n${stamp}`);
    const last = () => JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)!) as unknown;
    const hook = (event: string, state: string) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload: {}, state });
    await hook('session-start', 'running');
    await hook('stop', 'waiting');
    // another profile: Claude Code goes on with `--resume` — and from the row the rewind kept
    const made = await api<ProfilesResponse>(base, 'POST', '/api/profiles', { name: 'После отката', model: 'claude-opus-4-8', prompt: '' });
    expect(made.status, made.text).toBe(200);
    const p = made.body.profiles.find((x) => x.name === 'После отката')!;
    const r = await api<CreateSessionResponse & ErrorResponse>(base, 'POST', `/api/sessions/${id}/profile`, { profile: p.id });
    expect(r.status, r.text).toBe(200);
    await waitFor(() => pty.spawned.at(-1)!.args.includes('--resume'), 2_000, 'the restart');
    expect(last()).toEqual(mark);
    expect(logs.some((l) => l.includes(`сессия ${id}: откат из чата снова последний в журнале`))).toBe(true);
    // the new process exits, stamping the old branch again: after its exit the mark is the last word
    fs.appendFileSync(file, stamp);
    pty.exit(id, 0);
    await waitFor(() => JSON.stringify(last()) === JSON.stringify(mark), 2_000, 'the mark again');
    // nothing to do the next time: the mark leads
    const size = fs.statSync(file).size;
    pty.exit(id, 0);
    await sleep(100);
    expect(fs.statSync(file).size).toBe(size);
    await api(base, 'DELETE', `/api/sessions/${id}`);
    // the profiles' test starts from none
    expect((await api(base, 'DELETE', `/api/profiles/${p.id}`)).status).toBe(200);
  });

  it('a server started from a terminal of Claude Code passes its sessions none of that session’s own channel', async () => {
    const keys = ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_SESSION_ID'];
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) process.env[k] = `от сервера ${k}`;
    try {
      const { id } = await openChat();
      const env = pty.spawned.at(-1)!.env;
      for (const k of keys) expect(env[k], k).toBeUndefined();
      expect(env.QED_SESSION).toBe(id);
      await api(base, 'DELETE', `/api/sessions/${id}`);
    } finally {
      for (const k of keys) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  });

  it('two boards open one chat: both get the snapshot and the same changes; a closed chat gets none; since → what was missed', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    journal.push([{ op: 'put', item: { kind: 'user', id: 'u1', at: '2026-10-24T10:00:00.000Z', text: 'привет' } }]);
    const a = await board();
    const b = await board();
    a.send({ type: 'chat-open', session: id });
    b.send({ type: 'chat-open', session: id });
    const sa = (await a.wait(is('chat', id))).snapshot;
    const sb = (await b.wait(is('chat', id))).snapshot;
    expect(sa).toEqual(sb);
    expect(sa).toMatchObject({ session: id, journal: 'ok', more: false, items: [{ id: 'u1', text: 'привет' }] });
    const op: ChatOp = { op: 'put', item: { kind: 'text', id: 't1', at: '2026-10-24T10:00:01.000Z', text: 'ответ' } };
    journal.push([op]);
    const ma = await a.wait(is('chat-ops', id));
    const mb = await b.wait(is('chat-ops', id));
    expect(ma).toEqual({ type: 'chat-ops', session: id, seq: sa.seq + 1, ops: [op] });
    expect(mb).toEqual(ma);
    // a closes its chat: the next change goes to b only
    a.send({ type: 'chat-close', session: id });
    await sleep(100);
    journal.push([{ op: 'meta', model: 'claude-opus-5-5' }]);
    const mb2 = await b.wait(is('chat-ops', id));
    expect(mb2.seq).toBe(sa.seq + 2);
    await sleep(200);
    expect(a.all.filter(is('chat-ops', id))).toHaveLength(1);
    // a comes back with its number: only the change it missed, no snapshot
    a.send({ type: 'chat-open', session: id, since: sa.seq + 1 });
    expect(await a.wait(is('chat-ops', id))).toEqual(mb2);
    await sleep(150);
    expect(a.all.filter(is('chat', id))).toHaveLength(1);
    // a number this chat never gave — older than it keeps, or past its own (a server before a restart): a snapshot
    a.send({ type: 'chat-open', session: id, since: 5 });
    expect((await a.wait(is('chat', id))).snapshot.seq).toBe(sa.seq + 2);
    a.send({ type: 'chat-open', session: id, since: sa.seq + 100 });
    expect((await a.wait(is('chat', id))).snapshot.seq).toBe(sa.seq + 2);
    // its own number: nothing to send
    const n = a.all.length;
    a.send({ type: 'chat-open', session: id, since: sa.seq + 2 });
    await sleep(200);
    expect(a.all.slice(n).filter((m) => m.type === 'chat' || m.type === 'chat-ops' || m.type === 'error')).toEqual([]);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('a session the board did not start: its chat opens on demand — the journal its hooks named, followed until it ends', async () => {
    const sid = '7c7c7c7c-0000-4000-8000-000000000001';
    const transcript = path.join(home, 'projects', 'elsewhere', `${sid}.jsonl`);
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: sid, task: null, cwd: root, payload: { prompt: 'как дела?', transcript_path: transcript } });
    const before = journals.length;
    const c = await board();
    c.send({ type: 'chat-open', session: sid });
    const snap = (await c.wait(is('chat', sid))).snapshot;
    expect(snap).toMatchObject({ session: sid, items: [], journal: 'wait' });
    expect(journals).toHaveLength(before + 1);
    const j = journals.at(-1)!;
    expect(j.o.file).toBe(transcript);
    expect(j.stopped).toBe(false); // live: followed
    j.push([{ op: 'put', item: { kind: 'user', id: 'u1', at: 't', text: 'как дела?' } }]);
    expect((await c.wait(is('chat-ops', sid))).ops).toHaveLength(1);
    await api(base, 'POST', '/hook', { event: 'session-end', session_id: sid, task: null, cwd: root, payload: { reason: 'exit', transcript_path: transcript } });
    expect(j.stopped).toBe(true);
    // a second board's chat-open reads the same channel: no second journal
    const d = await board();
    d.send({ type: 'chat-open', session: sid });
    expect((await d.wait(is('chat', sid))).snapshot.items.map((i) => i.id)).toEqual(['u1']);
    expect(journals).toHaveLength(before + 1);
    // nothing to type into: no pty
    expect((await api<ErrorResponse>(base, 'POST', `/api/sessions/${sid}/chat`, { text: 'x' })).body.error).toBe(SEND_NOT_LIVE);
    await api(base, 'DELETE', `/api/sessions/${sid}`);
  });

  it('older items, an agent’s conversation; malformed chat messages and unknown sessions get an error without an id', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    journal.list = Array.from({ length: 205 }, (_, i) => ({ kind: 'user', id: `u${i}`, at: `2026-10-24T10:00:${String(i % 60).padStart(2, '0')}.000Z`, text: String(i) }) as ChatItem);
    journal.agentConv.set('a1', [{ kind: 'text', id: 'x1', at: 't', text: 'агент говорит' }]);
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    const snap = (await c.wait(is('chat', id))).snapshot;
    expect(snap.items).toHaveLength(200);
    expect(snap.more).toBe(true);
    c.send({ type: 'chat-more', session: id, before: snap.items[0].id });
    expect(await c.wait(is('chat-older', id))).toEqual({ type: 'chat-older', session: id, before: 'u5', items: journal.list.slice(0, 5), more: false });
    c.send({ type: 'chat-agent', session: id, agent: 'a1' });
    expect(await c.wait(is('chat-agent', id))).toEqual({ type: 'chat-agent', session: id, agent: 'a1', items: [{ kind: 'text', id: 'x1', at: 't', text: 'агент говорит' }], more: false });
    for (const bad of [
      { type: 'chat-open', session: id, since: -1 },
      { type: 'chat-open', session: id, since: 'x' },
      { type: 'chat-more', session: id },
      { type: 'chat-agent', session: id, agent: '../x' },
      { type: 'chat-open' },
      { type: 'chat-agent', session: id, agent: 'нет' },
      { type: 'chat-open', session: 'ffffffff-0000-4000-8000-000000000000' },
      { type: 'chat-agent', session: id, agent: 'a2' },
    ]) {
      c.send(bad);
      const e = await c.wait(is('error'));
      expect(e.message, JSON.stringify(bad)).not.toContain(id);
      expect(e.message).not.toMatch(/ffffffff|DONE/);
      expect(e.message).toMatch(/[а-я]/);
    }
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /hook/display answers {} before its body is even read; the text reaches the board live', async () => {
    const { id } = await openChat();
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    // the body comes in two pieces 400 ms apart: the answer is out before the second one
    const answer = await new Promise<{ status: number; text: string; beforeBody: boolean }>((resolve, reject) => {
      const body = JSON.stringify({ session_id: id, transcript_path: 'x.jsonl', hook_event_name: 'MessageDisplay', turn_id: 't', message_id: 'm-1', index: 0, final: false, delta: 'Смотрю код.\n' });
      let bodyDone = false;
      const req = http.request(`${base}/hook/display`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), [CHAT_SESSION_HEADER]: id } }, (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text, beforeBody: !bodyDone }));
      });
      req.on('error', reject);
      const buf = Buffer.from(body);
      req.write(buf.subarray(0, 10));
      setTimeout(() => {
        bodyDone = true;
        req.end(buf.subarray(10));
      }, 400);
    });
    expect(answer).toEqual({ status: 200, text: '{}', beforeBody: true });
    const live = await c.wait(is('chat-ops', id));
    expect(live.ops).toEqual([{ op: 'put', item: { kind: 'text', id: 'live:m-1', at: expect.any(String), text: 'Смотрю код.\n', live: true } }]);
    // the next batch, with Claude Code's own id only (no header): the same chat
    const r = await api(base, 'POST', '/hook/display', { session_id: id, message_id: 'm-1', index: 1, final: true, delta: 'Нашёл.' });
    expect(r.status).toBe(200);
    expect(r.text).toBe('{}');
    expect((await c.wait(is('chat-ops', id))).ops).toEqual([{ op: 'append', id: 'live:m-1', text: 'Нашёл.' }]);
    // a body that is not a batch, a session without a chat: {} all the same
    expect((await api(base, 'POST', '/hook/display', { message_id: 'm-2' }, { [CHAT_SESSION_HEADER]: id })).text).toBe('{}');
    expect((await api(base, 'POST', '/hook/display', { session_id: 'нет', message_id: 'm-2', index: 0, delta: 'x' })).text).toBe('{}');
    expect((await api(base, 'GET', '/hook/display')).status).toBe(405);
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('POST /hook/ask holds the call until a board answers (3 s here), then Claude Code gets allow + the answers; a second answer → 409', async () => {
    const { id } = await openChat();
    const a = await board();
    const b = await board();
    for (const c of [a, b]) c.send({ type: 'chat-open', session: id });
    await a.wait(is('chat', id));
    await b.wait(is('chat', id));
    let settled = false;
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_q1')).finally(() => (settled = true));
    // (the session's mode the hook told may come first, as its own change)
    const shown = await putOf(a, id, 'toolu_q1');
    const item = itemIn(shown, 'toolu_q1');
    expect(item).toMatchObject({ kind: 'question', id: 'toolu_q1', questions: QUESTIONS, ask: expect.any(String) });
    expect(await putOf(b, id, 'toolu_q1')).toEqual(shown);
    const ask = (item as { ask: string }).ask;
    await sleep(3000);
    expect(settled).toBe(false);
    const ok = await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'синий' } });
    expect(ok.status, ok.text).toBe(204);
    const r = await held;
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } } });
    const told = await b.wait(is('chat-ops', id));
    expect(told.ops).toEqual([{ op: 'put', item: { kind: 'question', id: 'toolu_q1', at: expect.any(String), questions: QUESTIONS, answers: { 'Какой цвет?': 'синий' } } }]);
    const again = await api<ErrorResponse>(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'красный' } });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('на этот вопрос уже ответили');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('while a question or the plan waits in the chat the session waits for the person; once it is closed — Claude works again', async () => {
    const { id } = await openChat();
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const stateOf = (m: ServerMessage): m is Of<'session'> => m.type === 'session' && m.session.session_id === id;
    const askOf = async (): Promise<string> => {
      const m = await c.wait((x): x is Of<'chat-ops'> => is('chat-ops', id)(x) && x.ops.some((o) => o.op === 'put' && 'ask' in o.item && !!o.item.ask));
      return ((m.ops.find((o) => o.op === 'put' && 'ask' in o.item && !!o.item.ask) as Extract<ChatOp, { op: 'put' }>).item as { ask: string }).ask;
    };
    // a question: «ждёт тебя» with the question, on the board and in the session's file
    let held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_w1'));
    let ask = await askOf();
    expect((await c.wait(stateOf)).session).toMatchObject({ state: 'waiting', last_ask: 'Какой цвет?' });
    expect(readSession(root, id)).toMatchObject({ state: 'waiting', last_ask: 'Какой цвет?' });
    // the chat still takes a message: this is no window of Claude Code
    expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'подожди' })).status).toBe(204);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'синий' } })).status).toBe(204);
    await held;
    const back = (await c.wait(stateOf)).session;
    expect(back.state).toBe('running');
    expect(back).not.toHaveProperty('last_ask');
    expect(readSession(root, id)?.state).toBe('running');
    // the plan: «План ждёт утверждения»; let go to the terminal — Claude works (its window and Notification follow)
    held = postAsk(base, id, askBody(id, 'ExitPlanMode', 'toolu_w2'));
    ask = await askOf();
    expect((await c.wait(stateOf)).session).toMatchObject({ state: 'waiting', last_ask: 'План ждёт утверждения' });
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, terminal: true })).status).toBe(204);
    expect((await held).json).toEqual({});
    expect((await c.wait(stateOf)).session.state).toBe('running');
    // a hook moved the state meanwhile (the person typed in the terminal): the closed question leaves it as it is
    held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_w3'));
    ask = await askOf();
    expect((await c.wait(stateOf)).session.state).toBe('waiting');
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'ещё одно' }, state: 'running' });
    expect((await c.wait(stateOf)).session).toMatchObject({ state: 'running' });
    const n = c.all.length;
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask, answers: { 'Какой цвет?': 'красный' } })).status).toBe(204);
    await held;
    await sleep(150);
    expect(c.all.slice(n).filter(stateOf)).toEqual([]);
    // Claude Code dropped it (Esc): back to running; the process exits while one waits: ended, the question gone
    const abort = new AbortController();
    const dropped = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_w4'), abort.signal).catch((e: Error) => e);
    await askOf();
    expect((await c.wait(stateOf)).session.state).toBe('waiting');
    abort.abort();
    await dropped;
    expect((await c.wait(stateOf)).session.state).toBe('running');
    held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_w5'));
    await askOf();
    expect((await c.wait(stateOf)).session.state).toBe('waiting');
    pty.exit(id, 0);
    await held;
    const ended = (await c.wait(stateOf)).session;
    expect(ended.state).toBe('ended');
    expect(ended).not.toHaveProperty('last_ask');
    expect(readSession(root, id)).not.toHaveProperty('last_ask');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('Esc: the journal’s note that the person stopped Claude makes a working session wait for the person (no Stop comes)', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const stateOf = (m: ServerMessage): m is Of<'session'> => m.type === 'session' && m.session.session_id === id;
    const note = (at: string, nid: string): ChatOp => ({ op: 'put', item: { kind: 'note', id: nid, at, note: 'interrupted', text: 'Остановлено' } });
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'длинный ответ', permission_mode: 'bypassPermissions' }, state: 'running' });
    // the mode the hook told is the chat's at once (before the session's state goes out)
    expect((await c.wait((m): m is Of<'chat-ops'> => is('chat-ops', id)(m) && m.ops.some((o) => o.op === 'meta' && o.mode === 'bypassPermissions'))).ops).toContainEqual({ op: 'meta', mode: 'bypassPermissions' });
    expect((await c.wait(stateOf)).session.state).toBe('running');
    // a note from before the turn began: history
    journal.push([note(new Date(Date.now() - 60_000).toISOString(), 'n-old')]);
    await sleep(150);
    expect(c.all.filter(stateOf).at(-1)!.session.state).toBe('running');
    journal.push([note(new Date().toISOString(), 'n1')]);
    const waits = (await c.wait(stateOf)).session;
    expect(waits.state).toBe('waiting');
    expect(waits).not.toHaveProperty('last_ask');
    expect(readSession(root, id)?.state).toBe('waiting');
    // stopped while a question waited in the chat: when Claude Code drops it, the session waits, it does not work
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'спроси меня' }, state: 'running' });
    expect((await c.wait(stateOf)).session.state).toBe('running');
    const abort = new AbortController();
    const held = postAsk(base, id, askBody(id, 'AskUserQuestion', 'toolu_esc'), abort.signal).catch((e: Error) => e);
    expect((await c.wait(stateOf)).session).toMatchObject({ state: 'waiting', last_ask: 'Какой цвет?' });
    journal.push([note(new Date().toISOString(), 'n2')]);
    abort.abort();
    await held;
    const after = (await c.wait(stateOf)).session;
    expect(after.state).toBe('waiting');
    expect(after).not.toHaveProperty('last_ask');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('T-119: a compaction is no turn — an Esc from before it still makes the session wait, and a compaction while idle brings no «Claude работает» back', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const stateOf = (m: ServerMessage): m is Of<'session'> => m.type === 'session' && m.session.session_id === id;
    const post = (event: string, payload: Record<string, unknown>) => api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, state: 'running' });
    await post('user-prompt-submit', { prompt: 'длинный ответ' });
    expect((await c.wait(stateOf)).session.state).toBe('running');
    const esc = new Date().toISOString();
    await sleep(5);
    // compacted right after the Esc, before the journal brought its note: Claude Code sends neither a prompt nor a Stop
    await post('session-start', { source: 'compact' });
    expect((await c.wait(stateOf)).session.state).toBe('running');
    journal.push([{ op: 'put', item: { kind: 'note', id: 'n1', at: esc, note: 'interrupted', text: 'Остановлено' } }]);
    expect((await c.wait(stateOf)).session.state).toBe('waiting');
    // `/compact` or «Compacted while idle»: the hook's file still said running — the session waits on
    await post('session-start', { source: 'compact' });
    expect((await c.wait(stateOf)).session.state).toBe('waiting');
    expect(readSession(root, id)?.state).toBe('waiting');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('a permission (T-095): «нужен твой ответ» with it at once, the buttons answer it; one answered in the terminal’s window — the journal tells', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const session = (pred: (s: SessionInfo) => boolean) => c.wait((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id && pred(m.session));
    const permBody = (cmd: string) => ({
      session_id: id,
      transcript_path: 'x.jsonl',
      cwd: 'x',
      hook_event_name: 'PermissionRequest',
      permission_mode: 'default',
      tool_name: 'Bash',
      tool_input: { command: cmd, description: 'Удалить папку' },
    });
    const callOf = (tid: string, cmd: string, status: 'running' | 'ok' | 'error'): ChatOp => ({
      op: 'put',
      item: { kind: 'tool', id: tid, at: new Date().toISOString(), name: 'Bash', title: cmd, detail: `Удалить папку\n\n${cmd}`, status },
    });
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'удали' }, state: 'running' });
    await session((s) => s.state === 'running');

    // allowed on the board: allow to Claude Code (its window in the terminal closes), Claude works again
    let held = postAsk(base, id, permBody('rm -rf build'));
    let s = (await session((x) => x.state === 'needs_input')).session;
    expect(s.permission).toEqual({ ask: expect.any(String), tool: 'Bash', title: 'rm -rf build', detail: 'Удалить папку\n\nrm -rf build' });
    expect(readSession(root, id)?.state).toBe('needs_input');
    expect(readSession(root, id)).not.toHaveProperty('permission');
    // the window is open in the terminal too: the chat takes no message
    expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'подожди' })).status).toBe(409);
    // Claude Code's own Notification ~6 s later keeps it as it is
    await api(base, 'POST', '/hook', { event: 'notification', session_id: id, task: null, cwd: root, payload: { notification_type: 'permission_prompt' }, state: 'needs_input' });
    const first = s.permission!.ask;
    expect((await session(() => true)).session.permission?.ask).toBe(first);
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: first, approve: true })).status).toBe(204);
    expect((await held).json).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    s = (await session((x) => x.state === 'running')).session;
    expect(s).not.toHaveProperty('permission');
    const twice = await api<{ error: string }>(base, 'POST', `/api/sessions/${id}/answer`, { ask: first, approve: false });
    expect([twice.status, twice.body.error]).toEqual([409, 'это уже разрешили']);

    // denied on the board: Claude reads why and goes on
    held = postAsk(base, id, permBody('rm -rf tmp'));
    s = (await session((x) => x.state === 'needs_input')).session;
    expect((await api(base, 'POST', `/api/sessions/${id}/answer`, { ask: s.permission!.ask, approve: false })).status).toBe(204);
    expect((await held).json).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny', message: expect.stringContaining('запретил') } } });
    await session((x) => x.state === 'running' && !x.permission);

    // allowed in the terminal's window: Claude Code leaves the request open, the call's result in the journal tells
    journal.push([callOf('toolu_t1', 'rm -rf dist', 'running')]);
    held = postAsk(base, id, permBody('rm -rf dist'));
    s = (await session((x) => x.state === 'needs_input')).session;
    const late = s.permission!.ask;
    journal.push([callOf('toolu_t1', 'rm -rf dist', 'ok')]);
    expect((await held).json).toEqual({});
    s = (await session((x) => x.state === 'running')).session;
    expect(s).not.toHaveProperty('permission');
    expect(readSession(root, id)?.state).toBe('running');
    const gone = await api<{ error: string }>(base, 'POST', `/api/sessions/${id}/answer`, { ask: late, approve: true });
    expect(gone.status).toBe(409);
    expect(gone.body.error).toMatch(/^разрешение уже не нужно/);

    // Esc in the window: no Stop comes — the session waits for the person
    held = postAsk(base, id, permBody('rm -rf out'));
    await session((x) => x.state === 'needs_input');
    journal.push([{ op: 'put', item: { kind: 'note', id: 'n-perm', at: new Date().toISOString(), note: 'interrupted', text: 'Остановлено' } }]);
    expect((await held).json).toEqual({});
    s = (await session((x) => x.state !== 'needs_input')).session;
    expect(s.state).toBe('waiting');
    expect(s).not.toHaveProperty('permission');

    // the process exits while one waits: {} to Claude Code, the session ends without it
    held = postAsk(base, id, permBody('rm -rf logs'));
    await session((x) => x.state === 'needs_input');
    pty.exit(id, 0);
    expect((await held).json).toEqual({});
    s = (await session((x) => x.state === 'ended')).session;
    expect(s).not.toHaveProperty('permission');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('a window the hooks do not see (T-095): `needs_input` goes once the journal shows Claude going on after it; Esc there — waits', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const session = (pred: (s: SessionInfo) => boolean) => c.wait((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id && pred(m.session));
    const needs = () => api(base, 'POST', '/hook', { event: 'notification', session_id: id, task: null, cwd: root, payload: { notification_type: 'elicitation_dialog' }, state: 'needs_input' });
    const text = (tid: string, at: string): ChatOp => ({ op: 'put', item: { kind: 'text', id: tid, at, text: 'дальше' } });
    await api(base, 'POST', '/hook', { event: 'user-prompt-submit', session_id: id, task: null, cwd: root, payload: { prompt: 'спроси сервер' }, state: 'running' });
    await session((s) => s.state === 'running');
    await needs();
    await session((s) => s.state === 'needs_input');
    // a step from before the window: no answer; a queued message: no answer
    journal.push([text('t-old', new Date(Date.now() - 30_000).toISOString())]);
    journal.push([{ op: 'put', item: { kind: 'user', id: 'q1', at: new Date(Date.now() + 1000).toISOString(), text: 'потом', queued: true } }]);
    await sleep(150);
    expect(c.all.filter((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id).at(-1)!.session.state).toBe('needs_input');
    // answered in the terminal: Claude's next step
    journal.push([text('t-new', new Date(Date.now() + 1000).toISOString())]);
    await session((s) => s.state === 'running');
    expect(readSession(root, id)?.state).toBe('running');
    // a call's result that came after the window counts too
    await needs();
    await session((s) => s.state === 'needs_input');
    journal.push([{ op: 'put', item: { kind: 'tool', id: 'toolu_m', at: new Date(Date.now() - 60_000).toISOString(), name: 'mcp__x__ask', title: 'вопрос', status: 'ok', ms: 120_000 } }]);
    await session((s) => s.state === 'running');
    // Esc in the window: waits for the person
    await needs();
    await session((s) => s.state === 'needs_input');
    journal.push([{ op: 'put', item: { kind: 'note', id: 'n-w', at: new Date().toISOString(), note: 'interrupted', text: 'Остановлено' } }]);
    expect((await session((s) => s.state !== 'needs_input')).session.state).toBe('waiting');
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

  it('answered in the terminal (T-126): the input box back on its screen ends `needs_input` at once — the journal tells nothing yet', async () => {
    const { id, journal } = await openChat();
    journal.state = 'ok';
    const c = await board();
    c.send({ type: 'chat-open', session: id });
    await c.wait(is('chat', id));
    const session = (pred: (s: SessionInfo) => boolean) => c.wait((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id && pred(m.session));
    const last = () => c.all.filter((m): m is Of<'session'> => m.type === 'session' && m.session.session_id === id).at(-1)!.session;
    const live = (name: string) => fs.readFileSync(path.join(FIXTURES, 'chat', 'live', `screen-${name}.txt`), 'utf8').replace(/\r/g, '').split('\n');
    let lines = live('permission-answered');
    pty.screens.set(id, { lines: () => lines, write: () => {} });
    // Claude Code redraws its screen: the server's mirror got output
    const redraw = (name: string) => {
      lines = live(name);
      pty.emit('data', id, Buffer.from('·'), 1);
    };
    const hook = (event: string, payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      api(base, 'POST', '/hook', { event, session_id: id, task: null, cwd: root, payload, ...extra });
    await hook('user-prompt-submit', { prompt: 'удали' }, { state: 'running' });
    await session((s) => s.state === 'running');

    // a window no hook holds (Claude Code's Notification): the box of before it was drawn is no answer
    await hook('notification', { notification_type: 'permission_prompt' }, { state: 'needs_input' });
    await session((s) => s.state === 'needs_input');
    redraw('permission-answered');
    await sleep(400);
    expect(last().state).toBe('needs_input');
    expect((await api(base, 'POST', `/api/sessions/${id}/chat`, { text: 'подожди' })).status).toBe(409);
    // the window drawn, then answered in the terminal: the box is back — Claude works on, the chat takes messages
    redraw('permission');
    await sleep(250);
    expect(last().state).toBe('needs_input');
    redraw('permission-answered');
    expect((await session((s) => s.state !== 'needs_input')).session.state).toBe('running');
    expect(readSession(root, id)?.state).toBe('running');

    // a permission the chat holds, allowed in the window: its request gets {} without waiting for the command's end
    const held = postAsk(base, id, {
      session_id: id,
      transcript_path: 'x.jsonl',
      cwd: 'x',
      hook_event_name: 'PermissionRequest',
      permission_mode: 'default',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 600 && rm -rf build', description: 'Долгая команда' },
    });
    await session((s) => s.state === 'needs_input' && !!s.permission);
    redraw('permission');
    await sleep(250);
    redraw('permission-answered');
    expect((await held).json).toEqual({});
    const s = (await session((x) => x.state !== 'needs_input')).session;
    expect(s.state).toBe('running');
    expect(s).not.toHaveProperty('permission');

    // an agent’s window while Claude waits for its background work: answered — it waits for that work again, not «works»
    await hook('stop', { last_assistant_message: 'Запустил агента' }, { state: 'background', background_kinds: ['agent'] });
    await session((x) => x.state === 'background');
    redraw('agent-permission');
    await hook('notification', { notification_type: 'permission_prompt' }, { state: 'needs_input' });
    await session((x) => x.state === 'needs_input');
    await sleep(250);
    redraw('agent-permission-answered');
    const back = (await session((x) => x.state !== 'needs_input')).session;
    expect(back).toMatchObject({ state: 'background', background_kinds: ['agent'] });
    await api(base, 'DELETE', `/api/sessions/${id}`);
  });

});
