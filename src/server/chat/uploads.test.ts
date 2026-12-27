/**
 * General (non-image) chat file attachments (T-405):
 * - Filename sanitization, batch dedup, limits, 0-byte files, age pruning and rollback (`ChatUploads`)
 * - `<qed-files>` formatting, extraction, prose preservation and spoof rejection
 * - Claude Code (`parseLine` / `Conversation` / `messageKey`), Codex (`mapItem`), Antigravity (`AgyConversation` live + replay, `AgyLimitWait`)
 * - End-to-end HTTP `POST /api/sessions/:id/chat` + `GET /api/sessions/:id/file` (including loose chats, native images,
 *   foreign-session denial, forged path denial, symlink denial, and `attach_file` isolation).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  CHAT_ATTACHMENTS_BYTES_MAX,
  CHAT_ATTACHMENTS_MAX,
  ROUTES,
  chatFileUrl,
  type ChatUserItem,
  type CreateSessionResponse,
} from '../../shared/api.js';
import { AgyConversation, promptText } from '../agy/chat.js';
import { AgyLimitWait } from '../agy/limitwait.js';
import { mapItem } from '../codex/items.js';
import type { PtyManager } from '../pty.js';
import { startServer, type RunningServer } from '../serve.js';
import { FAKE_CLAUDE, FakeJournal, FakePty, api, makeRepo, noRunner } from '../chat-testkit.js';
import { ChatRefusal } from './asks.js';
import { Conversation } from './conversation.js';
import { messageKey } from './input.js';
import { parseLine } from './parse.js';
import {
  ChatUploads,
  UPLOAD_KEEP_MS,
  UPLOAD_PRUNE_EVERY_MS,
  appendAttachedFiles,
  chatUploadsRoot,
  chatUploadsSessionDir,
  decodeUploadFiles,
  extractAttachedFiles,
  hasAttachedFiles,
  sanitizeUploadName,
  stripAttachedFiles,
} from './uploads.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const b64 = (b: Buffer | string) => (Buffer.isBuffer(b) ? b : Buffer.from(b, 'utf8')).toString('base64');
const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe('sanitizeUploadName & decodeUploadFiles (T-405)', () => {
  it('sanitizes untrusted filenames while keeping Cyrillic, spaces, and extensions readable', () => {
    expect(sanitizeUploadName('Отчёт за неделю.html')).toBe('Отчёт за неделю.html');
    expect(sanitizeUploadName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeUploadName('C:\\fakepath\\data<1>|"test"%`?.json')).toBe('data_1_test_.json');
    expect(sanitizeUploadName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeUploadName('nul')).toBe('_nul');
    expect(sanitizeUploadName('report.pdf...  ')).toBe('report.pdf');
    expect(sanitizeUploadName('   ')).toBe('file');
    const long = sanitizeUploadName(`${'a'.repeat(120)}.xlsx`);
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('.xlsx')).toBe(true);
  });

  it('validates combined count, combined bytes, 0-byte files, and malformed payloads', () => {
    const ok = decodeUploadFiles([
      { name: 'empty.txt', data: '' },
      { name: 'page.html', mime: 'text/html', data: b64('<h1>hi</h1>') },
    ]);
    expect(ok).toHaveLength(2);
    expect(ok[0].bytes.length).toBe(0);
    expect(ok[1].bytes.toString('utf8')).toBe('<h1>hi</h1>');

    const refusal = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(ChatRefusal);
        expect((e as ChatRefusal).status).toBe(400);
        return (e as ChatRefusal).message;
      }
      throw new Error('expected ChatRefusal');
    };

    expect(refusal(() => decodeUploadFiles('not-array'))).toMatch(/список объектов/);
    expect(refusal(() => decodeUploadFiles([{ name: '', data: '' }]))).toMatch(/не указано имя/);
    expect(refusal(() => decodeUploadFiles([{ name: 'a.txt', data: 123 }]))).toMatch(/base64/);
    // Combined count cap with existing images
    expect(
      refusal(() =>
        decodeUploadFiles(
          Array.from({ length: 4 }, (_, i) => ({ name: `f${i}.txt`, data: b64('x') })),
          CHAT_ATTACHMENTS_MAX - 3,
        ),
      ),
    ).toBe(`вложений больше ${CHAT_ATTACHMENTS_MAX} — отправь их частями`);
    // Combined byte cap with existing images
    expect(
      refusal(() =>
        decodeUploadFiles(
          [{ name: 'big.bin', data: b64(Buffer.alloc(2 * 1024 * 1024)) }],
          1,
          CHAT_ATTACHMENTS_BYTES_MAX - 1024 * 1024,
        ),
      ),
    ).toBe('вложения вместе больше 25 МБ — отправь их частями');
  });
});

describe('ChatUploads storage, dedup, rollback and pruning (T-405)', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-uploads-unit-'));
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('saves files into <cwd>/.qed/sessions/uploads/<session>/<batch>/ with .gitignore and deduplicates batch names', async () => {
    const uploads = new ChatUploads();
    const saved = await uploads.save(cwd, 'sess-1', [
      { name: 'report.html', bytes: Buffer.from('<p>1</p>') },
      { name: 'Report.html', bytes: Buffer.from('<p>2</p>') },
      { name: 'notes.txt', bytes: Buffer.alloc(0) },
    ]);
    expect(saved).toHaveLength(3);
    expect(saved.map((f) => f.name)).toEqual(['report.html', 'Report-2.html', 'notes.txt']);
    expect(saved.map((f) => f.kind)).toEqual(['page', 'page', 'file']);
    expect(fs.readFileSync(path.join(chatUploadsRoot(cwd), '.gitignore'), 'utf8')).toBe('*\n');
    for (const f of saved) {
      expect(f.path.startsWith(chatUploadsSessionDir(cwd, 'sess-1'))).toBe(true);
    }
    expect(fs.readFileSync(saved[1].path, 'utf8')).toBe('<p>2</p>');

    // Rollback cleans saved files and empty batch dir
    const batchDir = path.dirname(saved[0].path);
    await uploads.remove(saved.map((f) => f.path));
    expect(fs.existsSync(saved[0].path)).toBe(false);
    expect(fs.existsSync(batchDir)).toBe(false);
  });

  it('prunes uploads older than UPLOAD_KEEP_MS at most once per UPLOAD_PRUNE_EVERY_MS', async () => {
    let now = Date.parse('2026-12-27T12:00:00Z');
    const logs: string[] = [];
    const uploads = new ChatUploads(() => now, (l) => void logs.push(l));
    const [old] = await uploads.save(cwd, 'old-sess', [{ name: 'a.pdf', bytes: Buffer.from('%PDF') }]);
    const [fresh] = await uploads.save(cwd, 'new-sess', [{ name: 'b.pdf', bytes: Buffer.from('%PDF') }]);
    const aged = new Date(now - UPLOAD_KEEP_MS - 5000);
    fs.utimesSync(old.path, aged, aged);

    await uploads.save(cwd, 'c-sess', [{ name: 'c.txt', bytes: Buffer.from('ok') }]);
    expect(fs.existsSync(old.path)).toBe(true);

    now += UPLOAD_PRUNE_EVERY_MS;
    await uploads.save(cwd, 'c-sess', [{ name: 'd.txt', bytes: Buffer.from('ok') }]);
    expect(fs.existsSync(old.path)).toBe(false);
    expect(fs.existsSync(chatUploadsSessionDir(cwd, 'old-sess'))).toBe(false);
    expect(fs.existsSync(fresh.path)).toBe(true);
    expect(logs).toEqual(['чат: убраны прикреплённые файлы старше 7 дней — 1']);
  });
});

describe('<qed-files> formatting, extraction and harness parsers (T-405)', () => {
  let cwd: string;
  let htmlPath: string;
  let zipPath: string;

  beforeEach(async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-uploads-parse-'));
    const saved = await new ChatUploads().save(cwd, 's1', [
      { name: 'Макет страницы.html', bytes: Buffer.from('<h1>Привет</h1>') },
      { name: 'bundle.zip', bytes: Buffer.from('PK\x03\x04test') },
    ]);
    htmlPath = saved[0].path;
    zipPath = saved[1].path;
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('appends and extracts trailing <qed-files> blocks while ignoring prose mentions and forged paths', () => {
    const wire = appendAttachedFiles('Проверь вёрстку', [htmlPath, zipPath]);
    expect(hasAttachedFiles(wire)).toBe(true);
    expect(stripAttachedFiles(wire)).toBe('Проверь вёрстку');
    const extracted = extractAttachedFiles(wire);
    expect(extracted.text).toBe('Проверь вёрстку');
    expect(extracted.files.map((f) => ({ name: f.name, kind: f.kind }))).toEqual([
      { name: 'Макет страницы.html', kind: 'page' },
      { name: 'bundle.zip', kind: 'file' },
    ]);
    expect(extracted.files[0].size).toBe(Buffer.byteLength('<h1>Привет</h1>'));

    // File-only message
    const onlyFiles = appendAttachedFiles('', [htmlPath]);
    expect(extractAttachedFiles(onlyFiles)).toMatchObject({ text: '', files: [{ name: 'Макет страницы.html', kind: 'page' }] });
    expect(messageKey(onlyFiles)).toBe('');
    expect(messageKey(wire)).toBe(messageKey('Проверь вёрстку'));

    // Forged path outside uploads dir is NOT stripped
    const forged = `смотри\n<qed-files>\n\`${path.join(cwd, 'secret.txt')}\`\n</qed-files>`;
    expect(extractAttachedFiles(forged)).toEqual({ text: forged, files: [] });

    // Path traversal inside block is NOT stripped
    const traversal = `смотри\n<qed-files>\n\`${htmlPath.replace('Макет', '..\\..\\etc\\passwd')}\`\n</qed-files>`;
    expect(extractAttachedFiles(traversal)).toEqual({ text: traversal, files: [] });

    // Prose mentioning <qed-files> in the middle stays intact
    const prose = 'Я видел тег <qed-files> в коде, поправь его.';
    expect(extractAttachedFiles(prose)).toEqual({ text: prose, files: [] });
  });

  it('Claude Code parseLine + Conversation extract user files for regular, file-only, image+file, and queued messages', () => {
    const wire = appendAttachedFiles('Глянь файл', [htmlPath]);
    const conv = new Conversation({ cwd });

    // 1. Regular user message with text + file + image mark
    const line1 = JSON.stringify({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-12-27T10:00:00Z',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(PNG) } },
          { type: 'text', text: `${wire} [Image #1]` },
        ],
      },
    });
    const rec1 = parseLine(line1, cwd);
    expect(rec1).toBeTruthy();
    conv.feed(rec1!);
    const item1 = conv.items().find((i) => i.id === 'u1') as ChatUserItem;
    expect(item1).toMatchObject({ kind: 'user', text: 'Глянь файл', images: 1 });
    expect(item1.files?.map((f) => f.path)).toEqual([htmlPath]);

    // 2. File-only queued message must NOT be hidden by NOT_PERSON_RE
    const onlyWire = appendAttachedFiles('', [zipPath]);
    const queueLine = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-12-27T10:01:00Z',
      content: onlyWire,
    });
    const rec2 = parseLine(queueLine, cwd);
    expect(rec2).toBeTruthy();
    conv.feed(rec2!);
    const queued = conv.items().find((i) => i.kind === 'user' && i.queued) as ChatUserItem;
    expect(queued).toBeTruthy();
    expect(queued.text).toBe('');
    expect(queued.files?.map((f) => f.path)).toEqual([zipPath]);
  });

  it('Codex mapItem extracts user files cleanly for text+files, file-only, and image+files', () => {
    const ctx = { cwd, done: true, at: '2026-12-27T10:00:00Z' };
    const [u1] = mapItem(
      {
        type: 'userMessage',
        id: 'cx-1',
        content: [
          { type: 'text', text: appendAttachedFiles('', [htmlPath]) },
        ],
      },
      ctx,
    );
    expect(u1).toMatchObject({ kind: 'user', id: 'cx-1', text: '' });
    expect((u1 as ChatUserItem).files?.map((f) => f.path)).toEqual([htmlPath]);

    const [u2] = mapItem(
      {
        type: 'userMessage',
        id: 'cx-2',
        content: [
          { type: 'text', text: appendAttachedFiles('/help', [zipPath]) },
          { type: 'localImage', path: path.join(cwd, 'a.png') },
        ],
      },
      ctx,
    );
    expect(u2).toMatchObject({ kind: 'user', id: 'cx-2', text: '/help', images: 1 });
    expect((u2 as ChatUserItem).command).toBeUndefined();
    expect((u2 as ChatUserItem).files?.map((f) => f.path)).toEqual([zipPath]);
  });

  it('Antigravity promptText, AgyConversation live + session/load replay, and AgyLimitWait preserve attached files', () => {
    const onlyWire = appendAttachedFiles('', [htmlPath]);
    expect(promptText([{ type: 'text', text: onlyWire }])).toMatchObject({
      text: '',
      images: 0,
      files: [{ path: htmlPath, name: 'Макет страницы.html', kind: 'page' }],
    });

    const conv = new AgyConversation(cwd);
    const sid = 'agy-conv-1';
    conv.apply({ s: 0, t: 900, d: 'c', m: { jsonrpc: '2.0', id: '0', method: 'session/new', params: {} } });
    conv.apply({ s: 0, t: 950, d: 'a', m: { jsonrpc: '2.0', id: '0', result: { sessionId: sid } } });
    conv.apply({ s: 1, t: 1000, d: 'c', m: { jsonrpc: '2.0', id: '1', method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: onlyWire }] } } });
    const liveUser = conv.items().find((i) => i.kind === 'user') as ChatUserItem;
    expect(liveUser).toMatchObject({ kind: 'user', id: 'u:1', text: '' });
    expect(liveUser.files?.map((f) => f.path)).toEqual([htmlPath]);

    // Replay via session/load keeps the file-only user row and reuses its id
    conv.apply({ s: 2, t: 2000, d: 'c', m: { jsonrpc: '2.0', id: '2', method: 'session/load', params: { sessionId: sid } } });
    conv.apply({
      s: 3,
      t: 2010,
      d: 'a',
      m: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: onlyWire } } },
      },
    });
    conv.apply({ s: 4, t: 2020, d: 'a', m: { jsonrpc: '2.0', id: '2', result: {} } });
    const replayed = conv.items().find((i) => i.kind === 'user') as ChatUserItem;
    expect(replayed).toMatchObject({ kind: 'user', id: 'u:1', text: '' });
    expect(replayed.files?.map((f) => f.path)).toEqual([htmlPath]);

    // Limit-wait parked message strips <qed-files> into item.files
    const rows: ChatUserItem[] = [];
    const wait = new AgyLimitWait({
      id: 's1',
      hold: () => ({ drop: () => {} }),
      active: () => false,
      putRow: (it) => void rows.push(it),
      dropRow: () => {},
      deliver: async () => {},
      goOn: async () => {},
      stopped: async () => {},
      resumed: () => {},
      run: () => {},
      log: () => {},
    });
    expect(wait.park()).toBe(true);
    expect(wait.holdMessage(appendAttachedFiles('Разбери архив', [zipPath]), {}, 0)).toBe(true);
    expect(rows[0]).toMatchObject({ text: 'Разбери архив', queued: true });
    expect(rows[0].files?.map((f) => f.path)).toEqual([zipPath]);
  });
});

describe('HTTP end-to-end chat file upload, serving & security (T-405)', () => {
  let root: string;
  let home: string;
  let settingsFile: string;
  let srv: RunningServer;
  let base: string;
  let pty: FakePty;
  const journals = new Map<string, FakeJournal>();
  const savedClaudeBin = process.env.QED_CLAUDE_BIN;

  beforeAll(async () => {
    root = makeRepo('qed-t405-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t405-home-'));
    settingsFile = path.join(home, 'settings.json');
    process.env.QED_CLAUDE_BIN = FAKE_CLAUDE;
    pty = new FakePty();
    srv = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: pty as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      watch: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        const sid = path.basename(o.file, path.extname(o.file));
        journals.set(sid, j);
        return j;
      },
    });
    base = `http://127.0.0.1:${srv.port}`;
  });

  afterAll(async () => {
    await srv.close();
    if (savedClaudeBin === undefined) delete process.env.QED_CLAUDE_BIN;
    else process.env.QED_CLAUDE_BIN = savedClaudeBin;
    for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true });
  });

  async function openSession(loose = false): Promise<{ id: string; journal: FakeJournal; cwd: string }> {
    const created = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: null, loose, cols: 100, rows: 30 });
    expect(created.status, created.text).toBe(201);
    const id = created.body.session.session_id;
    const owner = srv.app.openChat(id)!;
    await srv.app.chat.whenReady(owner);
    const journal = journals.get(owner)!;
    expect(journal).toBeTruthy();
    return { id: owner, journal, cwd: created.body.session.cwd };
  }

  it('saves uploaded files, passes paths to agent, serves via viewer with sandbox, and enforces strict session isolation', async () => {
    const { id: sessA, journal: jA, cwd: cwdA } = await openSession(false);
    const { id: sessB, journal: jB } = await openSession(false);

    const htmlBuf = Buffer.from('<!doctype html><html><body><h1>Отчёт</h1></body></html>', 'utf8');
    const txtBuf = Buffer.from('Строка 1\nСтрока 2\n', 'utf8');

    const chatPath = (id: string) => `${ROUTES.sessions}/${encodeURIComponent(id)}/chat`;

    // Validation refusals
    const badEsc = await api(base, 'POST', chatPath(sessA), { key: 'esc', files: [{ name: 'a.txt', data: '' }] });
    expect(badEsc.status).toBe(400);
    const badEmpty = await api(base, 'POST', chatPath(sessA), { text: '   ', files: [] });
    expect(badEmpty.status).toBe(400);

    // Send mixed: text + PNG image + HTML file + TXT file
    const sent = await api(base, 'POST', chatPath(sessA), {
      text: 'Проверь макет и лог',
      images: [b64(PNG)],
      files: [
        { name: 'Макет.html', mime: 'text/html', data: b64(htmlBuf) },
        { name: 'debug.txt', mime: 'text/plain', data: b64(txtBuf) },
      ],
    });
    expect(sent.status, sent.text).toBe(204);

    // Verify files exist inside session's sandbox-accessible uploads directory
    const sessDir = chatUploadsSessionDir(cwdA, sessA);
    const batches = fs.readdirSync(sessDir);
    expect(batches).toHaveLength(1);
    const savedHtml = path.join(sessDir, batches[0], 'Макет.html');
    const savedTxt = path.join(sessDir, batches[0], 'debug.txt');
    expect(sha256(fs.readFileSync(savedHtml))).toBe(sha256(htmlBuf));
    expect(sha256(fs.readFileSync(savedTxt))).toBe(sha256(txtBuf));

    // Verify PTY received `<qed-files>` with backtick-quoted paths AND native image path
    const written = pty.writes
      .filter((w) => w.id === sessA)
      .map((w) => w.data)
      .join('');
    expect(written).toContain('<qed-files>');
    expect(written).toContain(`\`${savedHtml}\``);
    expect(written).toContain(`\`${savedTxt}\``);
    expect(written).toContain('.png');

    // Emit journal user item (as Claude Code writes back)
    const userItem: ChatUserItem = {
      kind: 'user',
      id: 'u-upload-1',
      at: new Date().toISOString(),
      text: 'Проверь макет и лог',
      images: 1,
      files: [
        { path: savedHtml, name: 'Макет.html', size: htmlBuf.length, kind: 'page' },
        { path: savedTxt, name: 'debug.txt', size: txtBuf.length, kind: 'file' },
      ],
    };
    jA.push([{ op: 'put', item: userItem }]);

    // Own session can read both HTML (with CSP sandbox) and TXT byte-for-byte
    const resHtml = await fetch(`${base}${chatFileUrl(sessA, savedHtml, false, undefined, 'u-upload-1')}`);
    expect(resHtml.status).toBe(200);
    expect(resHtml.headers.get('content-type')).toContain('text/html');
    expect(resHtml.headers.get('content-security-policy')).toContain('sandbox');
    expect(sha256(Buffer.from(await resHtml.arrayBuffer()))).toBe(sha256(htmlBuf));

    const resTxt = await fetch(`${base}${chatFileUrl(sessA, savedTxt, false, undefined, 'u-upload-1')}`);
    expect(resTxt.status).toBe(200);
    expect(sha256(Buffer.from(await resTxt.arrayBuffer()))).toBe(sha256(txtBuf));

    // Foreign session cannot access sessA's upload even if its own journal cites the path
    jB.push([
      {
        op: 'put',
        item: {
          kind: 'user',
          id: 'u-forged-b',
          at: new Date().toISOString(),
          text: '',
          files: [{ path: savedHtml, name: 'Макет.html', size: htmlBuf.length, kind: 'page' }],
        },
      },
    ]);
    const foreignRes = await fetch(`${base}${chatFileUrl(sessB, savedHtml, false, undefined, 'u-forged-b')}`);
    expect(foreignRes.status).toBe(404);

    // User item referencing an arbitrary file outside own upload dir is denied
    const outside = path.join(cwdA, 'outside-secret.txt');
    fs.writeFileSync(outside, 'secret');
    jA.push([
      {
        op: 'put',
        item: {
          kind: 'user',
          id: 'u-forged-outside',
          at: new Date().toISOString(),
          text: '',
          files: [{ path: outside, name: 'outside-secret.txt', size: 6, kind: 'file' }],
        },
      },
    ]);
    const forgedOutRes = await fetch(`${base}${chatFileUrl(sessA, outside, false, undefined, 'u-forged-outside')}`);
    expect(forgedOutRes.status).toBe(404);

    // MCP `attach_file` still blocks `.qed/sessions/uploads/` (bypass is strictly limited to `kind === 'user'`)
    const mcpRes = await fetch(`${base}${ROUTES.mcp}?session=${encodeURIComponent(sessA)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'attach_file', arguments: { files: [savedTxt] } },
      }),
    });
    const mcpJson = (await mcpRes.json()) as { result?: { isError?: boolean } };
    expect(mcpJson.result?.isError).toBe(true);
  });

  it('supports uploading and serving files in a loose chat inside QED home directory', async () => {
    const { id: looseId, journal: jLoose, cwd: looseCwd } = await openSession(true);
    const dataBuf = Buffer.from('{"ok":true}\n', 'utf8');
    const sent = await api(base, 'POST', `${ROUTES.sessions}/${encodeURIComponent(looseId)}/chat`, {
      files: [{ name: 'payload.json', mime: 'application/json', data: b64(dataBuf) }],
    });
    expect(sent.status, sent.text).toBe(204);

    const sessDir = chatUploadsSessionDir(looseCwd, looseId);
    const [batch] = fs.readdirSync(sessDir);
    const savedJson = path.join(sessDir, batch, 'payload.json');
    expect(fs.existsSync(savedJson)).toBe(true);

    jLoose.push([
      {
        op: 'put',
        item: {
          kind: 'user',
          id: 'u-loose-1',
          at: new Date().toISOString(),
          text: '',
          files: [{ path: savedJson, name: 'payload.json', size: dataBuf.length, kind: 'file' }],
        },
      },
    ]);
    const res = await fetch(`${base}${chatFileUrl(looseId, savedJson, false, undefined, 'u-loose-1')}`);
    expect(res.status).toBe(200);
    expect(sha256(Buffer.from(await res.arrayBuffer()))).toBe(sha256(dataBuf));
  });
});
