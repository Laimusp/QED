/**
 * Serving user-attached chat images across Claude Code, Codex, Antigravity, queued uploads, and HTTP (T-329).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { chatImageUrl, type ChatAgent, type ChatItem, type ChatJournalState, type ChatOp } from '../../shared/api.js';
import { AgyChat } from '../agy/chat.js';
import type { AgyEntry } from '../agy/journal.js';
import { CodexChat, type CodexHistory } from '../codex/chat.js';
import { startServer, type RunningServer } from '../serve.js';
import { FakePty, makeRepo, noRunner } from '../chat-testkit.js';
import { CWD, Journal, SESSION, tmpDir } from './lines-testkit.js';
import { ChatHub } from './hub.js';
import { createJournalChat } from './journal.js';
import { extractUserImage } from './parse.js';
import type { JournalChat, UserImageBytes } from './types.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1')]);
const b64 = (b: Buffer) => b.toString('base64');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function mkDir(prefix = 'qed-userimg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('extractUserImage (Claude Code journal lines)', () => {
  it('extracts base64 images from user and queued_command lines, recovers glued lines, and rejects non-images', () => {
    const j = new Journal();
    const userLine = j.human([
      { type: 'text', text: 'смотри на два снимка[Image #1] [Image #2]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(PNG) } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(JPG) } },
    ]);
    expect(extractUserImage(userLine, 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(extractUserImage(userLine, 1)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
    expect(extractUserImage(userLine, 2)).toBeNull();
    expect(extractUserImage(userLine, -1)).toBeNull();

    const queuedLine = j.queued([
      { type: 'text', text: '[Image #3]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: b64(GIF) } },
    ]);
    expect(extractUserImage(queuedLine, 0)).toEqual({ bytes: GIF, mime: 'image/gif' });

    // Glued after a truncated previous record
    expect(extractUserImage(`{"parentUuid":"cut-off${userLine}`, 1)).toEqual({ bytes: JPG, mime: 'image/jpeg' });

    // Forged HTML/SVG disguised as image/png must be rejected by magic bytes
    const forged = j.human([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(Buffer.from('<html>xss</html>')) } }]);
    expect(extractUserImage(forged, 0)).toBeNull();
  });
});

describe('SessionJournal.userImage (Claude Code)', () => {
  it('reads exact byte spans after multi-byte UTF-8 lines, survives /clear, and denies rewound items', async () => {
    const dir = tmpDir();
    const file1 = path.join(dir, `${SESSION}.jsonl`);
    const j1 = new Journal();
    const line1 = j1.human('Привет, много байтов кириллицы в первой строке: ёлка, щука, подъезд!');
    const imgLine1 = j1.human([
      { type: 'text', text: 'вот два фото[Image #1] [Image #2]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(PNG) } },
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: b64(WEBP) } },
    ]);
    const id1 = j1.lastUuid!;
    const droppedLine = j1.human([
      { type: 'text', text: 'откаченная[Image #3]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(JPG) } },
    ]);
    const droppedId = j1.lastUuid!;
    // Branching from id1 drops `droppedId`
    j1.lastUuid = id1;
    const branchLine = j1.human('новая ветка');
    fs.writeFileSync(file1, `${[line1, imgLine1, droppedLine, branchLine].join('\n')}\n`, 'utf8');

    const chat = createJournalChat({ file: file1, cwd: CWD, pollMs: 20, onOps: () => {} });
    cleanups.push(() => chat.stop());
    await chat.start();

    expect(await chat.userImage?.(id1, 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await chat.userImage?.(id1, 1)).toEqual({ bytes: WEBP, mime: 'image/webp' });
    expect(await chat.userImage?.(id1, 2)).toBeNull();
    // Rewound/branched-away message is no longer in items -> not served
    expect(await chat.userImage?.(droppedId, 0)).toBeNull();

    // /clear switches journal file; old message's images remain servable alongside new ones
    const file2 = path.join(dir, '22222222-2222-4222-8222-222222222222.jsonl');
    const j2 = new Journal({ session: '22222222-2222-4222-8222-222222222222' });
    const imgLine2 = j2.human([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(JPG) } }]);
    const id2 = j2.lastUuid!;
    fs.writeFileSync(file2, `${imgLine2}\n`, 'utf8');
    chat.switchFile(file2);
    await chat.readNow?.();

    expect(await chat.userImage?.(id1, 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await chat.userImage?.(id2, 0)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
  });
});

describe('ChatHub.userImage (journal + queued upload fallback)', () => {
  it('serves queued image messages from noteSentImages in order even with identical empty text', async () => {
    const dir = mkDir();
    const p1 = path.join(dir, '1.png');
    const p2 = path.join(dir, '2.jpg');
    fs.writeFileSync(p1, PNG);
    fs.writeFileSync(p2, JPG);

    const now = new Date().toISOString();
    const rows: ChatItem[] = [
      { kind: 'user', id: 'queue:1', at: now, text: '', queued: true, images: 1 },
      { kind: 'user', id: 'queue:2', at: now, text: '', queued: true, images: 1 },
      { kind: 'user', id: 'settled:1', at: now, text: 'from journal', images: 1 },
    ];
    const journalImg: UserImageBytes = { bytes: GIF, mime: 'image/gif' };
    const stubJournal: JournalChat = {
      start: async () => {},
      stop: () => {},
      items: () => rows,
      agents: (): ChatAgent[] => [],
      journal: (): ChatJournalState => 'ok',
      model: () => undefined,
      mode: () => undefined,
      switchFile: () => {},
      file: () => 'fake',
      agentItems: async () => null,
      userImage: async (id, idx) => (id === 'settled:1' && idx === 0 ? journalImg : null),
    };

    const hub = new ChatHub({ createJournal: () => stubJournal });
    cleanups.push(() => hub.shutdown());
    hub.open('s1', { cwd: CWD, file: 'fake', follow: true, pty: true });
    await hub.whenReady('s1');
    hub.noteSentImages('s1', '', [p1], Date.parse(now));
    hub.noteSentImages('s1', '', [p2], Date.parse(now) + 10);

    expect(await hub.userImage('settled:1' as never, 'x', 0)).toBeNull();
    expect(await hub.userImage('s1', 'settled:1', 0)).toEqual(journalImg);
    expect(await hub.userImage('s1', 'queue:1', 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await hub.userImage('s1', 'queue:2', 0)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
    expect(await hub.userImage('s1', 'queue:1', 1)).toBeNull();
  });
});

describe('CodexChat.userImage', () => {
  it('serves localImage files and data URLs, rejects non-image files, and survives thread switch', async () => {
    const dir = mkDir();
    const imgPath = path.join(dir, 'shot.png');
    const txtPath = path.join(dir, 'secret.txt');
    fs.writeFileSync(imgPath, PNG);
    fs.writeFileSync(txtPath, 'not-an-image');

    const history1: CodexHistory = {
      turns: [{ id: 't1', status: 'completed', startedAt: 1_700_000_000 }],
      items: [
        {
          turnId: 't1',
          item: {
            type: 'userMessage',
            id: 'u1',
            content: [
              { type: 'text', text: 'two pics' },
              { type: 'localImage', path: imgPath },
              { type: 'image', url: `data:image/jpeg;base64,${b64(JPG)}` },
              { type: 'localImage', path: txtPath },
            ],
            startedAtMs: 1_700_000_000_000,
            completedAtMs: 1_700_000_000_000,
          },
        },
      ],
    };
    const history2: CodexHistory = { turns: [], items: [] };
    const histories: Record<string, CodexHistory> = { 'thr-1': history1, 'thr-2': history2 };

    const chat = new CodexChat({
      file: 'codex:s1',
      cwd: CWD,
      thread: 'thr-1',
      source: {
        history: async (tid) => histories[tid] ?? null,
        items: async () => null,
        subscribe: () => () => {},
      },
      onOps: () => {},
    });
    cleanups.push(() => chat.stop());
    await chat.start();

    expect(await chat.userImage('u1', 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await chat.userImage('u1', 1)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
    // Non-image file at localImage path is rejected
    expect(await chat.userImage('u1', 2)).toBeNull();
    expect(await chat.userImage('u1', 3)).toBeNull();

    // After /clear to a new thread, old thread's user images stay servable
    await chat.setThread('thr-2');
    expect(await chat.userImage('u1', 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await chat.userImage('u1', 1)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
  });
});

describe('AgyChat.userImage', () => {
  it('serves prompt images across session/load replay and TUI user_message_chunk images without duplication', async () => {
    const dir = mkDir();
    const journal = path.join(dir, 'agy.jsonl');
    const sid = 'agy-conv-1';
    const e = (s: number, d: AgyEntry['d'], m: Record<string, unknown>): AgyEntry => ({ s, t: 1_700_000_000_000 + s * 1000, d, m });
    const entries: AgyEntry[] = [
      e(1, 'c', { jsonrpc: '2.0', id: '1', method: 'session/new', params: { cwd: CWD } }),
      e(2, 'a', { jsonrpc: '2.0', id: '1', result: { sessionId: sid } }),
      e(3, 'c', {
        jsonrpc: '2.0',
        id: '2',
        method: 'session/prompt',
        params: {
          sessionId: sid,
          prompt: [
            { type: 'text', text: 'Кириллица перед картинками' },
            { type: 'image', mimeType: 'image/png', data: b64(PNG) },
            { type: 'image', mimeType: 'image/jpeg', data: b64(JPG) },
          ],
        },
      }),
      e(4, 'a', { jsonrpc: '2.0', id: '2', result: { stopReason: 'end_turn' } }),
      // session/load replays u:3 with empty image data plus a new TUI message with embedded chunk data
      e(5, 'h', { jsonrpc: '2.0', id: 'L1', method: 'session/load', params: { sessionId: sid, cwd: CWD } }),
      e(6, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Кириллица перед картинками' } } } }),
      e(7, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/png', data: '' } } } }),
      e(8, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/jpeg', data: '' } } } }),
      e(9, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'из терминала' } } } }),
      e(10, 'a', { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'user_message_chunk', content: { type: 'image', mimeType: 'image/gif', data: b64(GIF) } } } }),
      e(11, 'a', { jsonrpc: '2.0', id: 'L1', result: { sessionId: sid } }),
    ];
    fs.writeFileSync(journal, `${entries.map((x) => JSON.stringify(x)).join('\n')}\n`, 'utf8');

    const chat = new AgyChat({ file: 'agy:s1', cwd: CWD, journal, pollMs: 1000, onOps: () => {}, files: () => [] });
    cleanups.push(() => chat.stop());
    await chat.start();

    // Prompt images preserved after session/load replay with empty chunk data
    expect(await chat.userImage('u:3', 0)).toEqual({ bytes: PNG, mime: 'image/png' });
    expect(await chat.userImage('u:3', 1)).toEqual({ bytes: JPG, mime: 'image/jpeg' });
    expect(await chat.userImage('u:3', 2)).toBeNull();
    // TUI-replayed image chunk
    expect(await chat.userImage('ru:9', 0)).toEqual({ bytes: GIF, mime: 'image/gif' });
  });
});

describe('HTTP GET|HEAD /api/sessions/:id/image', () => {
  it('serves user images with ETag/304/HEAD and validates query parameters', async () => {
    const repo = makeRepo('qed-http-img-repo-');
    cleanups.push(() => fs.rmSync(repo, { recursive: true, force: true }));
    const home = mkDir('qed-http-img-home-');
    const jDir = mkDir('qed-http-img-j-');
    const jFile = path.join(jDir, 'real.jsonl');
    const j = new Journal();
    const line = j.human([
      { type: 'text', text: 'два вложения[Image #1] [Image #2]' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64(PNG) } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64(JPG) } },
    ]);
    const itemId = j.lastUuid!;
    fs.writeFileSync(jFile, `${line}\n`, 'utf8');

    const pty = new FakePty();
    const srv: RunningServer = await startServer({
      root: repo,
      port: 0,
      host: '127.0.0.1',
      home,
      pty,
      runner: noRunner,
      createJournal: (o) => createJournalChat({ ...o, file: jFile, pollMs: 20 }),
      noLink: true,
    });
    cleanups.push(() => srv.close());
    const base = `http://127.0.0.1:${srv.port}`;
    const hdr = { origin: base };

    const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { ...hdr, 'content-type': 'application/json' }, body: JSON.stringify({ task: null }) });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { session_id: string } };
    const sid = session.session_id;

    // 200 GET image 0
    const r0 = await fetch(`${base}${chatImageUrl(sid, itemId, 0)}`, { headers: hdr });
    expect(r0.status).toBe(200);
    expect(r0.headers.get('content-type')).toBe('image/png');
    expect(r0.headers.get('x-content-type-options')).toBe('nosniff');
    const etag = r0.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(Buffer.from(await r0.arrayBuffer())).toEqual(PNG);

    // 304 on matching ETag
    const r304 = await fetch(`${base}${chatImageUrl(sid, itemId, 0)}`, { headers: { ...hdr, 'if-none-match': etag! } });
    expect(r304.status).toBe(304);

    // HEAD returns headers and empty body
    const rHead = await fetch(`${base}${chatImageUrl(sid, itemId, 1)}`, { method: 'HEAD', headers: hdr });
    expect(rHead.status).toBe(200);
    expect(rHead.headers.get('content-type')).toBe('image/jpeg');
    expect(Number(rHead.headers.get('content-length'))).toBe(JPG.length);
    expect((await rHead.arrayBuffer()).byteLength).toBe(0);

    // 404 out of range / unknown item
    const r404 = await fetch(`${base}${chatImageUrl(sid, itemId, 5)}`, { headers: hdr });
    expect(r404.status).toBe(404);

    // 400 missing item or negative index
    const r400a = await fetch(`${base}/api/sessions/${encodeURIComponent(sid)}/image?index=0`, { headers: hdr });
    expect(r400a.status).toBe(400);
    const r400b = await fetch(`${base}/api/sessions/${encodeURIComponent(sid)}/image?item=${encodeURIComponent(itemId)}&index=-1`, { headers: hdr });
    expect(r400b.status).toBe(400);
  });
});
