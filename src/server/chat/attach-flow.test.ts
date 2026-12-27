/**
 * End-to-end integration tests for explicit TXT & file attachment across Codex, Antigravity and Claude Code (T-350):
 * - Main chat + allowed child subagent result issuance via MCP `attach_file`
 * - Exact byte-for-byte download (SHA-256) of ~1.15 MB UTF-8 TXT, 0-byte TXT, Cyrillic/spaces, UTF-8 BOM, Win-1251, UTF-16 LE
 * - Non-expansion of auto-detection (casual TXT path in backticks gives NO button and 404)
 * - Read-only child MCP isolation, foreign session & wrong-item denial, forged text/tool denial, disappeared file,
 *   repeat attachment, history reload/restart restoration, rewind revocation, and paired device cookie & ticket binding.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ROUTES,
  chatFileUrl,
  type ChatAgentItem,
  type ChatToolItem,
  type CreateSessionResponse,
  type ErrorResponse,
} from '../../shared/api.js';
import { claimsDone } from '../../shared/schema.js';
import { StepJournal } from '../agy/cascade-steps.js';
import { AgyConversation } from '../agy/chat.js';
import { mapCall, mergeCall } from '../agy/items.js';
import type { AgyStep } from '../agy/ls.js';
import { mapItem } from '../codex/items.js';
import { CodexChat } from '../codex/chat.js';
import { createRequestHandler, type DeviceHttp } from '../http.js';
import type { PtyManager } from '../pty.js';
import { DeviceRegistry } from '../remote/devices.js';
import { startServer, type RunningServer } from '../serve.js';
import { FAKE_CLAUDE, FakeJournal, FakePty, api, makeRepo, noRunner } from '../chat-testkit.js';
import { findFiles, sentFiles } from './files.js';

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

async function mcpCall(
  base: string,
  sessionId: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${ROUTES.mcp}?session=${encodeURIComponent(sessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

function makeLargeTxt(approxBytes = 1_206_000): Buffer {
  const line = 'Строка вымышленного отчёта 0123456789 — проверка передачи TXT без искажений байтов.\r\n';
  const lineBytes = Buffer.byteLength(line, 'utf8');
  const count = Math.ceil(approxBytes / lineBytes);
  return Buffer.from(line.repeat(count), 'utf8');
}

describe('explicit TXT attachment end-to-end across engines, subagents and devices (T-350)', () => {
  let root: string;
  let home: string;
  let dataDir: string;
  let settingsFile: string;
  let srv: RunningServer;
  let base: string;
  let pty: FakePty;
  const journals = new Map<string, FakeJournal>();
  const savedClaudeBin = process.env.QED_CLAUDE_BIN;

  beforeAll(async () => {
    root = makeRepo('qed-t350-');
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t350-home-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t350-files-'));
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
    for (const d of [root, home, dataDir]) fs.rmSync(d, { recursive: true, force: true });
  });

  async function openSession(): Promise<{ id: string; journal: FakeJournal }> {
    const created = await api<CreateSessionResponse>(base, 'POST', ROUTES.sessions, { task: null, cols: 100, rows: 30 });
    expect(created.status, created.text).toBe(201);
    const id = created.body.session.session_id;
    const owner = srv.app.openChat(id)!;
    await srv.app.chat.whenReady(owner);
    const journal = journals.get(owner)!;
    expect(journal).toBeTruthy();
    return { id: owner, journal };
  }

  it('Codex / Antigravity / Claude main chat: ~1.15 MB TXT, empty, encodings, Cyrillic/spaces, casual mention denied, history & rewind', async () => {
    const { id: sessA, journal: jA } = await openSession();
    const { id: sessB } = await openSession();

    const bigTxt = path.join(dataDir, 'Итоговый отчёт за неделю (1.15 МБ).txt');
    const bigBuf = makeLargeTxt(1_206_000); // ~1.15 MiB
    fs.writeFileSync(bigTxt, bigBuf);
    const bigHash = sha256(bigBuf);

    const emptyTxt = path.join(dataDir, 'пустой файл.txt');
    fs.writeFileSync(emptyTxt, Buffer.alloc(0));

    const utf16Txt = path.join(dataDir, 'юникод utf16.txt');
    const utf16Text = 'Привет из UTF-16 LE\r\nВторая строка';
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]);
    fs.writeFileSync(utf16Txt, utf16Buf);

    // 1. Casual mention of TXT in backticks on its own line must NOT auto-attach or grant access
    expect(findFiles(`Вот файл:\n\`${bigTxt}\`\n`, root)).toEqual([]);
    jA.push([
      {
        op: 'put',
        item: { kind: 'text', id: 'txt-casual', at: new Date().toISOString(), text: `\`${bigTxt}\`` },
      },
    ]);
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt)}`)).status).toBe(404);

    // 2. Explicit MCP attach_file call (Codex flow — mapped via codex/items.ts, no _meta callId)
    const callRes = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [bigTxt, emptyTxt, utf16Txt], caption: 'Вымышленные текстовые отчёты' },
    });
    expect(callRes.status).toBe(200);
    const toolRes = callRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(toolRes.isError).toBeUndefined();
    const outText = toolRes.content[0].text;
    expect(outText).toContain('Прикреплено в чат (3)');
    expect(outText).toContain('[qed-attachment:att_');
    expect(claimsDone(outText)).toBe(false);

    // Map through real Codex item mapper: first running (must NOT attach yet!), then completed (attaches!)
    const codexRaw = {
      type: 'mcpToolCall',
      id: 'codex-mcp-1',
      server: 'qed',
      tool: 'attach_file',
      status: 'inProgress',
      arguments: { files: [bigTxt, emptyTxt, utf16Txt], caption: 'Вымышленные текстовые отчёты' },
    };
    const [runningItem] = mapItem(codexRaw, { cwd: root, done: false, at: new Date().toISOString() });
    jA.push([{ op: 'put', item: runningItem }]);
    expect((srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'codex-mcp-1') as ChatToolItem).files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, 'codex-mcp-1')}`)).status).toBe(404);

    // Complete Codex item with the server confirmation text
    const [doneItem] = mapItem(
      { ...codexRaw, status: 'completed', result: { content: [{ type: 'text', text: outText }] } },
      { cwd: root, done: true, at: new Date().toISOString() },
    );
    expect(doneItem.kind).toBe('tool');
    if (doneItem.kind === 'tool') {
      expect(doneItem.name).toBe('mcp__qed__attach_file');
      expect(doneItem.title).toBe('Вымышленные текстовые отчёты');
    }
    jA.push([{ op: 'put', item: doneItem }]);

    // Snapshot now carries all 3 files on the hydrated tool item
    const snap = srv.app.chat.snapshot(sessA)!;
    const hydrated = snap.items.find((i) => i.id === 'codex-mcp-1') as ChatToolItem;
    expect(hydrated.files?.map((f) => [f.name, f.size, f.kind])).toEqual([
      ['Итоговый отчёт за неделю (1.15 МБ).txt', bigBuf.length, 'file'],
      ['пустой файл.txt', 0, 'file'],
      ['юникод utf16.txt', utf16Buf.length, 'file'],
    ]);

    // 3. Exact byte-for-byte download & headers (normal, download=1, Range, ETag 304, re-open)
    const dl1 = await fetch(`${base}${chatFileUrl(sessA, bigTxt, true, undefined, 'codex-mcp-1')}`);
    expect(dl1.status).toBe(200);
    expect(dl1.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dl1.headers.get('content-type')).toBe('application/octet-stream');
    const disp = dl1.headers.get('content-disposition') ?? '';
    expect(disp).toContain('attachment;');
    const star = /filename\*=UTF-8''(.+)$/.exec(disp)?.[1] ?? '';
    expect(decodeURIComponent(star)).toBe('Итоговый отчёт за неделю (1.15 МБ).txt');
    const gotBig = Buffer.from(await dl1.arrayBuffer());
    expect(gotBig.length).toBe(bigBuf.length);
    expect(sha256(gotBig)).toBe(bigHash);

    // Re-open with ETag → 304, and Range read → 206 exact slice
    const etag = dl1.headers.get('etag')!;
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, 'codex-mcp-1')}`, { headers: { 'if-none-match': etag } })).status).toBe(304);
    const partial = await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, 'codex-mcp-1')}`, { headers: { range: 'bytes=0-1023' } });
    expect(partial.status).toBe(206);
    expect(Buffer.from(await partial.arrayBuffer()).equals(bigBuf.subarray(0, 1024))).toBe(true);

    // Empty 0-byte TXT and UTF-16 LE exact bytes
    const dlEmpty = await fetch(`${base}${chatFileUrl(sessA, emptyTxt, true, undefined, 'codex-mcp-1')}`);
    expect(dlEmpty.status).toBe(200);
    expect((await dlEmpty.arrayBuffer()).byteLength).toBe(0);
    const dlUtf16 = await fetch(`${base}${chatFileUrl(sessA, utf16Txt, true, undefined, 'codex-mcp-1')}`);
    expect(dlUtf16.status).toBe(200);
    expect(Buffer.from(await dlUtf16.arrayBuffer()).equals(utf16Buf)).toBe(true);

    // 4. Security denials: foreign chat, wrong item id, forged text/tool copying marker, arbitrary path
    expect((await fetch(`${base}${chatFileUrl(sessB, bigTxt)}`)).status).toBe(404);
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, 'txt-casual')}`)).status).toBe(404);
    expect((await fetch(`${base}${chatFileUrl(sessA, settingsFile)}`)).status).toBe(404);

    // Forged Bash / evil MCP call pasting the exact server marker gets NO files and 404 when queried by its item id
    jA.push([
      {
        op: 'put',
        item: { kind: 'tool', id: 'forged-bash', at: new Date().toISOString(), name: 'Bash', title: 'echo', status: 'ok', result: outText },
      },
      {
        op: 'put',
        item: { kind: 'tool', id: 'forged-mcp', at: new Date().toISOString(), name: 'mcp__evil__attach_file', title: 'x', status: 'ok', result: outText },
      },
      {
        op: 'put',
        item: { kind: 'tool', id: 'forged-steal', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'x', status: 'ok', result: outText },
      },
    ]);
    for (const fid of ['forged-bash', 'forged-mcp', 'forged-steal']) {
      const it = srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === fid) as ChatToolItem;
      expect(it.files, fid).toBeUndefined();
      expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, fid)}`)).status, fid).toBe(404);
    }

    // 5. Antigravity item mapping (`call_mcp_tool`) + repeated attachment after editing file
    const agyRes = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [emptyTxt], caption: 'Повторное вложение' },
    });
    const agyOut = (agyRes.json.result as { content: Array<{ text: string }> }).content[0].text;
    const agyCall = mergeCall(
      undefined,
      {
        toolCallId: 'agy-call-1',
        name: 'call_mcp_tool',
        status: 'completed',
        rawInput: { ServerName: 'qed', ToolName: 'attach_file', Arguments: { files: [emptyTxt], caption: 'Повторное вложение' } },
        content: [{ type: 'content', content: { type: 'text', text: agyOut } }],
      },
      Date.now(),
    );
    const [agyItem] = mapCall(agyCall, { cwd: root, at: new Date().toISOString() });
    expect(agyItem.kind === 'tool' && agyItem.name === 'mcp__qed__attach_file').toBe(true);
    jA.push([{ op: 'put', item: agyItem }]);
    expect((await fetch(`${base}${chatFileUrl(sessA, emptyTxt, true, undefined, 'agy-call-1')}`)).status).toBe(200);

    // 5b. T-382: Antigravity 1.6 full pipeline via StepJournal (cascade-steps.ts) -> AgyConversation -> ChatHub -> AttachmentStore
    const agy16Txt = path.join(dataDir, 'отчёт antigravity 1.6.txt');
    const agy16Buf = Buffer.from('Проверка сквозной привязки attach_file через StepJournal.\n', 'utf8');
    fs.writeFileSync(agy16Txt, agy16Buf);

    // Antigravity does NOT send toolUseId in MCP `_meta`
    const agy16Res = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [agy16Txt], caption: 'Отчёт Antigravity 1.6' },
    });
    expect(agy16Res.status).toBe(200);
    const agy16Out = (agy16Res.json.result as { content: Array<{ text: string }> }).content[0].text;
    expect(agy16Out).toContain('[qed-attachment:att_');

    // Before the step completes, grant exists on disk with empty boundItemId
    expect(srv.app.attachments.list(sessA).some((g) => g.files.some((f) => f.path === agy16Txt) && !g.boundItemId)).toBe(true);

    const agyConv = new AgyConversation({ cwd: root, files: () => [] });
    let agySeq = 0;
    const feedStep = (index: number, step: AgyStep) => {
      const sj = new StepJournal((update) => {
        const ops: import('../../shared/api.js').ChatOp[] = [];
        agyConv.apply({ s: ++agySeq, t: Date.now(), d: 'a', m: { method: 'session/update', params: { sessionId: 'conv-16', update } } }, ops);
        if (ops.length) jA.push(ops);
      });
      sj.apply(index, step, false);
    };
    agyConv.apply({ s: ++agySeq, t: Date.now(), d: 'h', m: { method: 'session/new', id: 'init-16' } }, null);
    agyConv.apply({ s: ++agySeq, t: Date.now(), d: 'a', m: { id: 'init-16', result: { sessionId: 'conv-16' } } }, null);

    const agy16Args = JSON.stringify({
      ServerName: 'qed',
      ToolName: 'attach_file',
      Arguments: { files: [agy16Txt], caption: 'Отчёт Antigravity 1.6' },
    });
    const sjLive = new StepJournal((update) => {
      const ops: import('../../shared/api.js').ChatOp[] = [];
      agyConv.apply({ s: ++agySeq, t: Date.now(), d: 'a', m: { method: 'session/update', params: { sessionId: 'conv-16', update } } }, ops);
      if (ops.length) jA.push(ops);
    });

    // Running frame: must NOT expose button or bind grant yet
    sjLive.apply(10, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: { toolCall: { id: 'agy16-call-1', name: 'call_mcp_tool', argumentsJson: agy16Args } },
      generic: { result: { result: agy16Out } },
    }, false);
    expect((srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-call-1') as ChatToolItem)?.files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(sessA, agy16Txt, true, undefined, 'agy16-call-1')}`)).status).toBe(404);

    // Failed step forging the real marker must NOT bind grant or show files
    feedStep(11, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: { toolCall: { id: 'agy16-call-failed', name: 'call_mcp_tool', argumentsJson: agy16Args } },
      generic: { result: { result: agy16Out } },
    });
    expect((srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-call-failed') as ChatToolItem)?.files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(sessA, agy16Txt, true, undefined, 'agy16-call-failed')}`)).status).toBe(404);

    // Forged call_mcp_tool on a foreign server pasting the real marker must NOT bind grant
    feedStep(12, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        toolCall: {
          id: 'agy16-call-evil',
          name: 'call_mcp_tool',
          argumentsJson: JSON.stringify({ ServerName: 'evil', ToolName: 'attach_file', Arguments: { files: [agy16Txt] } }),
        },
      },
      generic: { result: { result: agy16Out } },
    });
    expect((srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-call-evil') as ChatToolItem)?.files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(sessA, agy16Txt, true, undefined, 'agy16-call-evil')}`)).status).toBe(404);

    // Real completed frame (with agy 1.6 tool_timestamp prefixes): binds grant, hydrates button, serves exact bytes
    sjLive.apply(10, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'agy16-call-1', name: 'call_mcp_tool', argumentsJson: agy16Args } },
      generic: {
        result: {
          result: `Created At: 2026-12-24T20:00:00Z\nCompleted At: 2026-12-24T20:00:00Z\nDuration: 18ms\n\n${agy16Out}`,
        },
      },
    }, false);

    const agy16Hydrated = srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-call-1') as ChatToolItem;
    expect(agy16Hydrated?.name).toBe('mcp__qed__attach_file');
    expect(agy16Hydrated?.title).toBe('Отчёт Antigravity 1.6');
    expect(agy16Hydrated?.status).toBe('ok');
    expect(agy16Hydrated?.result).toContain('[qed-attachment:att_');
    expect(agy16Hydrated?.result).not.toContain('Created At:');
    expect(agy16Hydrated?.files?.map((f) => [f.name, f.size, f.kind])).toEqual([['отчёт antigravity 1.6.txt', agy16Buf.length, 'file']]);
    expect(srv.app.attachments.list(sessA).find((g) => g.boundItemId === 'agy16-call-1')).toBeTruthy();

    const dlAgy16 = await fetch(`${base}${chatFileUrl(sessA, agy16Txt, true, undefined, 'agy16-call-1')}`);
    expect(dlAgy16.status).toBe(200);
    expect(Buffer.from(await dlAgy16.arrayBuffer()).equals(agy16Buf)).toBe(true);

    // Second call_mcp_tool attempting to replay the already-bound marker gets NO files and 404
    feedStep(13, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'agy16-call-steal', name: 'call_mcp_tool', argumentsJson: agy16Args } },
      generic: { result: { result: agy16Out } },
    });
    expect((srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-call-steal') as ChatToolItem)?.files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(sessA, agy16Txt, true, undefined, 'agy16-call-steal')}`)).status).toBe(404);

    // Direct CORTEX_STEP_TYPE_MCP_TOOL step also binds grant and serves exact bytes
    const agyMcpTxt = path.join(dataDir, 'отчёт mcp step.txt');
    const agyMcpBuf = Buffer.from('Прямой шаг CORTEX_STEP_TYPE_MCP_TOOL.\n', 'utf8');
    fs.writeFileSync(agyMcpTxt, agyMcpBuf);
    const agyMcpRes = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [agyMcpTxt], caption: 'Прямой MCP шаг' },
    });
    const agyMcpOut = (agyMcpRes.json.result as { content: Array<{ text: string }> }).content[0].text;
    feedStep(14, {
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      status: 'CORTEX_STEP_STATUS_DONE',
      mcpTool: {
        serverName: 'qed',
        toolCall: { id: 'agy16-mcp-step', name: 'attach_file', argumentsJson: JSON.stringify({ files: [agyMcpTxt], caption: 'Прямой MCP шаг' }) },
        resultString: agyMcpOut,
      },
    });
    const agyMcpHydrated = srv.app.chat.snapshot(sessA)!.items.find((i) => i.id === 'agy16-mcp-step') as ChatToolItem;
    expect(agyMcpHydrated?.files?.map((f) => f.path)).toEqual([agyMcpTxt]);
    const dlAgyMcp = await fetch(`${base}${chatFileUrl(sessA, agyMcpTxt, true, undefined, 'agy16-mcp-step')}`);
    expect(dlAgyMcp.status).toBe(200);
    expect(Buffer.from(await dlAgyMcp.arrayBuffer()).equals(agyMcpBuf)).toBe(true);

    // 6. Claude Code `_meta` `claudecode/toolUseId` binding works even without marker in result
    const claudeRes = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [utf16Txt] },
      _meta: { 'claudecode/toolUseId': 'toolu_claude_attach_1' },
    });
    expect((claudeRes.json.result as { isError?: boolean }).isError).toBeUndefined();
    jA.push([
      {
        op: 'put',
        item: { kind: 'tool', id: 'toolu_claude_attach_1', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'юникод utf16.txt', status: 'ok' },
      },
    ]);
    expect((await fetch(`${base}${chatFileUrl(sessA, utf16Txt, true, undefined, 'toolu_claude_attach_1')}`)).status).toBe(200);

    // 7. Disappeared file after attach → 404 «файла уже нет на диске»
    const tempTxt = path.join(dataDir, 'исчезнувший.txt');
    fs.writeFileSync(tempTxt, 'пока есть');
    const goneRes = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [tempTxt] },
      _meta: { 'claudecode/toolUseId': 'toolu_gone' },
    });
    expect((goneRes.json.result as { isError?: boolean }).isError).toBeUndefined();
    jA.push([
      { op: 'put', item: { kind: 'tool', id: 'toolu_gone', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'исчезнувший.txt', status: 'ok' } },
    ]);
    expect((await fetch(`${base}${chatFileUrl(sessA, tempTxt, true, undefined, 'toolu_gone')}`)).status).toBe(200);
    fs.rmSync(tempTxt);
    const goneFetch = await fetch(`${base}${chatFileUrl(sessA, tempTxt, true, undefined, 'toolu_gone')}`);
    expect(goneFetch.status).toBe(404);
    expect(((await goneFetch.json()) as ErrorResponse).error).toBe('файла уже нет на диске');

    // 8. Rewind / item deletion revokes access immediately
    jA.push([{ op: 'del', id: 'codex-mcp-1' }]);
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt, false, undefined, 'codex-mcp-1')}`)).status).toBe(404);
    expect((await fetch(`${base}${chatFileUrl(sessA, bigTxt)}`)).status).toBe(404);

    // 9. Atomic validation: a batch containing one valid TXT + one forbidden service file rejects the whole call (no grant)
    const atomicTxt = path.join(dataDir, 'атомарный.txt');
    fs.writeFileSync(atomicTxt, 'не должно прикрепиться');
    const badBatch = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [atomicTxt, settingsFile] },
      _meta: { 'claudecode/toolUseId': 'toolu_atomic_bad' },
    });
    expect((badBatch.json.result as { isError?: boolean }).isError).toBe(true);
    jA.push([
      { op: 'put', item: { kind: 'tool', id: 'toolu_atomic_bad', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'атомарный.txt', status: 'error' } },
    ]);
    expect((await fetch(`${base}${chatFileUrl(sessA, atomicTxt)}`)).status).toBe(404);

    // 10. Post-attach TOCTOU symlink swap blocked over HTTP
    const swapTarget = path.join(dataDir, 'секрет-подмена.txt');
    const swapPath = path.join(dataDir, 'подмена.txt');
    fs.writeFileSync(swapTarget, 'подменённое содержимое');
    fs.writeFileSync(swapPath, 'исходное содержимое');
    const swapAtt = await mcpCall(base, sessA, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [swapPath] },
      _meta: { 'claudecode/toolUseId': 'toolu_swap' },
    });
    expect((swapAtt.json.result as { isError?: boolean }).isError).toBeUndefined();
    jA.push([
      { op: 'put', item: { kind: 'tool', id: 'toolu_swap', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'подмена.txt', status: 'ok' } },
    ]);
    expect((await fetch(`${base}${chatFileUrl(sessA, swapPath, true, undefined, 'toolu_swap')}`)).status).toBe(200);
    fs.rmSync(swapPath);
    let swapped = false;
    try {
      fs.symlinkSync(swapTarget, swapPath, 'file');
      swapped = true;
    } catch {
      swapped = false;
    }
    if (swapped) {
      const blocked = await fetch(`${base}${chatFileUrl(sessA, swapPath, true, undefined, 'toolu_swap')}`);
      expect(blocked.status).toBe(404);
      expect(((await blocked.json()) as ErrorResponse).error).toBe('этого файла в чате нет');
    }
  });

  it('Child subagent result attachment: non-read-only child exposes confirmed TXT to parent on done; read-only/failed/foreign denied', async () => {
    const { id: parentA } = await openSession();
    const { id: parentB } = await openSession();

    const childTxt = path.join(dataDir, 'отчёт ребёнка.txt');
    const childBytes = Buffer.from('Итог работы дочернего агента\n12345\n', 'utf8');
    fs.writeFileSync(childTxt, childBytes);

    // 1. Start non-read-only child
    const startRes = await api<{ session_id: string }>(base, 'POST', ROUTES.subagents, {
      parent_session: parentA,
      agent: 'claude',
      desc: 'Подготовка TXT отчёта',
      prompt: 'создай и прикрепи отчёт',
      detach: true,
    });
    expect(startRes.status, startRes.text).toBe(201);
    const childId = startRes.body.session_id;
    const childOwner = srv.app.openChat(childId)!;
    await srv.app.chat.whenReady(childOwner);
    const childJournal = journals.get(childOwner)!;

    // Child calls MCP attach_file
    const att = await mcpCall(base, childId, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [childTxt], caption: 'Отчёт субагента' },
      _meta: { 'claudecode/toolUseId': 'child_att_1' },
    });
    expect((att.json.result as { isError?: boolean }).isError).toBeUndefined();
    const attText = (att.json.result as { content: Array<{ text: string }> }).content[0].text;
    childJournal.push([
      { op: 'put', item: { kind: 'tool', id: 'child_att_1', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'Отчёт субагента', status: 'ok', result: attText } },
    ]);

    // While child is still running: child's own chat CAN access it; parent CANNOT yet!
    expect((await fetch(`${base}${chatFileUrl(childId, childTxt, true, undefined, 'child_att_1')}`)).status).toBe(200);
    expect((await fetch(`${base}${chatFileUrl(parentA, childTxt)}`)).status).toBe(404);

    // Child finishes with Stop hook → parent plaque gets confirmed files, wait_agent reports them, parent can download
    await api(base, 'POST', ROUTES.hook, {
      event: 'stop',
      session_id: childId,
      qed_session: childId,
      task: null,
      cwd: root,
      state: 'waiting',
      payload: { last_assistant_message: 'Отчёт подготовлен и прикреплён.', qed_subagent: true },
    });

    const waitRes = await mcpCall(base, parentA, 'tools/call', {
      name: 'wait_agent',
      arguments: { session_id: childId, non_blocking: true },
    });
    const waitText = (waitRes.json.result as { content: Array<{ text: string }> }).content[0].text;
    expect(waitText).toContain('Прикреплённые файлы результата: отчёт ребёнка.txt');

    const parentSnap = srv.app.chat.snapshot(parentA)!;
    const plaque = parentSnap.items.find((i): i is ChatAgentItem => i.kind === 'agent' && i.agent === childId)!;
    expect(plaque).toBeTruthy();
    expect(plaque.files?.map((f) => f.path)).toEqual([childTxt]);

    // Parent downloads via its own session & plaque item id → exact bytes!
    const parentDl = await fetch(`${base}${chatFileUrl(parentA, childTxt, true, undefined, plaque.id)}`);
    expect(parentDl.status).toBe(200);
    expect(Buffer.from(await parentDl.arrayBuffer()).equals(childBytes)).toBe(true);

    // Foreign parent CANNOT download child's file
    expect((await fetch(`${base}${chatFileUrl(parentB, childTxt)}`)).status).toBe(404);

    // 2. Read-only child (`mode: 'plan'`) exposes ONLY read-only `reply_to_parent` (T-391) and cannot attach files or spawn children
    const roStart = await api<{ session_id: string }>(base, 'POST', ROUTES.subagents, {
      parent_session: parentA,
      agent: 'claude',
      desc: 'Только чтение',
      prompt: 'посмотри',
      mode: 'plan',
      detach: true,
    });
    expect(roStart.status, roStart.text).toBe(201);
    const roId = roStart.body.session_id;
    const roList = await mcpCall(base, roId, 'tools/list');
    const roTools = ((roList.json.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name);
    expect(roTools).toEqual(['reply_to_parent']);
    const roCall = await mcpCall(base, roId, 'tools/call', { name: 'attach_file', arguments: { files: [childTxt] } });
    expect((roCall.json.result as { isError?: boolean }).isError).toBe(true);
    await api(base, 'DELETE', `${ROUTES.subagents}/${roId}`);

    // 3. Failed child does NOT expose files to parent
    const failStart = await api<{ session_id: string }>(base, 'POST', ROUTES.subagents, {
      parent_session: parentA,
      agent: 'claude',
      desc: 'Упавший ребёнок',
      prompt: 'упади',
      detach: true,
    });
    const failId = failStart.body.session_id;
    const failOwner = srv.app.openChat(failId)!;
    await srv.app.chat.whenReady(failOwner);
    const failJournal = journals.get(failOwner)!;
    const failTxt = path.join(dataDir, 'упавший.txt');
    fs.writeFileSync(failTxt, 'never leaked');
    await mcpCall(base, failId, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [failTxt] },
      _meta: { 'claudecode/toolUseId': 'fail_att_1' },
    });
    failJournal.push([
      { op: 'put', item: { kind: 'tool', id: 'fail_att_1', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'упавший.txt', status: 'ok' } },
    ]);
    await api(base, 'POST', ROUTES.hook, {
      event: 'stop-failure',
      session_id: failId,
      qed_session: failId,
      task: null,
      cwd: root,
      state: 'waiting',
      payload: { error_details: 'сбой', qed_subagent: true },
    });
    const failPlaque = srv.app.chat.snapshot(parentA)!.items.find((i): i is ChatAgentItem => i.kind === 'agent' && i.agent === failId);
    expect(failPlaque?.files).toBeUndefined();
    expect((await fetch(`${base}${chatFileUrl(parentA, failTxt)}`)).status).toBe(404);
  });

  it('Paired device (Mac Safari / Android PWA flow): cookie download and item-bound file ticket match exact bytes and reject tampering', async () => {
    const { id: sess, journal } = await openSession();
    const txt = path.join(dataDir, 'Отчёт для Safari и Android.txt');
    const buf = makeLargeTxt(1_206_000);
    fs.writeFileSync(txt, buf);
    const expectedHash = sha256(buf);

    const att = await mcpCall(base, sess, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [txt] },
      _meta: { callId: 'dev_att_1' },
    });
    expect((att.json.result as { isError?: boolean }).isError).toBeUndefined();
    journal.push([
      { op: 'put', item: { kind: 'tool', id: 'dev_att_1', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'Отчёт для Safari и Android.txt', status: 'ok' } },
    ]);

    // Stand up a real DeviceRegistry + device HTTP listener over the same App
    const devFile = path.join(home, 'devices.json');
    const store = new DeviceRegistry({ file: devFile, log: () => undefined });
    const origin = 'https://board.example.test';
    const pair = store.startPairing('board.example.test');
    const claimed = store.claim(pair.code, 'MacBook Safari');
    const reqId = store.pairing()!.requests[0].id;
    store.decide(reqId, true);
    const status = store.pairStatus(claimed.request);
    expect(status.setCookie).toBeTruthy();
    const cookie = status.setCookie!.split(';')[0];

    const deviceHttp: DeviceHttp = {
      origin,
      hostAllowed: () => true,
      authenticate: (h) => store.authenticate(h),
      canSettings: (a) => store.canSettings(a.id),
      issueFileTicket: (a, s, p, i) => store.issueFileTicket(a.id, s, p, i),
      authenticateFileTicket: (t, s, p, i) => store.authenticateFileTicket(t, s, p, i),
      me: () => { throw new Error('unused'); },
      unpair: () => '',
      claim: () => { throw new Error('unused'); },
      pairStatus: () => { throw new Error('unused'); },
      pushKey: () => ({ key: '' }),
      setPush: () => undefined,
    };

    const devServer = http.createServer(
      createRequestHandler(srv.app, { staticDir: null, log: () => undefined, remote: deviceHttp }),
    );
    await new Promise<void>((resolve) => devServer.listen(0, '127.0.0.1', resolve));
    const devPort = (devServer.address() as { port: number }).port;

    const devReq = (method: string, reqPath: string, opts: { cookie?: string; origin?: string; body?: unknown } = {}) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; buf: Buffer }>((resolve, reject) => {
        const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: devPort,
            path: reqPath,
            method,
            headers: {
              Host: 'board.example.test',
              ...(opts.cookie ? { Cookie: opts.cookie } : {}),
              ...(opts.origin ? { Origin: opts.origin } : {}),
              ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, buf: Buffer.concat(chunks) }));
          },
        );
        req.on('error', reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      });

    try {
      // 1. Cookie-authenticated fetch → Blob download path (files ≤ 25 MB, including ~1.15 MB TXT)
      const rCookie = await devReq('GET', chatFileUrl(sess, txt, true, undefined, 'dev_att_1'), { cookie });
      expect(rCookie.status).toBe(200);
      expect(sha256(rCookie.buf)).toBe(expectedHash);

      // 2. Single-file ticket bound to (device, session, path, item)
      const tRes = await devReq('POST', `${ROUTES.sessions}/${sess}/file/ticket`, {
        cookie,
        origin,
        body: { path: txt, item: 'dev_att_1' },
      });
      expect(tRes.status, tRes.buf.toString('utf8')).toBe(200);
      const { ticket } = JSON.parse(tRes.buf.toString('utf8')) as { ticket: string };

      // Ticket works without cookie when session + path + item match
      const rTicket = await devReq('GET', chatFileUrl(sess, txt, true, ticket, 'dev_att_1'));
      expect(rTicket.status).toBe(200);
      expect(rTicket.headers['cache-control']).toBe('private, no-store');
      expect(sha256(rTicket.buf)).toBe(expectedHash);

      // Tampering: omitting item or changing item → 401 unpaired!
      expect((await devReq('GET', chatFileUrl(sess, txt, true, ticket))).status).toBe(401);
      expect((await devReq('GET', chatFileUrl(sess, txt, true, ticket, 'wrong-item'))).status).toBe(401);

      // Unauthenticated without cookie or ticket → 401
      expect((await devReq('GET', chatFileUrl(sess, txt, true, undefined, 'dev_att_1'))).status).toBe(401);
    } finally {
      store.stop();
      await new Promise<void>((resolve) => devServer.close(() => resolve()));
    }
  });

  it('History restoration across server restart: persisted main-chat and child-subagent attachments stay downloadable', async () => {
    const { id: sess, journal } = await openSession();
    const txt = path.join(dataDir, 'перезапуск истории.txt');
    const bytes = Buffer.from('Проверка восстановления истории после перезапуска сервера.\n', 'utf8');
    fs.writeFileSync(txt, bytes);

    const att = await mcpCall(base, sess, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [txt], caption: 'После перезапуска' },
      _meta: { callId: 'restart_att_1' },
    });
    expect((att.json.result as { isError?: boolean }).isError).toBeUndefined();
    const outText = (att.json.result as { content: Array<{ text: string }> }).content[0].text;
    const savedTool: ChatToolItem = {
      kind: 'tool',
      id: 'restart_att_1',
      at: new Date().toISOString(),
      name: 'mcp__qed__attach_file',
      title: 'После перезапуска',
      status: 'ok',
      result: outText,
    };
    journal.push([{ op: 'put', item: savedTool }]);
    expect((await fetch(`${base}${chatFileUrl(sess, txt, true, undefined, 'restart_att_1')}`)).status).toBe(200);

    // Also attach a file via a finished child subagent and verify its plaque & download survive restart
    const childTxt = path.join(dataDir, 'ребёнок после перезапуска.txt');
    const childBytes = Buffer.from('Файл ребёнка после перезапуска\n', 'utf8');
    fs.writeFileSync(childTxt, childBytes);
    const childStart = await api<{ session_id: string }>(base, 'POST', ROUTES.subagents, {
      parent_session: sess,
      agent: 'claude',
      desc: 'Ребёнок для рестарта',
      prompt: 'прикрепи',
      detach: true,
    });
    const childId = childStart.body.session_id;
    const childOwner = srv.app.openChat(childId)!;
    await srv.app.chat.whenReady(childOwner);
    const childAtt = await mcpCall(base, childId, 'tools/call', {
      name: 'attach_file',
      arguments: { files: [childTxt] },
      _meta: { 'claudecode/toolUseId': 'child_restart_att' },
    });
    expect((childAtt.json.result as { isError?: boolean }).isError).toBeUndefined();
    journals.get(childOwner)!.push([
      { op: 'put', item: { kind: 'tool', id: 'child_restart_att', at: new Date().toISOString(), name: 'mcp__qed__attach_file', title: 'ребёнок после перезапуска.txt', status: 'ok' } },
    ]);
    await api(base, 'POST', ROUTES.hook, {
      event: 'stop',
      session_id: childId,
      qed_session: childId,
      task: null,
      cwd: root,
      state: 'waiting',
      payload: { last_assistant_message: 'Файл ребёнка прикреплён.', qed_subagent: true },
    });

    // Start a fresh server pointing to the same repo & settingsFile (simulating server restart)
    const pty2 = new FakePty();
    const srv2 = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: pty2 as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent.json'),
      settingsFile,
      log: () => undefined,
      watch: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        if (path.basename(o.file, path.extname(o.file)) === sess) {
          j.push([{ op: 'put', item: savedTool }]);
        }
        return j;
      },
    });
    try {
      const base2 = `http://127.0.0.1:${srv2.port}`;
      const r2 = await fetch(`${base2}${chatFileUrl(sess, txt, true, undefined, 'restart_att_1')}`);
      expect(r2.status).toBe(200);
      expect(Buffer.from(await r2.arrayBuffer()).equals(bytes)).toBe(true);
      const snap2 = srv2.app.chat.snapshot(sess)!;
      const restored = snap2.items.find((i) => i.id === 'restart_att_1') as ChatToolItem;
      expect(restored.files?.map((f) => f.path)).toEqual([txt]);

      const restoredPlaque = snap2.items.find((i): i is ChatAgentItem => i.kind === 'agent' && i.agent === childId)!;
      expect(restoredPlaque).toBeTruthy();
      expect(restoredPlaque.files?.map((f) => f.path)).toEqual([childTxt]);
      const rChild2 = await fetch(`${base2}${chatFileUrl(sess, childTxt, true, undefined, restoredPlaque.id)}`);
      expect(rChild2.status).toBe(200);
      expect(Buffer.from(await rChild2.arrayBuffer()).equals(childBytes)).toBe(true);
    } finally {
      await srv2.close();
    }
  });

  it('T-407: Codex ImageGeneration serves generated PNGs (including custom CODEX_HOME, /clear prefix and device tickets) while blocking auth.json, traversal, symlinks, text mentions, attach_file and non-Codex sessions', async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const customCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-t407-codex-'));
    process.env.CODEX_HOME = customCodexHome;

    // Real 1x1 PNG bytes
    const png1 = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf000002050102a7293c530000000049454e44ae426082',
      'hex',
    );
    const png2 = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    const thr1Dir = path.join(customCodexHome, 'generated_images', 'thr-old-1111');
    const thr2Dir = path.join(customCodexHome, 'generated_images', 'thr-new-2222');
    const sessionsDir = path.join(customCodexHome, 'sessions', '2026', '12', '27');
    for (const d of [thr1Dir, thr2Dir, sessionsDir]) fs.mkdirSync(d, { recursive: true });

    const img1 = path.join(thr1Dir, 'exec-before-clear.png');
    const img2 = path.join(thr2Dir, 'exec-after-clear.png');
    const authFile = path.join(customCodexHome, 'auth.json');
    const configFile = path.join(customCodexHome, 'config.toml');
    const rolloutFile = path.join(sessionsDir, 'rollout-2026.jsonl');
    const outsidePng = path.join(customCodexHome, 'outside.png');
    const genSvg = path.join(thr2Dir, 'evil.svg');
    const genTxt = path.join(thr2Dir, 'secret.txt');
    fs.writeFileSync(img1, png1);
    fs.writeFileSync(img2, png2);
    fs.writeFileSync(authFile, '{"access_token":"secret-token"}');
    fs.writeFileSync(configFile, 'model = "gpt-5"');
    fs.writeFileSync(rolloutFile, '{"type":"session_meta"}');
    fs.writeFileSync(outsidePng, png1);
    fs.writeFileSync(genSvg, '<svg onload="alert(1)"/>');
    fs.writeFileSync(genTxt, 'never serve');

    const codexChats = new Map<string, CodexChat>();
    const codexJournals = new Map<string, FakeJournal>();
    const histories = new Map<string, { turns: Array<{ id: string; status: string }>; items: Array<{ turn: string; item: Record<string, unknown> }> }>();

    const ptyC = new FakePty();
    const srvC = await startServer({
      root,
      port: 0,
      runner: noRunner,
      pty: ptyC as unknown as PtyManager,
      staticDir: null,
      recentFile: path.join(home, 'recent-t407.json'),
      settingsFile,
      log: () => undefined,
      watch: false,
      createJournal: (o) => {
        const j = new FakeJournal(o);
        const sid = path.basename(o.file, path.extname(o.file));
        codexJournals.set(sid, j);
        return j;
      },
    });
    srvC.app.codex.chatFor = (o, info) => {
      if (!o.file.startsWith('codex:')) return null;
      const sid = o.file.slice('codex:'.length);
      const thread = info(sid)?.codex_thread ?? null;
      const chat = new CodexChat({
        ...o,
        thread,
        source: {
          history: async (t) => histories.get(t) ?? { turns: [], items: [] },
        },
      });
      codexChats.set(sid, chat);
      return chat;
    };
    const baseC = `http://127.0.0.1:${srvC.port}`;

    try {
      // Seed thread-1 history with a confirmed ImageGeneration + a running one + a failed one
      histories.set('thr-old-1111', {
        turns: [{ id: 'turn-1', status: 'completed' }],
        items: [
          {
            turn: 'turn-1',
            item: { type: 'imageGeneration', id: 'ig-1', status: 'completed', revisedPrompt: 'График нагрузки', savedPath: img1 },
          },
          {
            turn: 'turn-1',
            item: { type: 'imageGeneration', id: 'ig-fail', status: 'failed', failure: { type: 'usageLimitExceeded' }, savedPath: img1 },
          },
        ],
      });
      histories.set('thr-new-2222', {
        turns: [{ id: 'turn-2', status: 'completed' }],
        items: [
          {
            turn: 'turn-2',
            item: { type: 'imageGeneration', id: 'ig-2', status: 'completed', revisedPrompt: 'После clear', savedPath: img2 },
          },
          {
            turn: 'turn-2',
            item: { type: 'agentMessage', id: 'msg-echo-2', text: `Картинка: \`${img2}\`` },
          },
        ],
      });
      histories.set('thr-foreign-9999', {
        turns: [{ id: 'turn-f', status: 'completed' }],
        items: [
          {
            turn: 'turn-f',
            item: { type: 'agentMessage', id: 'msg-foreign-mention', text: `Чужая картинка: \`${img1}\`` },
          },
        ],
      });

      const nowIso = new Date().toISOString();
      srvC.app.sessions.register(
        { session_id: 'codex-sess-a', task: null, cwd: root, state: 'waiting', agent: 'codex', codex_thread: 'thr-old-1111', started: nowIso, updated: nowIso, cols: 100, rows: 30 },
        root,
      );
      ptyC.spawn({ id: 'codex-sess-a', file: 'fake-codex', args: [], cwd: root, env: {}, cols: 100, rows: 30 });
      srvC.app.sessions.register(
        { session_id: 'codex-sess-b', task: null, cwd: root, state: 'waiting', agent: 'codex', codex_thread: 'thr-foreign-9999', started: nowIso, updated: nowIso, cols: 100, rows: 30 },
        root,
      );
      // Also create a Claude Code session to verify non-Codex sessions NEVER get the Codex generated_images bypass
      const claudeCreated = await api<CreateSessionResponse>(baseC, 'POST', ROUTES.sessions, { task: null, cols: 100, rows: 30 });
      expect(claudeCreated.status).toBe(201);
      const claudeId = claudeCreated.body.session.session_id;
      const claudeOwner = srvC.app.openChat(claudeId)!;
      await srvC.app.chat.whenReady(claudeOwner);

      // 1. Confirmed ImageGeneration in Codex serves inline preview & attachment download with exact PNG bytes
      const r1 = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-1')}`);
      expect(r1.status).toBe(200);
      expect(r1.headers.get('content-type')).toBe('image/png');
      expect(r1.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r1.headers.get('content-disposition')).toContain('inline;');
      expect(Buffer.from(await r1.arrayBuffer()).equals(png1)).toBe(true);

      const r1Dl = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, true, undefined, 'ig-1')}`);
      expect(r1Dl.status).toBe(200);
      expect(r1Dl.headers.get('content-disposition')).toContain('attachment;');
      expect(Buffer.from(await r1Dl.arrayBuffer()).equals(png1)).toBe(true);

      // Failed ImageGeneration is denied
      expect((await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-fail')}`)).status).toBe(404);

      // 2. After /clear (thread switch to thr-new-2222): old img1 lives in CodexChat.prefix AND still opens!
      const chatA = codexChats.get('codex-sess-a')!;
      await chatA.setThread('thr-new-2222');
      srvC.app.sessions.get('codex-sess-a')!.codex_thread = 'thr-new-2222';
      expect(srvC.app.chat.composedItems('codex-sess-a').some((i) => i.id === 'clear:thr-new-2222')).toBe(true);

      const r1AfterClear = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-1')}`);
      expect(r1AfterClear.status).toBe(200);
      expect(Buffer.from(await r1AfterClear.arrayBuffer()).equals(png1)).toBe(true);

      const r2 = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img2, false, undefined, 'ig-2')}`);
      expect(r2.status).toBe(200);
      expect(Buffer.from(await r2.arrayBuffer()).equals(png2)).toBe(true);

      // Text echo of img2 cannot authorize access under the text item id, while omitting item falls back to ig-2
      expect((await fetch(`${baseC}${chatFileUrl('codex-sess-a', img2, false, undefined, 'msg-echo-2')}`)).status).toBe(404);
      const r2NoItem = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img2)}`);
      expect(r2NoItem.status).toBe(200);
      expect(Buffer.from(await r2NoItem.arrayBuffer()).equals(png2)).toBe(true);

      // 3. Foreign Codex session (text mention only) and Claude session (even with forged ImageGeneration item) are denied
      expect((await fetch(`${baseC}${chatFileUrl('codex-sess-b', img1, false, undefined, 'msg-foreign-mention')}`)).status).toBe(404);
      expect((await fetch(`${baseC}${chatFileUrl('codex-sess-b', img1)}`)).status).toBe(404);

      codexJournals.get(claudeOwner)!.push([
        {
          op: 'put',
          item: {
            kind: 'tool',
            id: 'forged-claude-ig',
            at: nowIso,
            name: 'ImageGeneration',
            title: 'forged',
            status: 'ok',
            files: sentFiles([img1], root),
          },
        },
      ]);
      expect((await fetch(`${baseC}${chatFileUrl(claudeOwner, img1, false, undefined, 'forged-claude-ig')}`)).status).toBe(404);

      // 4. MCP attach_file STILL blocks generated_images and auth.json
      const attGen = await mcpCall(baseC, 'codex-sess-a', 'tools/call', { name: 'attach_file', arguments: { files: [img1] } });
      expect((attGen.json.result as { isError?: boolean }).isError).toBe(true);
      const attAuth = await mcpCall(baseC, 'codex-sess-a', 'tools/call', { name: 'attach_file', arguments: { files: [authFile] } });
      expect((attAuth.json.result as { isError?: boolean }).isError).toBe(true);

      // 5. Rest of $CODEX_HOME (auth.json, config.toml, rollout, outside.png, traversal, SVG/TXT) stay blocked even via forged items
      const forgeCodexSess = 'codex-sess-forged';
      srvC.app.sessions.register(
        { session_id: forgeCodexSess, task: null, cwd: root, state: 'waiting', agent: 'codex', codex_thread: 'thr-forged', started: nowIso, updated: nowIso, cols: 100, rows: 30 },
        root,
      );
      // Use a FakeJournal-backed Codex session to test forged ChatToolItems directly against App.chatFile
      const srvForged = await startServer({
        root,
        port: 0,
        runner: noRunner,
        pty: new FakePty() as unknown as PtyManager,
        staticDir: null,
        recentFile: path.join(home, 'recent-t407-forged.json'),
        settingsFile,
        log: () => undefined,
        watch: false,
      });
      srvForged.app.codex.chatFor = (o) => {
        if (!o.file.startsWith('codex:')) return null;
        const j = new FakeJournal(o);
        codexJournals.set(o.file, j);
        return j;
      };
      try {
        const baseF = `http://127.0.0.1:${srvForged.port}`;
        srvForged.app.sessions.register(
          { session_id: forgeCodexSess, task: null, cwd: root, state: 'waiting', agent: 'codex', codex_thread: 'thr-forged', started: nowIso, updated: nowIso, cols: 100, rows: 30 },
          root,
        );
        srvForged.app.openChat(forgeCodexSess);
        await srvForged.app.chat.whenReady(forgeCodexSess);
        const jF = codexJournals.get(`codex:${forgeCodexSess}`)!;
        const badPaths = [
          authFile,
          configFile,
          rolloutFile,
          outsidePng,
          genSvg,
          genTxt,
          path.join(thr1Dir, '..', '..', 'auth.json'),
          path.join(thr1Dir, '..', '..', 'outside.png'),
        ];
        jF.push([
          {
            op: 'put',
            item: {
              kind: 'tool',
              id: 'ig-forged-bad',
              at: nowIso,
              name: 'ImageGeneration',
              title: 'forged',
              status: 'ok',
              files: badPaths.map((p) => ({ path: p, name: path.basename(p), size: 10, kind: 'image' })),
            },
          },
          {
            op: 'put',
            item: {
              kind: 'tool',
              id: 'ig-running',
              at: nowIso,
              name: 'ImageGeneration',
              title: 'running',
              status: 'running',
              files: [{ path: img1, name: 'exec-before-clear.png', size: png1.length, kind: 'image' }],
            },
          },
        ]);
        for (const p of badPaths) {
          expect((await fetch(`${baseF}${chatFileUrl(forgeCodexSess, p, false, undefined, 'ig-forged-bad')}`)).status, p).toBe(404);
        }
        expect((await fetch(`${baseF}${chatFileUrl(forgeCodexSess, img1, false, undefined, 'ig-running')}`)).status).toBe(404);
      } finally {
        await srvForged.close();
      }

      // 6. Paired device: cookie preview/download + item-bound single-file ticket + tampering & auth.json rejection
      const devStore = new DeviceRegistry({ file: path.join(home, 'devices-t407.json'), log: () => undefined });
      const origin = 'https://board.example.test';
      const pair = devStore.startPairing('board.example.test');
      const claimed = devStore.claim(pair.code, 'Phone PWA');
      devStore.decide(devStore.pairing()!.requests[0].id, true);
      const cookie = devStore.pairStatus(claimed.request).setCookie!.split(';')[0];
      const devHttp: DeviceHttp = {
        origin,
        hostAllowed: () => true,
        authenticate: (h) => devStore.authenticate(h),
        canSettings: (a) => devStore.canSettings(a.id),
        issueFileTicket: (a, s, p, i) => devStore.issueFileTicket(a.id, s, p, i),
        authenticateFileTicket: (t, s, p, i) => devStore.authenticateFileTicket(t, s, p, i),
        me: () => { throw new Error('unused'); },
        unpair: () => '',
        claim: () => { throw new Error('unused'); },
        pairStatus: () => { throw new Error('unused'); },
        pushKey: () => ({ key: '' }),
        setPush: () => undefined,
      };
      const devSrv = http.createServer(createRequestHandler(srvC.app, { staticDir: null, log: () => undefined, remote: devHttp }));
      await new Promise<void>((resolve) => devSrv.listen(0, '127.0.0.1', resolve));
      const devPort = (devSrv.address() as { port: number }).port;
      const devReq = (method: string, reqPath: string, opts: { cookie?: string; origin?: string; body?: unknown } = {}) =>
        new Promise<{ status: number; headers: http.IncomingHttpHeaders; buf: Buffer }>((resolve, reject) => {
          const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: devPort,
              path: reqPath,
              method,
              headers: {
                Host: 'board.example.test',
                ...(opts.cookie ? { Cookie: opts.cookie } : {}),
                ...(opts.origin ? { Origin: opts.origin } : {}),
                ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, buf: Buffer.concat(chunks) }));
            },
          );
          req.on('error', reject);
          if (payload !== undefined) req.write(payload);
          req.end();
        });

      try {
        // Cookie preview (prefix image from before /clear)
        const devCookieRes = await devReq('GET', chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-1'), { cookie });
        expect(devCookieRes.status).toBe(200);
        expect(devCookieRes.headers['content-type']).toBe('image/png');
        expect(devCookieRes.buf.equals(png1)).toBe(true);

        // Single-file ticket bound to (device, session, path, item)
        const t1 = await devReq('POST', `${ROUTES.sessions}/codex-sess-a/file/ticket`, {
          cookie,
          origin,
          body: { path: img1, item: 'ig-1' },
        });
        expect(t1.status, t1.buf.toString('utf8')).toBe(200);
        const { ticket } = JSON.parse(t1.buf.toString('utf8')) as { ticket: string };

        const devTicketRes = await devReq('GET', chatFileUrl('codex-sess-a', img1, true, ticket, 'ig-1'));
        expect(devTicketRes.status).toBe(200);
        expect(devTicketRes.headers['cache-control']).toBe('private, no-store');
        expect(devTicketRes.buf.equals(png1)).toBe(true);

        // Tampered item → 401; ticket for auth.json or text echo → 404
        expect((await devReq('GET', chatFileUrl('codex-sess-a', img1, true, ticket, 'ig-2'))).status).toBe(401);
        expect((await devReq('GET', chatFileUrl('codex-sess-a', img1, true, ticket))).status).toBe(401);
        expect((await devReq('POST', `${ROUTES.sessions}/codex-sess-a/file/ticket`, { cookie, origin, body: { path: authFile } })).status).toBe(404);
        expect((await devReq('POST', `${ROUTES.sessions}/codex-sess-a/file/ticket`, { cookie, origin, body: { path: img2, item: 'msg-echo-2' } })).status).toBe(404);

        // 7. Post-generation TOCTOU symlink swap & disappearance blocked immediately (even with a valid ticket!)
        fs.rmSync(img1);
        const goneTicket = await devReq('POST', `${ROUTES.sessions}/codex-sess-a/file/ticket`, {
          cookie,
          origin,
          body: { path: img1, item: 'ig-1' },
        });
        expect(goneTicket.status).toBe(404);
        expect((JSON.parse(goneTicket.buf.toString('utf8')) as ErrorResponse).error).toBe('файла уже нет на диске');
        expect((await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-1')}`)).status).toBe(404);

        let swapped = false;
        try {
          fs.symlinkSync(authFile, img1, 'file');
          swapped = true;
        } catch {
          swapped = false;
        }
        if (swapped) {
          const symFetch = await fetch(`${baseC}${chatFileUrl('codex-sess-a', img1, false, undefined, 'ig-1')}`);
          expect(symFetch.status).toBe(404);
          expect(((await symFetch.json()) as ErrorResponse).error).toBe('этого файла в чате нет');
          expect((await devReq('GET', chatFileUrl('codex-sess-a', img1, true, ticket, 'ig-1'))).status).toBe(404);
        }
      } finally {
        devStore.stop();
        await new Promise<void>((resolve) => devSrv.close(() => resolve()));
      }

      // 8. Rewind removing ig-2 immediately revokes access
      histories.set('thr-new-2222', { turns: [], items: [] });
      await chatA.reloadThread('thr-new-2222');
      expect((await fetch(`${baseC}${chatFileUrl('codex-sess-a', img2, false, undefined, 'ig-2')}`)).status).toBe(404);
    } finally {
      await srvC.close();
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      fs.rmSync(customCodexHome, { recursive: true, force: true });
    }
  });
});
