import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { CHAT_TEXT_MAX, type SessionInfo } from '../../shared/api.js';
import { AGY_APP_DATA_DIR, agyMainData } from '../../shared/agypaths.js';
import { awaitedWork, stopAsk, stopState } from '../../shared/schema.js';
import { AgyChat, AgyConversation } from './chat.js';
import { AgyClient } from './client.js';
import { AgyHost, hostTokenHash, type AgyHostSpec, type AgyHostStartStatus } from './host.js';
import { readJournal } from './journal.js';
import { AgySession, AgyStartError, type AgyApp } from './session.js';
import { AGY_LS_TOKEN_ENV, SERVICE, agyLsToken, connectFrames, type AgyStep } from './ls.js';
import { AGY_QED_MCP_TIMEOUT_SEC, dropServerProfile, prepareServerProfile, pruneServerProfiles } from './profile.js';
import { CascadeModels, cascadeSettings } from './cascade-config.js';
import { rewindAgy } from './rewind.js';
import { CascadeRoute, isLongGenerationRoute, matchesNoProxy, resolveRouteProxy } from './cascade-route.js';
import { testTlsCert } from '../remote/cert-testkit.js';
import { approval, questionResponse, StepJournal } from './cascade-steps.js';
import { supportsSharedServer } from './bin.js';

function frame(value: unknown, flag = 0): Buffer {
  const b = Buffer.from(JSON.stringify(value));
  const h = Buffer.alloc(5);
  h[0] = flag;
  h.writeUInt32BE(b.length, 1);
  return Buffer.concat([h, b]);
}

async function unpack(...parts: Buffer[]) {
  const rows = [];
  for await (const row of connectFrames((async function* () { yield* parts; })())) rows.push(row);
  return rows;
}

async function listen(s: http.Server) {
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  return (s.address() as { port: number }).port;
}

async function read(req: http.IncomingMessage) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const check = (assertion: () => void) => vi.waitFor(assertion, { timeout: 12_000, interval: 25 });
const dirs: string[] = [];
function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-cascade-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

describe('agy server run', () => {
  it('only explicit full access enables command auto-execution and unrestricted grants', () => {
    const safe = cascadeSettings(process.cwd(), 'model', '').cascadeConfig.plannerConfig;
    expect(safe.toolConfig.runCommand.enableTerminalSandbox).toBe(true);
    expect(safe.toolConfig.runCommand.autoCommandConfig.autoExecutionPolicy).toBe('CASCADE_COMMANDS_AUTO_EXECUTION_OFF');
    expect(safe.toolConfig.permissionConfig).toEqual({ enterpriseConfig: { enforceWorkspaceValidation: true } });
    expect(safe.declarativeMixinConfig.postToolHooks).toEqual([]);
    const full = cascadeSettings(process.cwd(), 'model', '', true).cascadeConfig.plannerConfig;
    expect(full.toolConfig.runCommand.enableTerminalSandbox).toBe(false);
    expect(full.toolConfig.runCommand.autoCommandConfig.autoExecutionPolicy).toBe('CASCADE_COMMANDS_AUTO_EXECUTION_EAGER');
    expect(full.toolConfig.permissionConfig.defaultGrants?.allow).toContain('unsandboxed(*)');
  });

  it('only uses the shared daemon for 1.6+, leaves child ACP fakes alone', async () => {
    const version = (v: string, fake = false) => supportsSharedServer({
      file: process.execPath, pre: ['-e', 'console.log(' + JSON.stringify(v) + ')', '--'], fake,
    });
    expect(await version('agy version 1.5.25')).toBe(false);
    expect(await version('agy version 1.6.0')).toBe(true);
    expect(await version('v2.0.0')).toBe(true);
    expect(await version('1.6.0', true)).toBe(false);
    const log = vi.fn();
    expect(await supportsSharedServer({ file: path.join(tmp(), 'missing'), pre: [], fake: false }, log)).toBe(false);
    expect(log).toHaveBeenCalledOnce();
    const catalog = new CascadeModels({
      clientModelConfigs: ['test-low', 'test-high', 'bare'].map(modelId => ({ modelId, modelOrAlias: { model: modelId } })),
      defaultOverrideModelConfig: { modelOrAlias: { model: 'test-high' } },
    });
    catalog.choose('test-low');
    catalog.choose('test');
    expect(catalog.current).toBe('test-high');
    catalog.choose('bare');
    catalog.configure({ configId: 'thought_level', value: 'high' });
    expect(catalog.current).toBe('bare');
  });

  it('separates daemon locks and MCP identities but keeps history and skills after either exit', async () => {
    const dir = tmp();
    const env = { QED_HOME: dir };
    const opts = { cwd: dir, env, ownerGemini: path.join(dir, 'absent'), qedSkills: path.join(dir, 'skills'), log: vi.fn() };
    fs.mkdirSync(path.join(opts.qedSkills, 'proof'), { recursive: true });
    fs.writeFileSync(path.join(opts.qedSkills, 'proof', 'SKILL.md'), '---\nname: proof\ndescription: test\n---\nBody');
    const [a, b] = await Promise.all(['one', 'two'].map(id => prepareServerProfile(id, 1234, opts)));
    try {
      expect(a).not.toBe(b);
      for (const [home, id] of [[a, 'one'], [b, 'two']]) {
        const mcp = JSON.parse(fs.readFileSync(path.join(home, '.gemini/config/mcp_config.json'), 'utf8'));
        expect(mcp.mcpServers.qed.serverUrl).toBe('http://127.0.0.1:1234/mcp?session=' + id);
        expect(mcp.mcpServers.qed.timeoutSeconds).toBe(AGY_QED_MCP_TIMEOUT_SEC);
        fs.mkdirSync(path.join(home, '.gemini', AGY_APP_DATA_DIR, 'daemon'));
      }
      const history = path.join(AGY_APP_DATA_DIR, 'conversations', 'proof.pb');
      fs.writeFileSync(path.join(a, '.gemini', history), 'history');
      const later = Date.now() + 600_000;
      const descriptor = path.join(a, '.gemini', AGY_APP_DATA_DIR, 'daemon', 'cli-server.json');
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid }));
      pruneServerProfiles(new Set(['two']), env, later);
      expect(fs.existsSync(a)).toBe(true);
      fs.unlinkSync(descriptor);
      pruneServerProfiles(new Set(['two']), env, later);
      expect(fs.existsSync(a)).toBe(false);
      expect(fs.readFileSync(path.join(b, '.gemini', history), 'utf8')).toBe('history');
      expect(fs.existsSync(path.join(b, '.gemini/config/skills/proof/SKILL.md'))).toBe(true);
      dropServerProfile(dir, env);
      expect(fs.existsSync(agyMainData(env))).toBe(true);
    } finally {
      dropServerProfile(a, env);
      dropServerProfile(b, env);
    }
  });

  it('T-334: AgyHost keeps agy server run isolated in server.home while session mcp_config.json restores owner USERPROFILE for zendriver', async () => {
    const dir = tmp();
    const ownerProfile = path.join(dir, 'owner-home');
    const ownerGemini = path.join(ownerProfile, '.gemini');
    const qedSkills = path.join(dir, 'skills');
    fs.mkdirSync(path.join(ownerGemini, 'config'), { recursive: true });
    fs.mkdirSync(qedSkills, { recursive: true });
    fs.writeFileSync(
      path.join(ownerGemini, 'config', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          zendriver: { command: 'uv', args: ['run', 'zendriver-mcp'], env: { ZD_MCP_HEADLESS: '0' } },
          other: { serverUrl: 'http://127.0.0.1:9111/mcp' },
        },
      }),
    );
    const qedHome = path.join(dir, 'qed-home');
    const env: NodeJS.ProcessEnv = {
      QED_HOME: qedHome,
      USERPROFILE: ownerProfile,
      ...(process.platform !== 'win32' ? { HOME: ownerProfile } : {}),
    };
    vi.stubEnv('QED_HOME', qedHome);
    vi.stubEnv('USERPROFILE', ownerProfile);
    vi.stubEnv(AGY_LS_TOKEN_ENV, 'tok-334');
    const serverHome = await prepareServerProfile('s-334', 4242, { cwd: dir, env, ownerGemini, qedSkills });
    const daemonDir = path.join(serverHome, '.gemini', AGY_APP_DATA_DIR, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const observedFile = path.join(dir, 'observed-agy-env.json');
    const fakeServer = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(observedFile)}, JSON.stringify({ USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }));
      fs.writeFileSync(${JSON.stringify(path.join(daemonDir, 'cli-server.json'))}, JSON.stringify({ pid: process.pid, port: 44444, csrfToken: process.env.${AGY_LS_TOKEN_ENV} }));
      setInterval(() => {}, 60000);
    `;
    const host = new AgyHost({
      cwd: dir,
      journal: path.join(dir, 'journal.jsonl'),
      log: path.join(dir, 'agy.log'),
      token: 'a'.repeat(64),
      port: 0,
      acp: { file: process.execPath, args: ['--invalid'] },
      server: { home: serverHome, args: ['-e', fakeServer], provider: false },
      tui: { file: process.execPath, args: ['-e', ''], env: {} },
    });
    const running = host.run();
    try {
      await check(() => expect(fs.existsSync(observedFile)).toBe(true));
      const agyEnv = JSON.parse(fs.readFileSync(observedFile, 'utf8')) as { USERPROFILE?: string; HOME?: string };
      expect(agyEnv.USERPROFILE).toBe(serverHome);
      expect(agyEnv.USERPROFILE).not.toBe(ownerProfile);
      const mcp = JSON.parse(fs.readFileSync(path.join(serverHome, '.gemini', 'config', 'mcp_config.json'), 'utf8')) as {
        mcpServers: Record<string, { env?: Record<string, string>; serverUrl?: string }>;
      };
      expect(mcp.mcpServers.zendriver.env?.USERPROFILE).toBe(ownerProfile);
      expect(mcp.mcpServers.zendriver.env?.ZD_MCP_HEADLESS).toBe('0');
      expect(mcp.mcpServers.other).toEqual({ serverUrl: 'http://127.0.0.1:9111/mcp' });
      expect(mcp.mcpServers.qed.serverUrl).toBe('http://127.0.0.1:4242/mcp?session=s-334');
    } finally {
      host.stop(0);
      await running;
      dropServerProfile(serverHome, env);
    }
  });

  it('decodes fragmented Connect frames including split UTF-8 and bounds the frame size', async () => {
    const a = { update: { conversationId: 'первый' } };
    const b = { update: { conversationId: 'другой' } };
    const bytes = Buffer.concat([frame(a), frame(b), frame({}, 2)]);
    expect(await unpack(bytes)).toEqual([a, b]);
    expect(await unpack(...Array.from(bytes, c => Buffer.from([c])))).toEqual([a, b]);
    await expect(unpack(bytes.subarray(0, 7))).rejects.toThrow(/оборвался/);
    await expect(unpack(Buffer.from([0, 255, 255, 255, 255]))).rejects.toThrow(/формат/);
    await expect(unpack(frame({}, 1))).rejects.toThrow(/формат/);
    await expect(unpack(frame({ error: { message: 'lost' } }, 2))).rejects.toThrow('lost');
  });

  it('maps cumulative snapshots once, preserves corrected text, tool identity, usage and multi-select choices', () => {
    const rows: unknown[] = [];
    const j = new StepJournal(r => rows.push(r));
    for (const response of ['a', 'abc', 'abc', 'fixed']) {
      j.apply(1, { plannerResponse: { response, thinking: response }, metadata: { modelUsage: { inputTokens: 9 } } }, false);
    }
    const meta = { toolCall: { id: 'tool', name: 'invoke_subagent', argumentsJson: '{"role":"investigator"}' } };
    j.apply(2, { metadata: meta }, false);
    j.apply(2, { metadata: meta, status: 'CORTEX_STEP_STATUS_DONE' }, false);
    expect(rows).toMatchObject([
      { content: { text: 'a' } }, { content: { text: 'a' } },
      { delta: true, content: { text: 'bc' } }, { content: { text: 'bc' } },
      { replace: true, content: { text: 'fixed' } }, { replace: true, content: { text: 'fixed' } },
      { sessionUpdate: 'tool_call', rawInput: { role: 'investigator' } },
      { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' },
    ]);
    expect(j.takeUsage().inputTokens).toBe(9);
    expect(j.takeUsage().inputTokens).toBe(0);
    expect(approval({ requestedInteraction: { runCommand: {} } })).toEqual({ runCommand: { confirm: true } });
    expect(approval({ requestedInteraction: { askQuestion: {} } })).toBeNull();
    const question = { question: 'pick', options: [{ id: '1', text: 'a' }, { id: '2', text: 'b' }], isMultiSelect: true };
    expect(questionResponse([question], { pick: 'a, b' })).toMatchObject({ responses: [{ selectedOptionIds: ['1', '2'] }] });
    expect(questionResponse([question], { pick: 'a, custom' })).toMatchObject({ responses: [{ writeInResponse: 'a, custom' }] });
    question.options.push({ id: '3', text: 'a, b' });
    expect(questionResponse([question], { pick: 'a, b' })).toMatchObject({ responses: [{ selectedOptionIds: ['3'] }] });
    j.apply(3, { metadata: { toolCall: { id: 'test', name: 'run_command' } }, status: 'CORTEX_STEP_STATUS_FAILED',
      runCommand: { combinedOutput: { full: 'output' } } }, false);
    expect(rows.at(-1)).toMatchObject({ status: 'failed', rawOutput: { output: 'output' } });
    j.apply(4, { metadata: { toolCall: { id: 'plan', name: 'update_steps', argumentsJson: '{"steps":[{"title":"go","status":"done"}]}' } },
      status: 'CORTEX_STEP_STATUS_DONE' }, false);
    expect(rows.at(-1)).toMatchObject({ sessionUpdate: 'plan', entries: [{ content: 'go', status: 'completed' }] });
  });

  it('T-382: preserves call_mcp_tool and CORTEX_STEP_TYPE_MCP_TOOL outputs while keeping non-MCP generic outputs out of the journal', () => {
    const rows: Array<Record<string, unknown>> = [];
    const j = new StepJournal(r => rows.push(r));
    const attachArgs = JSON.stringify({ ServerName: 'qed', ToolName: 'attach_file', Arguments: { files: ['/work/report.txt'], caption: 'Отчёт' } });
    const markerText = 'Прикреплено в чат (1):\n- report.txt (1 КБ) — /work/report.txt\n[qed-attachment:att_11111111-1111-4111-8111-111111111111]';

    // 1) Lazy call_mcp_tool (CORTEX_STEP_TYPE_GENERIC): empty while running, clean text with marker once DONE
    j.apply(1, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: { toolCall: { id: 'mcp-1', name: 'call_mcp_tool', argumentsJson: attachArgs } },
      generic: { result: { result: 'partial should stay hidden' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'mcp-1', status: 'in_progress', content: [], rawOutput: { output: '' } });

    j.apply(1, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'mcp-1', name: 'call_mcp_tool', argumentsJson: attachArgs } },
      generic: {
        result: {
          result: `Created At: 2026-12-24T20:00:00.123Z\nCompleted At: 2026-12-24T20:00:00.456Z\nDuration: 333ms\n\n${markerText}`,
        },
      },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'mcp-1',
      name: 'call_mcp_tool',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: markerText } }],
      rawOutput: { output: markerText },
    });

    // 2) default_api: prefix and other MCP tools (e.g. list_agents / wait_agent) also preserve text
    j.apply(2, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'mcp-2', name: 'default_api:call_mcp_tool', argumentsJson: '{"ServerName":"qed","ToolName":"list_agents","Arguments":{}}' } },
      generic: { result: { result: 'Роли: нет' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'mcp-2',
      name: 'call_mcp_tool',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Роли: нет' } }],
      rawOutput: { output: 'Роли: нет' },
    });

    // 3) Direct CORTEX_STEP_TYPE_MCP_TOOL step with resultString and resultUri
    j.apply(3, {
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      status: 'CORTEX_STEP_STATUS_DONE',
      mcpTool: {
        serverName: 'qed',
        toolCall: { id: 'mcp-3', name: 'attach_file', argumentsJson: '{"files":["/work/report.txt"]}' },
        resultString: markerText,
      },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'mcp-3',
      name: 'mcp__qed__attach_file',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: markerText } }],
      rawOutput: { output: markerText },
    });

    j.apply(4, {
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'mcp-4', name: 'mcp_qed_wait_agent', argumentsJson: '{}' } },
      mcpTool: { serverName: 'qed', resultUri: 'file:///tmp/big-output.txt' },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'mcp-4',
      name: 'mcp_qed_wait_agent',
      status: 'completed',
      rawOutput: { output: 'The output was large and was saved to: file:///tmp/big-output.txt' },
    });

    // 4) Failed MCP step reports step.error text with status failed
    j.apply(5, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: { toolCall: { id: 'mcp-5', name: 'call_mcp_tool', argumentsJson: attachArgs } },
      error: { shortError: 'файл не найден' },
      generic: {},
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'mcp-5',
      status: 'failed',
      rawOutput: { output: 'файл не найден' },
    });

    // 5) Non-MCP / non-READ generic steps (invoke_subagent, write_file, etc.) must NOT dump generic.result.result into the journal
    j.apply(6, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'write-1', name: 'write_file', argumentsJson: '{"Path":"/work/a.ts","Content":"hi"}' } },
      generic: { result: { result: 'Wrote file successfully' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({ toolCallId: 'write-1', content: [], rawOutput: { output: '' } });

    j.apply(7, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'sub-1', name: 'invoke_subagent', argumentsJson: '{"Prompt":"check"}' } },
      generic: { result: { result: 'Launched subagent background id' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({ toolCallId: 'sub-1', content: [], rawOutput: { output: '' } });
  });

  it('T-414: extracts clipped read_file / viewFile outputs and errors while keeping invoke_subagent hidden', () => {
    const rows: Array<Record<string, unknown>> = [];
    const j = new StepJournal(r => rows.push(r));
    const readArgs = JSON.stringify({ Path: '/work/src/a.ts', StartLine: 10, EndLine: 20 });

    // 1) read_file in progress keeps output hidden
    j.apply(1, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: { toolCall: { id: 'read-1', name: 'default_api:read_file', argumentsJson: readArgs } },
      generic: { result: { result: 'partial body' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({ sessionUpdate: 'tool_call', toolCallId: 'read-1', status: 'in_progress', content: [], rawOutput: { output: '' } });

    // 2) read_file done strips Created At / Completed At / Duration prefixes and clips to CHAT_TEXT_MAX
    const bigBody = `Showing lines 10-20 of 500\nSTART_${'x'.repeat(CHAT_TEXT_MAX + 500)}_END`;
    j.apply(1, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'read-1', name: 'default_api:read_file', argumentsJson: readArgs } },
      generic: {
        result: {
          result: `Created At: 2026-12-29T05:00:00.123Z\nCompleted At: 2026-12-29T05:00:00.456Z\nDuration: 333ms\n\n${bigBody}`,
        },
      },
    }, false);
    const doneRead = rows.at(-1) as { content: Array<{ content?: { text?: string } }>; rawOutput: { output: string } };
    expect(doneRead).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', name: 'read_file', status: 'completed' });
    expect(doneRead.rawOutput.output.length).toBeLessThanOrEqual(CHAT_TEXT_MAX);
    expect(doneRead.rawOutput.output.startsWith('Showing lines 10-20 of 500\nSTART_')).toBe(true);
    expect(doneRead.rawOutput.output.endsWith('_END')).toBe(true);
    expect(doneRead.rawOutput.output).not.toContain('Created At:');
    expect(doneRead.content[0]?.content?.text).toBe(doneRead.rawOutput.output);

    // 3) read_file with string generic.result and fullOutputUri fallback
    j.apply(2, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'read-2', name: 'read_file', argumentsJson: '{"Path":"/work/b.ts"}' } },
      generic: { result: 'Created At: 2026-12-29T05:00:00Z\nCompleted At: 2026-12-29T05:00:01Z\nline 1\nline 2' },
    }, false);
    expect(rows.at(-1)).toMatchObject({ toolCallId: 'read-2', rawOutput: { output: 'line 1\nline 2' } });

    j.apply(3, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'read-3', name: 'read_resource', argumentsJson: '{"Uri":"mcp://docs/spec"}' } },
      generic: { result: { fullOutputUri: 'file:///tmp/read-out.txt' } },
    }, false);
    expect(rows.at(-1)).toMatchObject({ toolCallId: 'read-3', rawOutput: { output: 'The output was large and was saved to: file:///tmp/read-out.txt' } });

    // 4) step.viewFile fills content and missing path/line range
    j.apply(4, {
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'vf-1', name: 'view_file', argumentsJson: '{}' } },
      viewFile: { absolutePathUri: 'file:///work/c.ts', startLine: 5, endLine: 12, content: '5: const a = 1;' },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'vf-1',
      name: 'view_file',
      rawInput: { AbsolutePath: 'file:///work/c.ts', StartLine: 5, EndLine: 12 },
      rawOutput: { output: '5: const a = 1;' },
    });

    // 5) Failed read_file with timestamps-only result falls back to step.error
    j.apply(5, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: { toolCall: { id: 'read-err', name: 'read_file', argumentsJson: '{"Path":"/work/missing.ts"}' } },
      generic: { result: { result: 'Created At: 2026-12-29T05:00:00Z\nCompleted At: 2026-12-29T05:00:00Z\n' } },
      error: { shortError: 'file does not exist' },
    }, false);
    expect(rows.at(-1)).toMatchObject({
      toolCallId: 'read-err',
      status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'file does not exist' } }],
      rawOutput: { output: 'file does not exist' },
    });

    // 6) End-to-end StepJournal -> AgyConversation(diskAgents: true): Read shows range & text, invoke_subagent stays running
    const chat = new AgyConversation({ cwd: '/work', files: () => [], diskAgents: true });
    let seq = 0;
    const put = (d: 'h' | 'a', m: Record<string, unknown>) => chat.apply({ s: ++seq, t: 1_000 + seq, d, m }, []);
    const emit = (update: Record<string, unknown>) => put('a', { method: 'session/update', params: { sessionId: 's1', update } });
    const live = new StepJournal(emit);
    put('h', { method: 'session/new', id: 'open' });
    put('a', { id: 'open', result: { sessionId: 's1' } });
    live.apply(1, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'r-e2e', name: 'read_file', argumentsJson: readArgs } },
      generic: { result: { result: 'Created At: 2026-12-29T05:00:00Z\nCompleted At: 2026-12-29T05:00:01Z\nDuration: 12ms\n\nShowing lines 10-20 of 50\n10: hello' } },
    }, false);
    live.apply(2, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: { toolCall: { id: 'r-fail', name: 'read_file', argumentsJson: '{"Path":"/work/nope.ts"}' } },
      error: { userErrorMessage: 'Нет доступа к файлу' },
      generic: {},
    }, false);
    live.apply(3, {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { toolCall: { id: 'sub-e2e', name: 'invoke_subagent', argumentsJson: '{"Prompt":"проверь тесты"}' } },
      generic: { result: { result: 'Launched subagent background id' } },
    }, false);
    expect(chat.items().find(i => i.id === 'r-e2e')).toMatchObject({
      kind: 'tool',
      name: 'Read',
      title: 'src/a.ts',
      detail: 'src/a.ts\nстроки 10–20',
      result: 'Showing lines 10-20 of 50\n10: hello',
      status: 'ok',
    });
    expect(chat.items().find(i => i.id === 'r-fail')).toMatchObject({
      kind: 'tool',
      name: 'Read',
      title: 'nope.ts',
      detail: 'nope.ts',
      result: 'Нет доступа к файлу',
      status: 'error',
    });
    expect(chat.agents()).toEqual([expect.objectContaining({ id: 'sub-e2e', state: 'running' })]);
  });

  it('updates the correct indexed text and thought across steering, late edits, self turns and replay', () => {
    const chat = new AgyConversation({ cwd: tmp(), files: () => [] });
    let s = 0;
    const put = (d: 'h' | 'a', m: Record<string, unknown>) => chat.apply({ s: ++s, t: 1, d, m }, []);
    const emit = (update: Record<string, unknown>) => put('a', { method: 'session/update', params: { sessionId: 'a', update } });
    const j = new StepJournal(emit);
    put('h', { method: 'session/new', id: 'open' });
    put('a', { id: 'open', result: { sessionId: 'a' } });
    const prompt = (id: string) => put('h', { method: 'session/prompt', id, params: { shared: true, prompt: [{ type: 'text', text: id }] } });
    prompt('start');
    j.apply(1, { plannerResponse: { response: 'A', thinking: 'one' } }, false);
    prompt('steer');
    j.apply(1, { plannerResponse: { response: 'AB', thinking: 'one two' } }, false);
    j.apply(3, { plannerResponse: { response: 'next', thinking: 'second' } }, false);
    put('a', { id: 'start', result: {} });
    put('a', { id: 'steer', result: {} });
    j.apply(1, { plannerResponse: { modifiedResponse: 'edited', thinking: 'corrected' } }, false, true);
    j.apply(4, { plannerResponse: { response: 'wake' }, metadata: { modelUsage: { inputTokens: 7 } } }, false);
    emit({ sessionUpdate: 'usage_update', usage: j.takeUsage() });
    expect(chat.usage()?.antigravity.input).toBe(7);
    expect(chat.items().filter(i => i.kind === 'text').map(t => [t.text, !!t.live])).toEqual([['edited', false], ['next', false], ['wake', false]]);
    expect(chat.items().filter(i => i.kind === 'tool').map(t => t.detail)).toEqual(['corrected', 'second']);
    put('h', { method: 'session/load', id: 'replay', params: { sessionId: 'a' } });
    const replay = new StepJournal(emit);
    for (let i = 0; i < 2; i++) replay.apply(i, { userInput: { media: [{ mimeType: 'image/png' }] } }, true);
    put('a', { id: 'replay', result: {} });
    expect(chat.items().filter(i => i.kind === 'user').map(u => u.images)).toEqual([1, 1]);
  });

  it('authenticates terminal RPC separately and restores the shell environment only on sends', async () => {
    const messages: Buffer[] = [];
    const peer = http.createServer(async (req, res) => {
      messages.push(await read(req));
      res.end('ok');
    });
    const env = { CLOUD_CODE_URL: 'http://localhost:10345', USERPROFILE: 'real-home', [AGY_LS_TOKEN_ENV]: 'secret' };
    const route = new CascadeRoute(env, 'bridge-token', async () => '', false, () => false);
    const before = vi.fn(async () => {});
    try {
      const base = (await route.listen()).split('/').slice(0, 3).join('/') + '/' + SERVICE + '/';
      route.terminal(await listen(peer), 'secret', before);
      const headers = { 'x-codeium-csrf-token': 'secret', 'content-type': 'application/proto' };
      const send = base + 'SendUserCascadeMessage';
      const input = { method: 'POST', headers, body: 'native bytes' };
      expect((await fetch(send, { ...input, headers: {} })).status).toBe(403);
      expect((await fetch(send, { ...input, headers: { ...headers, origin: 'https://other.invalid' } })).status).toBe(403);
      expect(await (await fetch(base + 'Heartbeat', input)).text()).toBe('ok');
      expect(await (await fetch(send, input)).text()).toBe('ok');
      expect(before).toHaveBeenCalledOnce();
      expect(messages[0].toString()).toBe('native bytes');
      const body = messages[1].toString();
      expect(body.startsWith('native bytes')).toBe(true);
      expect(body).toContain('real-home');
      expect(body).toContain(env.CLOUD_CODE_URL);
      expect(body).not.toContain('secret');
      expect(body).not.toContain('bridge-token');
    } finally {
      route.close();
      peer.closeAllConnections();
      peer.close();
    }
  });

  it('sends generation only to the selected provider, keeps OAuth headers off the bridge and refuses cross-origin access', async () => {
    const received: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const mock = http.createServer(async (req, res) => {
      received.push({ url: req.url!, headers: req.headers, body: (await read(req)).toString() });
      if (req.url?.endsWith(':countTokens')) return res.end('{"totalTokens":15}');
      if (req.url?.endsWith(':generateContent')) return res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' }).end('{}');
      if (req.url?.startsWith('/bridge/')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"can');
        res.end('didates":[]}\n\ndata: [DONE]\n\n');
      } else res.end('{}');
    });
    const base = 'http://127.0.0.1:' + await listen(mock);
    const route = new CascadeRoute({ CLOUD_CODE_URL: base + '/geo', GOOGLE_GEMINI_BASE_URL: base + '/bridge/' },
      'local-token', async (id, index) => id === 'here' && index === 4 ? 'terminal rules' : '', true, id => id === 'here');
    try {
      const url = await route.listen();
      const request = { labels: { cascade_id: 'here', last_step_index: '4' }, contents: ['private'] };
      const body = JSON.stringify({ request, model: 'test', requestType: 'agent' });
      const endpoint = url + '/v1internal:streamGenerateContent?alt=sse';
      const opts = { method: 'POST', headers: { authorization: 'Bearer google' }, body };
      expect((await fetch(endpoint, { ...opts, headers: { origin: 'https://other.invalid' } })).status).toBe(403);
      expect((await fetch(endpoint, { ...opts, body: body.replace('here', 'other') })).status).toBe(403);
      await fetch(url + '/v1internal:recordTelemetry', opts);
      expect(received).toHaveLength(0);
      expect(await (await fetch(endpoint, opts)).text()).toBe('data: {"response":{"candidates":[]}}\n\n');
      expect(received[0].url).toBe('/bridge/v1beta/models/test:streamGenerateContent?alt=sse');
      expect(received[0].headers.authorization).toBeUndefined();
      expect(received[0].headers['x-goog-api-key']).toBe('local-token');
      expect(JSON.parse(received[0].body)).toMatchObject({ ...request, systemInstruction: { parts: [{ text: 'terminal rules' }] } });
      const cnt = await fetch(url + '/v1internal:COUNTtokens/', opts);
      expect(await cnt.json()).toEqual({ totalTokens: 15 });
      const error = await fetch(url + '/v1internal:generateContent', opts);
      expect(error.status).toBe(429);
      expect(error.headers.get('retry-after')).toBe('60');
      expect(error.headers.get('content-type')).toBe('application/json');
      received.splice(1);
      route.provider = false;
      await fetch(endpoint, opts);
      expect(received[1].url).toBe('/geo/v1internal:streamGenerateContent?alt=sse');
      expect(received[1].headers.authorization).toBe('Bearer google');
      expect(received[1].body).toContain('terminal rules');
      expect(received[1].body).not.toContain('local-token');
    } finally {
      route.close();
      mock.closeAllConnections();
      mock.close();
    }
  });

  async function openHost(
    root: string,
    opts: {
      selfTurnSettleMs?: number;
      selfTurnIdleMs?: number;
      trackState?: boolean;
      onHook?: (event: string, payload: Record<string, unknown>) => Promise<void> | void;
      getModelConfig?: () => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown };
      initialInfo?: Partial<SessionInfo>;
      beginPrompt?: string;
      agyModelName?: (id: string) => string | undefined;
      onAgySessionModels?: (ids: readonly string[]) => void;
    } = {},
  ) {
    const dir = tmp();
    const id = randomUUID();
    vi.stubEnv('QED_HOME', root);
    vi.stubEnv('QED_SESSION', '');
    vi.stubEnv(AGY_LS_TOKEN_ENV, agyLsToken(id));
    let sid = randomUUID();
    let failAnswer = false;
    let failLoads = 0;
    let noEcho = false;
    let failedSteer = false;
    const rpc: Array<{ method: string; args: Record<string, unknown> }> = [];
    let stream: http.ServerResponse | undefined;
    let running = false;
    const steps: AgyStep[] = [];
    const select = (index?: number) => ({
      conversationId: sid, trajectoryId: 'tr',
      status: running ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      mainTrajectoryUpdate: { stepsUpdate: {
        ...(index === undefined ? { steps } : { steps: [steps[index]], indices: [index] }), totalLength: steps.length,
      } },
    });
    function update(index: number, step: AgyStep) {
      steps[index] = step.userInput ? { type: 'CORTEX_STEP_TYPE_USER_INPUT', ...step } :
        step.plannerResponse ? { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', ...step } : step;
      stream?.write(frame({ update: select(index) }));
    }
    const server = http.createServer(async (req, res) => {
      if (req.headers['x-codeium-csrf-token'] !== agyLsToken(id)) return res.writeHead(403).end();
      const method = req.url!.split('/').pop()!;
      const body = await read(req);
      const subscribe = method === 'StreamAgentStateUpdates';
      const args = JSON.parse(body.subarray(subscribe ? 5 : 0).toString());
      rpc.push({ method, args });
      if (subscribe) {
        stream = res;
        res.writeHead(200, { 'Content-Type': 'application/connect+json' });
        res.write(frame({ update: select() }));
        return;
      }
      let reply = {};
      if (method === 'StartCascade') {
        if (steps.length) { sid = randomUUID(); steps.length = 0; }
        reply = { cascadeId: sid };
      }
      if (method === 'RevertToCascadeStep') steps.splice(Number(args.stepIndex) + 1);
      if (method === 'GetCascadeTrajectory' && failLoads > 0) {
        failLoads--;
        return res.writeHead(503).end('offline');
      }
      if (method === 'HandleCascadeUserInteraction' && failAnswer) return res.writeHead(400).end('retry');
      if (method === 'GetCascadeModelConfigData') {
        if (opts.getModelConfig) {
          const custom = await opts.getModelConfig();
          if (custom.status && custom.status !== 200) {
            return res.writeHead(custom.status).end(typeof custom.body === 'string' ? custom.body : JSON.stringify(custom.body));
          }
          reply = custom.body as Record<string, unknown>;
        } else {
          reply = { clientModelConfigs: ['low', 'high'].map(level => ({
            modelId: 'gemini-4-neon-' + level, modelOrAlias: { model: 'M_' + level },
          })) };
        }
      }
      if (method === 'GetCascadeTrajectory') reply = { status: select().status, trajectory: { trajectoryId: 'tr', steps } };
      if (method === 'SendUserCascadeMessage') {
        if (noEcho) return res.end('{}');
        if (failedSteer) {
          running = false;
          update(steps.length, { plannerResponse: { response: 'final before error' } });
          return res.writeHead(503).end('rejected');
        }
        running = true;
        update(steps.length, { userInput: { items: args.items, clientMessageId: args.clientMessageId } });
        update(steps.length, { plannerResponse: { response: 'half' } });
      }
      if (method === 'CancelCascadeInvocation') {
        running = false;
        update(steps.length, { status: 'CORTEX_STEP_STATUS_CANCELED' });
      }
      res.end(JSON.stringify(reply));
    });
    const port = await listen(server);
    const daemon = path.join(dir, '.gemini', AGY_APP_DATA_DIR, 'daemon');
    fs.mkdirSync(daemon, { recursive: true });
    const stay = 'setInterval(() => {}, 60000);';
    // Tiny child processes stand in for agy.exe. The HTTP peer above controls precisely when each frame arrives.
    const start = "require('node:fs').writeFileSync(" + JSON.stringify(path.join(daemon, 'cli-server.json')) +
      ',JSON.stringify({pid:process.pid,port:' + port + ',csrfToken:process.env.' + AGY_LS_TOKEN_ENV + '}));' + stay;
    const terminal = "require('node:fs').writeFileSync('tui.json', JSON.stringify(process.argv));" + stay;
    const spec: AgyHostSpec = {
      cwd: dir, journal: path.join(dir, 'journal'), log: path.join(dir, 'log'), token: 'a'.repeat(64), port: 0,
      acp: { file: process.execPath, args: ['--invalid'] },
      server: { home: dir, args: ['-e', start], provider: false },
      tui: { file: process.execPath, args: ['-e', terminal, '--'], env: {} },
    };
    let host = new AgyHost(spec);
    let stopped = host.run();
    const info = { session_id: id, cwd: dir, state: 'starting', ...opts.initialInfo } as SessionInfo;
    const stops: unknown[] = [];
    const stopPayloads: Array<Record<string, unknown>> = [];
    const hooks: string[] = [];
    const app: AgyApp = {
      log: vi.fn(), version: 'test', info: () => info, changed: vi.fn(), live: () => true,
      markIdle: vi.fn(() => { info.state = 'idle'; }), port: () => 0, sleepHold: () => null, limitHit: async () => undefined,
      hookEnv: () => ({}), sessionParams: () => ({ cwd: dir, systemPrompt: 'system rules' }),
      ...(opts.agyModelName ? { agyModelName: opts.agyModelName } : {}),
      ...(opts.onAgySessionModels ? { onAgySessionModels: opts.onAgySessionModels } : {}),
      runHook: async (event, p) => {
        hooks.push(event);
        if (opts.onHook) await opts.onHook(event, p);
        if (opts.trackState) {
          if (event === 'user-prompt-submit') {
            info.state = 'running';
            delete info.background_kinds;
          } else if (event === 'stop') {
            info.state = stopState(p);
            const kinds = awaitedWork(p);
            if (info.state === 'background' && kinds.length) info.background_kinds = kinds;
            else delete info.background_kinds;
            const ask = stopAsk(p);
            if (ask) info.last_ask = ask;
            else delete info.last_ask;
          }
        }
        if (event === 'stop') {
          stops.push(p.last_assistant_message);
          stopPayloads.push(p);
        }
        return { context: event === 'session-start' ? 'session rules' : '', block: null };
      },
    };
    const chat = new AgyChat({ file: 'agy:' + id, cwd: dir, journal: spec.journal, pollMs: 30, onOps: vi.fn(), files: () => [] });
    const connect = () => {
      const session = new AgySession(app, id, host.port, {
        token: spec.token,
        bridgeToken: 'bridge',
        resolvePort: () => host.port || null,
        ...(opts.selfTurnSettleMs !== undefined ? { selfTurnSettleMs: opts.selfTurnSettleMs } : {}),
        ...(opts.selfTurnIdleMs !== undefined ? { selfTurnIdleMs: opts.selfTurnIdleMs } : {}),
      });
      session.bindChat(chat);
      return session;
    };
    let s = connect();
    // Keep only the journal and the saved trajectory. A new holder has a new CascadeEngine.
    const restart = async () => {
      s.close();
      host.stop(0);
      await stopped;
      stream = undefined;
      running = false;
      spec.port = 0;
      spec.conversation = sid;
      host = new AgyHost(spec);
      stopped = host.run();
      s = connect();
      return s;
    };
    const sends = () => rpc.filter(r => r.method === 'SendUserCascadeMessage');
    const close = async () => {
      s.close();
      chat.stop();
      host.stop(0);
      server.closeAllConnections();
      server.close();
      await stopped;
    };
    try {
      await chat.start();
      expect(await s.waitReady(12_000)).toBe(true);
      await s.connect();
      await s.begin(app.sessionParams(info), opts.beginPrompt ? { prompt: opts.beginPrompt } : {});
      expect(s.sharedServer()?.port).toBe(port);
      await check(() => expect(stream).toBeDefined());
      return {
        dir, steps, rpc, sends, select, update, spec, info, stops, stopPayloads, hooks, chat, connect, restart, close,
        get s() { return s; }, get host() { return host; },
        get stream() { return stream; }, get sid() { return sid; },
        set running(value: boolean) { running = value; }, set failLoads(n: number) { failLoads = n; },
        set failAnswer(value: boolean) { failAnswer = value; }, set noEcho(value: boolean) { noEcho = value; },
        set failedSteer(value: boolean) { failedSteer = value; },
      };
    } catch (e) { await close(); throw e; }
  }

  it.each([false, true])('reopens the same journal on wake and delivers queued input once (mid-turn: %s)', async (interrupted) => {
    const t = await openHost(tmp());
    try {
      const { sid, dir, chat, spec, rpc, stops } = t;
      await t.s.send('first', []);
      await check(() => expect(chat.items()).toContainEqual(expect.objectContaining({ text: 'half' })));
      if (!interrupted) {
        t.running = false;
        t.update(1, { plannerResponse: { response: 'finished' } });
        await check(() => expect(stops).toEqual(['finished']));
      }
      const before = [...stops];
      const s = await t.restart();
      const queued = s.send('wake', []);
      await s.launch({ cwd: dir }, { conversation: sid });
      await queued;
      expect(s.sessionId).toBe(sid);
      expect(rpc.filter(r => r.method === 'StartCascade')).toHaveLength(1);
      expect(rpc.filter(r => r.method === 'GetCascadeModelConfigData')).toHaveLength(2);
      await check(() => expect(t.steps).toHaveLength(4));
      await check(() => expect(t.stream).toBeDefined());
      const entries = readJournal(spec.journal).entries;
      expect(entries.filter(e => e.m.ev === 'start')).toHaveLength(2);
      expect(entries.some(e => e.m.ev === 'exit')).toBe(false);
      expect(t.sends()).toHaveLength(2);
      expect(t.sends()[1].args.cascadeId).toBe(sid);
      t.running = false;
      t.update(3, { plannerResponse: { response: 'awake' } });
      await check(() => expect(stops).toEqual([...before, 'awake']));
      await chat.readNow();
      expect(s.isWorking()).toBe(false);
      expect(chat.conversation().pending.size).toBe(0);
      expect(chat.items().filter(i => i.kind === 'user').map(u => u.text)).toEqual(['first', 'wake']);
      expect(chat.items().some(i => i.kind === 'note' && i.note === 'error')).toBe(false);
    } finally { await t.close(); }
  });

  it('rejoins a live holder after a restart without taking unacknowledged stops from the dead process', async () => {
    const t = await openHost(tmp());
    try {
      await t.s.send('first', []);
      await check(() => expect(t.steps).toHaveLength(2));
      t.s.close();
      t.running = false;
      t.update(1, { plannerResponse: { response: 'old' } });
      await check(() => expect(t.host.busy()).toBe(false));
      const s = await t.restart();
      await s.launch({ cwd: t.dir }, { conversation: t.sid });
      s.close();
      const adopted = t.connect();
      try {
        await adopted.attach();
        expect(adopted.sessionId).toBe(t.sid);
        expect(t.stops).toEqual([]);
        expect(t.rpc.filter(r => r.method === 'GetCascadeModelConfigData')).toHaveLength(2);
      } finally { adopted.close(); }
    } finally { await t.close(); }
  });

  it('keeps the load failure visible and refuses queued and later input on the empty server', async () => {
    const t = await openHost(tmp());
    try {
      const s = await t.restart();
      t.failLoads = 1;
      const queued = s.send('early', []);
      await expect(s.launch({ cwd: t.dir }, { conversation: t.sid })).rejects.toThrow(/503.*offline/);
      await expect(queued).rejects.toThrow(/503.*offline/);
      expect(s.sessionId).toBeNull();
      expect(s.acceptsInput()).toBe(false);
      expect(s.client?.isOpen()).toBeFalsy();
      await expect(s.send('later', [])).rejects.toThrow(/503.*offline/);
      await t.chat.readNow();
      expect(t.chat.items()).toContainEqual(expect.objectContaining({ note: 'error', text: expect.stringMatching(/503.*offline/) }));
      expect(readJournal(t.spec.journal).entries.some(e => e.m.method === 'session/prompt')).toBe(false);
      expect(t.info.agy_session).toBe(t.sid);
    } finally { await t.close(); }
  });

  it('distinguishes a missing connection, an unopened conversation and a changed one', async () => {
    const t = await openHost(tmp());
    try {
      const s = await t.restart();
      expect(await s.waitReady(12_000)).toBe(true);
      await s.connect();
      const c = s.client!;
      const stale = () => c.request('qed/context', { sessionId: 'stale' });
      await expect(stale()).rejects.toThrow(/подключись/);
      await c.request('initialize', {});
      await expect(stale()).rejects.toThrow(/ещё не открыт/);
      await c.request('session/load', { sessionId: t.sid });
      await expect(stale()).rejects.toThrow(/уже сменился/);
    } finally { await t.close(); }
  });

  it('keeps concurrent hosts isolated while the terminal and chat steer an active turn', async () => {
    const root = tmp();
    const a = await openHost(root);
    try {
      const b = await openHost(root);
      try {
        expect(a.sid).not.toBe(b.sid);
        expect(a.s.sharedServer()?.port).not.toBe(b.s.sharedServer()?.port);
        await Promise.all([a.s.send('first', []), b.s.send('second', [])]);
        await check(() => expect([a.steps.length, b.steps.length]).toEqual([2, 2]));
        const ack = vi.spyOn(a.s.client!, 'finishStop').mockResolvedValueOnce({ ok: false, error: 'ack lost' });
        a.update(2, { userInput: {} });
        a.update(2, { userInput: { items: [{ text: 'steer' }] } });
        a.update(1, { plannerResponse: { response: 'half extended' } });
        a.running = false;
        a.update(3, { plannerResponse: { response: 'last block' } });
        await check(() => expect(a.stops).toEqual(['last block']));
        await a.chat.readNow();
        expect(a.chat.items().filter(i => i.kind === 'text').map(t => t.text)).toEqual(['half extended', 'last block']);
        expect(b.s.isWorking()).toBe(true);
        await b.s.send('more', []);
        await check(() => expect(b.sends()).toHaveLength(2));
        b.running = false;
        b.update(3, { plannerResponse: { response: 'other' } });
        await check(() => expect(b.stops).toEqual(['other']));
        expect(a.sends()).toHaveLength(1);
        await check(() => expect(ack).toHaveBeenCalledTimes(2));
        expect(a.stops).toEqual(['last block']);
        await b.chat.readNow();
        expect(b.chat.items().filter(i => i.kind === 'user').map(u => u.text)).toEqual(['second', 'more']);
      } finally { await b.close(); }
    } finally { await a.close(); }
  }, 45_000);

  it('keeps one turn across terminal and board reconnects and journals native input, answers and cancellation', async () => {
    const test = await openHost(tmp());
    const { dir, steps, rpc, host, sends, select, update, spec, info, stops, chat, connect } = test;
    let s = test.s;
    try {
      await s.restyle('obsolete rule');
      await s.restyle('style rules');
      const pic = path.join(dir, 'blue.png');
      fs.writeFileSync(pic, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
      await s.send('chat', [pic]);
      await check(() => expect(chat.items()).toContainEqual(expect.objectContaining({ kind: 'text', text: 'half' })));
      expect(sends()[0].args).toMatchObject({
        items: [{ text: 'chat' }], media: [{ mimeType: 'image/png', inlineData: expect.any(String) }],
        cascadeConfig: { plannerConfig: { planModel: 'M_low' } },
      });
      for (const rule of ['system rules', 'session rules', 'style rules']) expect(JSON.stringify(sends())).toContain(rule);
      expect(JSON.stringify(sends())).not.toContain('obsolete rule');
      s.terminalAttached();
      await check(() => expect(fs.existsSync(path.join(dir, 'tui.json'))).toBe(true));
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'tui.json'), 'utf8')).slice(-3)).toEqual(['--server', '--conversation', test.sid]);
      expect(host.busy()).toBe(true);
      s.terminalDetached();
      await check(() => expect(host.tuiOpen).toBe(false));
      expect(s.isWorking()).toBe(true);
      s.terminalAttached();
      await check(() => expect(host.tuiOpen).toBe(true));
      await expect(s.changeSelection(info, { provider: 'new' })).rejects.toThrow(/между ходами/);
      expect(info.agy_provider).toBeUndefined();
      s.close();
      s = connect();
      await s.attach();
      expect(s.isWorking()).toBe(true);
      const old = test.stream!;
      old.end();
      await check(() => expect(test.stream).not.toBe(old));
      test.running = false;
      update(1, { plannerResponse: { response: 'half and rest' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(stops).toEqual(['half and rest']));
      expect(sends()).toHaveLength(1);
      expect(rpc.filter(r => r.method === 'StartCascade')).toHaveLength(1);
      test.running = true;
      update(2, { userInput: { items: [{ text: 'terminal' }], userConfig: { plannerConfig: { planModel: 'M_high' } } } });
      const question = { metadata: { toolCall: { id: 'q', name: 'ask_question' } },
        askQuestion: { questions: [{ question: 'pick', options: [{ id: 'A', text: 'red' }, { id: 'B', text: 'blue' }] }] } };
      update(3, { ...question, status: 'CORTEX_STEP_STATUS_WAITING' });
      await check(() => expect(chat.conversation().openAsk()?.ask).toBe('agy-ask:q'));
      expect(s.hasOpenAsk()).toBe(true);
      // `chat` polls the journal on disk while `info.agy_effort` updates on live WS delivery to `s`.
      await check(() => expect(info.agy_effort).toBe('high'));
      expect(s.toTerminal('agy-ask:q')).toBe(true);
      s.close();
      info.state = 'starting';
      s = connect();
      await s.attach();
      expect(info.state).toBe('waiting');
      expect(info.last_ask).toBe('pick');
      test.failAnswer = true;
      await expect(s.answer('agy-ask:q', { pick: 'blue' })).rejects.toThrow(/не передан/);
      expect(s.hasOpenAsk()).toBe(true);
      test.failAnswer = false;
      const answering = s.answer('agy-ask:q', { pick: 'blue' });
      await expect(s.answer('agy-ask:q', { pick: 'blue' })).rejects.toThrow(/отправляется/);
      expect(await answering).toBe(true);
      await check(() => expect(info.state).toBe('running'));
      await check(() => expect(rpc.find(r => r.method === 'HandleCascadeUserInteraction')?.args).toMatchObject({
        interaction: { stepIndex: 3, trajectoryId: 'tr', askQuestion: { responses: [{ selectedOptionIds: ['B'] }] } },
      }));
      update(3, { ...question, status: 'CORTEX_STEP_STATUS_DONE' });
      await s.interrupt();
      await check(() => expect(stops).toEqual(['half and rest', '']));
      await check(() => expect(fs.readFileSync(spec.journal, 'utf8').match(/"handledStop"/g)).toHaveLength(2));
      await chat.readNow();
      expect(chat.items().filter(i => i.kind === 'user').map(i => i.text)).toEqual(['chat', 'terminal']);
      s.close();
      s = connect();
      await s.attach();
      expect(s.isWorking()).toBe(false);
      await s.changeSelection(info, { provider: 'new', model: 'custom' });
      expect(stops).toHaveLength(2);
      expect(host.tuiOpen).toBe(true);

      // A whole terminal turn, including IDLE, happened without a board. Replay must claim Stop once.
      s.close();
      test.running = true;
      update(5, {});
      update(5, { userInput: { items: [{ text: 'while away' }], userConfig: { plannerConfig: { planModel: 'M_low' } } } });
      test.running = false;
      update(6, { plannerResponse: { response: 'offline' } });
      test.running = true;
      update(7, { userInput: { items: [{ text: 'still away' }] } });
      test.running = false;
      update(8, { plannerResponse: { response: 'second offline' } });
      await check(() => expect(fs.readFileSync(spec.journal, 'utf8')).toContain('second offline'));
      s = connect();
      await s.attach();
      await check(() => expect(stops).toEqual(['half and rest', '', 'offline', 'second offline']));
      expect(info.agy_effort).toBe('low');
      expect(info.agy_model).toBe('custom');
      s.close();
      s = connect();
      await s.attach();
      await s.changeSelection(info, { provider: null });
      expect(stops).toHaveLength(4);
      await chat.readNow();
      expect(chat.items().filter(i => i.kind === 'user').map(i => i.text)).toEqual(['chat', 'terminal', 'while away', 'still away']);

      // A replacement branch can be the same length and its first frame sparse.
      steps.splice(7);
      steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items: [{ text: 'new branch' }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'branch reply' } });
      test.stream!.write(frame({ update: select(7) }));
      await check(() => expect(stops.at(-1)).toBe('branch reply'));
      await chat.readNow();
      expect(chat.items().some(i => i.kind === 'user' && i.text === 'still away')).toBe(false);
      const target = chat.items().find(i => i.kind === 'user' && i.text === 'new branch')!;
      await rewindAgy(s, target.id, false);
      expect(rpc.filter(r => r.method === 'RevertToCascadeStep')).toHaveLength(1);
      expect(chat.items().some(i => i.kind === 'user' && i.text === 'new branch')).toBe(false);

      // A TUI turn starts in the gap between the close and load of a rewind.
      await s.reloadAround(async () => {
        test.running = true;
        steps.push({ userInput: { items: [{ text: 'race' }] } }, { plannerResponse: { response: 'part' } });
      });
      await check(() => expect(s.isWorking()).toBe(true));
      await check(() => expect(chat.items()).toContainEqual(expect.objectContaining({ text: 'part' })));
      test.running = false;
      update(steps.length - 1, { plannerResponse: { response: 'part two' } });
      await check(() => expect(stops.at(-1)).toBe('part two'));
      expect(chat.items().filter(i => i.kind === 'user' && i.text === 'race')).toHaveLength(1);

      // Even if both load attempts fail, keep following the native terminal.
      const lastStream = test.stream;
      await expect(s.reloadAround(async () => { test.failLoads = Infinity; })).rejects.toThrow();
      test.failLoads = 0;
      await check(() => expect(test.stream).not.toBe(lastStream));
      test.running = true;
      update(steps.length, { userInput: { items: [{ text: 'terminal again' }] } });
      const ask = (id: string) => ({ ...question, metadata: { toolCall: { id, name: 'ask_question' } } });
      update(steps.length, { ...ask('native'), status: 'CORTEX_STEP_STATUS_WAITING' });
      await check(() => expect(s.toTerminal('agy-ask:native')).toBe(true));
      update(steps.length - 1, { ...ask('native'), status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(info.state).toBe('running'));
      expect(info.last_ask).toBeUndefined();
      update(steps.length, { ...ask('other'), status: 'CORTEX_STEP_STATUS_WAITING' });
      await check(() => expect(s.heldQuestion()).toBe('pick'));
      await s.send('custom answer', []);
      expect(rpc.filter(r => r.method === 'HandleCascadeUserInteraction').at(-1)?.args).toMatchObject({
        interaction: { askQuestion: { responses: [{ writeInResponse: 'custom answer' }] } },
      });
      expect(sends()).toHaveLength(1);
      update(steps.length - 1, { ...ask('other'), status: 'CORTEX_STEP_STATUS_DONE' });
      test.running = false;
      update(steps.length, { plannerResponse: { response: 'next answer' } });
      await check(() => expect(stops.at(-1)).toBe('next answer'));

      test.noEcho = true;
      await s.send('/noecho', []);
      await check(() => expect(sends()).toHaveLength(2));
      await check(() => expect(s.isWorking()).toBe(false));
      test.noEcho = false;
      test.running = true;
      update(steps.length, { userInput: { items: [{ text: 'terminal steering' }] } });
      await check(() => expect(s.isWorking()).toBe(true));
      test.failedSteer = true;
      await s.send('failed steer', []);
      await check(() => expect(stops.at(-1)).toBe('final before error'));
      expect(s.isWorking()).toBe(false);
      const previous = test.sid;
      await s.send('/new', []);
      expect(test.sid).not.toBe(previous);
      await check(() => expect(JSON.parse(fs.readFileSync(path.join(dir, 'tui.json'), 'utf8')).at(-1)).toBe(test.sid));
    } finally {
      s.close();
      await test.close();
    }
  }, 45_000);

  it('T-337: mid-turn step cancellation (manage_task kill) does not return cancelled or wipe live background commands, while explicit/TUI cancel still cancels', async () => {
    const t = await openHost(tmp());
    try {
      // 1) Mid-turn step cancel (manage_task kill) followed by a later plannerResponse DONE and 2 live background commands
      await t.s.send('run jobs', []);
      await check(() => expect(t.steps).toHaveLength(2));
      const killedMeta = { toolCall: { id: 'cmd_killed', name: 'run_command', argumentsJson: '{"CommandLine":"sleep 60"}' } };
      t.update(2, { metadata: killedMeta, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.update(2, { metadata: killedMeta, status: 'CORTEX_STEP_STATUS_CANCELED' });
      t.update(3, { metadata: { toolCall: { id: 'kill_call', name: 'manage_task', argumentsJson: '{"Action":"kill"}' } }, status: 'CORTEX_STEP_STATUS_DONE' });
      t.update(4, { plannerResponse: { response: 'Запустил фоновые задачи.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      const bg1 = { toolCall: { id: 'cmd_bg_1', name: 'run_command', argumentsJson: '{"CommandLine":"node wait1.js"}' } };
      const bg2 = { toolCall: { id: 'cmd_bg_2', name: 'run_command', argumentsJson: '{"CommandLine":"node wait2.js"}' } };
      t.update(5, { metadata: bg1, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.update(6, { metadata: bg2, status: 'CORTEX_STEP_STATUS_RUNNING' });
      // Out-of-order late cancel frame for the earlier step index (2 < plannerDoneStep 4) must still not poison the turn
      t.update(2, { metadata: killedMeta, status: 'CORTEX_STEP_STATUS_CANCELED' });
      t.running = false;
      t.update(6, { metadata: bg2, status: 'CORTEX_STEP_STATUS_RUNNING' });

      await check(() => expect(t.stopPayloads).toHaveLength(1));
      expect(t.stopPayloads[0]).toMatchObject({
        last_assistant_message: 'Запустил фоновые задачи.',
        stop_hook_active: false,
      });
      const bgTasks = t.stopPayloads[0].background_tasks as Array<{ id: string }>;
      expect(bgTasks.map((x) => x.id).sort()).toEqual(['cmd_bg_1', 'cmd_bg_2']);
      const promptReplies1 = readJournal(t.spec.journal).entries.filter((e) => e.d === 'a' && e.m.result && typeof (e.m.result as { stopReason?: unknown }).stopReason === 'string');
      expect((promptReplies1.at(-1)?.m.result as { stopReason: string }).stopReason).toBe('end_turn');
      await t.chat.readNow();
      expect(t.chat.items().some((i) => i.kind === 'note' && /Остановлено/.test(i.text))).toBe(false);

      // 2) Native TUI cancel (step cancelled at index >= last plannerResponse DONE): stopReason is cancelled,
      //    but because no QED session/cancel was sent, still-running earlier background commands stay tracked
      t.running = true;
      t.update(7, { userInput: { items: [{ text: 'tui work' }] } });
      t.update(8, { plannerResponse: { response: 'working' }, status: 'CORTEX_STEP_STATUS_DONE' });
      const tuiCmd = { toolCall: { id: 'cmd_tui', name: 'run_command', argumentsJson: '{"CommandLine":"node tui.js"}' } };
      t.update(9, { metadata: tuiCmd, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.running = false;
      t.update(9, { metadata: tuiCmd, status: 'CORTEX_STEP_STATUS_CANCELED' });

      await check(() => expect(t.stopPayloads).toHaveLength(2));
      const promptReplies2 = readJournal(t.spec.journal).entries.filter((e) => e.d === 'a' && e.m.result && typeof (e.m.result as { stopReason?: unknown }).stopReason === 'string');
      expect((promptReplies2.at(-1)?.m.result as { stopReason: string }).stopReason).toBe('cancelled');
      expect((t.stopPayloads[1].background_tasks as Array<{ id: string }>).map((x) => x.id).sort()).toEqual(['cmd_bg_1', 'cmd_bg_2']);

      // 3) Explicit QED Esc (`s.interrupt()` → `session/cancel` with killBackgroundTasks: true) DOES clear background tasks
      await t.s.send('stop all', []);
      await check(() => expect(t.s.isWorking()).toBe(true));
      await t.s.interrupt();
      await check(() => expect(t.stopPayloads).toHaveLength(3));
      const promptReplies3 = readJournal(t.spec.journal).entries.filter((e) => e.d === 'a' && e.m.result && typeof (e.m.result as { stopReason?: unknown }).stopReason === 'string');
      expect((promptReplies3.at(-1)?.m.result as { stopReason: string }).stopReason).toBe('cancelled');
      expect(t.stopPayloads[2].background_tasks).toEqual([]);
    } finally {
      await t.close();
    }
  }, 30_000);

  it('T-344: shared-server self-turn ignores 3s text silence, closes only on CascadeEngine IDLE, survives rejoin/reconnect and Esc cancel', async () => {
    let holdStop: Promise<void> | null = null;
    let enteredHeldStop!: () => void;
    let releaseHeldStop!: () => void;
    const t = await openHost(tmp(), {
      selfTurnSettleMs: 60,
      selfTurnIdleMs: 180,
      trackState: true,
      onHook: async (event) => {
        if (event === 'stop' && holdStop) {
          const wait = holdStop;
          holdStop = null;
          enteredHeldStop();
          await wait;
        }
      },
    });
    let s = t.s;
    try {
      // 1) Initial prompt launches a background command and finishes into `background`
      await s.send('run bg job', []);
      await check(() => expect(t.steps).toHaveLength(2));
      const bg1 = { toolCall: { id: 'cmd_bg_1', name: 'run_command', argumentsJson: '{"CommandLine":"node job1.js"}' } };
      t.update(2, { metadata: bg1, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.running = false;
      t.update(1, { plannerResponse: { response: 'Запустил первую задачу в фоне.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(t.stopPayloads).toHaveLength(1));
      expect(t.info.state).toBe('background');
      expect(t.info.background_kinds).toEqual(['shell']);

      // 2) Background command finishes → self-turn starts and emits intermediate text, then pauses well past selfTurnSettleMs AND selfTurnIdleMs
      t.running = true;
      t.update(2, { metadata: bg1, status: 'CORTEX_STEP_STATUS_DONE', runCommand: { output: 'ok', exitCode: 0 } });
      t.update(3, { plannerResponse: { response: 'Команда завершилась, проверяю детали...' } });
      await check(() => expect(s.isWorking()).toBe(true));
      expect(t.info.state).toBe('running');

      await new Promise((r) => setTimeout(r, 350));
      // Must NOT falsely stop or transition to waiting while CascadeEngine is still RUNNING
      expect(t.stopPayloads).toHaveLength(1);
      expect(s.isWorking()).toBe(true);
      expect(t.info.state).toBe('running');

      // Subsequent tool call + final text, still RUNNING
      const read1 = { toolCall: { id: 'read_1', name: 'read_file', argumentsJson: '{"Path":"report.txt"}' } };
      t.update(4, { metadata: read1, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.update(4, { metadata: read1, status: 'CORTEX_STEP_STATUS_DONE' });
      t.update(5, { plannerResponse: { response: 'Всё проверил.\nТебе: посмотри итог.' }, status: 'CORTEX_STEP_STATUS_DONE', metadata: { modelUsage: { inputTokens: 42 } } });
      await new Promise((r) => setTimeout(r, 140));
      expect(t.stopPayloads).toHaveLength(1);
      expect(t.info.state).toBe('running');

      // Real CascadeEngine IDLE ends the self-turn once and writes handledStop
      t.running = false;
      t.stream!.write(frame({ update: t.select() }));
      await check(() => expect(t.stopPayloads).toHaveLength(2));
      expect(t.stopPayloads[1]).toMatchObject({
        last_assistant_message: 'Всё проверил.\nТебе: посмотри итог.',
        stop_hook_active: true,
        background_tasks: [],
      });
      expect(t.info.state).toBe('waiting');
      expect(s.isWorking()).toBe(false);
      await check(() => expect(fs.readFileSync(t.spec.journal, 'utf8').match(/"handledStop"/g)).toHaveLength(2));

      // 3) Rejoin mid-self-turn preserves running without firing Stop; rejoin after offline IDLE claims Stop once (and never twice)
      await s.send('run bg job 2', []);
      await check(() => expect(t.steps).toHaveLength(8));
      const bg2 = { toolCall: { id: 'cmd_bg_2', name: 'run_command', argumentsJson: '{"CommandLine":"node job2.js"}' } };
      t.update(8, { metadata: bg2, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.running = false;
      t.update(7, { plannerResponse: { response: 'Запустил вторую задачу.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(t.stopPayloads).toHaveLength(3));
      expect(t.info.state).toBe('background');

      t.running = true;
      t.update(8, { metadata: bg2, status: 'CORTEX_STEP_STATUS_DONE', runCommand: { output: 'ok2', exitCode: 0 } });
      t.update(9, { plannerResponse: { response: 'Обрабатываю второй результат...' } });
      await check(() => expect(s.isWorking()).toBe(true));

      // Server restarts mid-self-turn
      s.close();
      t.info.state = 'background';
      s = t.connect();
      await s.attach();
      expect(s.isWorking()).toBe(true);
      expect(t.info.state).toBe('running');
      await new Promise((r) => setTimeout(r, 220));
      expect(t.stopPayloads).toHaveLength(3);
      expect(t.info.state).toBe('running');

      // Server goes down, self-turn finishes offline, server rejoins → Stop fires once
      s.close();
      t.update(9, { plannerResponse: { response: 'Второй итог готов.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      t.running = false;
      t.stream!.write(frame({ update: t.select() }));
      await check(() => expect(fs.readFileSync(t.spec.journal, 'utf8')).toContain('Второй итог готов.'));
      await check(() => expect(t.host.busy()).toBe(false));
      s = t.connect();
      await s.attach();
      await check(() => expect(t.stopPayloads).toHaveLength(4));
      expect(t.stopPayloads[3]).toMatchObject({ last_assistant_message: 'Второй итог готов.', stop_hook_active: true, background_tasks: [] });
      expect(t.info.state).toBe('waiting');
      await check(() => expect(fs.readFileSync(t.spec.journal, 'utf8').match(/"handledStop"/g)).toHaveLength(4));

      // Another rejoin must NOT re-fire Stop for the already handled self-turn
      s.close();
      s = t.connect();
      await s.attach();
      await new Promise((r) => setTimeout(r, 120));
      expect(t.stopPayloads).toHaveLength(4);

      // 4) In-flight Stop race in shared-server mode: a new self-turn wakes up while the previous Stop is still running
      const entered = new Promise<void>((r) => { enteredHeldStop = r; });
      holdStop = new Promise<void>((r) => { releaseHeldStop = r; });
      t.running = true;
      t.update(10, { plannerResponse: { response: 'Короткий self-turn.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(s.isWorking()).toBe(true));
      t.running = false;
      t.stream!.write(frame({ update: t.select() }));
      await entered;

      // While Stop hook #5 is in-flight, a new self-turn starts with a tool call
      t.running = true;
      const raceTool = { toolCall: { id: 'race_cmd', name: 'read_file', argumentsJson: '{"Path":"a.ts"}' } };
      t.update(11, { metadata: raceTool, status: 'CORTEX_STEP_STATUS_RUNNING' });
      await check(() => expect(s.isWorking()).toBe(true));
      releaseHeldStop();
      await check(() => expect(t.stopPayloads).toHaveLength(5));
      // Status MUST recover to running, NOT stick in waiting!
      await check(() => expect(t.info.state).toBe('running'));

      // 5) Esc during an active shared-server self-turn cancels via CascadeEngine and fires Stop once with interrupted
      await s.interrupt();
      await check(() => expect(t.stopPayloads).toHaveLength(6));
      expect(t.stopPayloads[5]).toMatchObject({ last_assistant_message: '', stop_hook_active: true, background_tasks: [] });
      expect(s.isWorking()).toBe(false);
      expect(t.info.state).toBe('waiting');
      await new Promise((r) => setTimeout(r, 120));
      expect(t.stopPayloads).toHaveLength(6);

      // 6) Two background commands: first completes and wakes a self-turn → goes back to `background` for the second,
      //    then automatic WS reconnect mid-self-turn / after self-turn finish preserves exact single Stop
      await s.send('run two bg jobs', []);
      await check(() => expect(t.steps.length).toBeGreaterThanOrEqual(14));
      const base = t.steps.length;
      const jobA = { toolCall: { id: 'cmd_two_a', name: 'run_command', argumentsJson: '{"CommandLine":"node a.js"}' } };
      const jobB = { toolCall: { id: 'cmd_two_b', name: 'run_command', argumentsJson: '{"CommandLine":"node b.js"}' } };
      t.update(base, { metadata: jobA, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.update(base + 1, { metadata: jobB, status: 'CORTEX_STEP_STATUS_RUNNING' });
      t.running = false;
      t.update(base - 1, { plannerResponse: { response: 'Запустил две фоновые задачи.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(t.stopPayloads).toHaveLength(7));
      expect(t.info.state).toBe('background');

      // First job completes while second is still running → self-turn starts, stays running past settle, then returns to background
      t.running = true;
      t.update(base, { metadata: jobA, status: 'CORTEX_STEP_STATUS_DONE', runCommand: { output: 'done a', exitCode: 0 } });
      t.update(base + 2, { plannerResponse: { response: 'Первая задача завершилась, жду вторую.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(s.isWorking()).toBe(true));
      expect(t.info.state).toBe('running');
      await new Promise((r) => setTimeout(r, 150));
      expect(t.stopPayloads).toHaveLength(7);
      t.running = false;
      t.stream!.write(frame({ update: t.select() }));
      await check(() => expect(t.stopPayloads).toHaveLength(8));
      expect(t.info.state).toBe('background');
      expect((t.stopPayloads[7].background_tasks as Array<{ id: string }>).map((x) => x.id)).toEqual(['cmd_two_b']);

      // Second job completes → drop live WS to force AgySession.reconnect() while self-turn finishes during the disconnect
      t.running = true;
      t.update(base + 1, { metadata: jobB, status: 'CORTEX_STEP_STATUS_DONE', runCommand: { output: 'done b', exitCode: 0 } });
      t.update(base + 3, { plannerResponse: { response: 'Обе задачи готовы.' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(s.isWorking()).toBe(true));
      s.client!.close();
      t.running = false;
      t.stream!.write(frame({ update: t.select() }));
      await check(() => expect(t.stopPayloads).toHaveLength(9));
      expect(t.stopPayloads[8]).toMatchObject({ last_assistant_message: 'Обе задачи готовы.', stop_hook_active: true, background_tasks: [] });
      expect(t.info.state).toBe('waiting');
      expect(s.isWorking()).toBe(false);
    } finally {
      s.close();
      await t.close();
    }
  }, 30_000);

  it('T-363: refuses silent fallback when chosen model is missing or refresh fails, shares concurrent checks, and sends once on Neon after recovery without plan change', async () => {
    const mkConfigs = (ids: string[]) => ({
      clientModelConfigs: ids.map((modelId) => ({ modelId, modelOrAlias: { model: `M_${modelId}` } })),
      defaultOverrideModelConfig: { modelOrAlias: { model: `M_${ids[0]}` } },
    });
    const heliumOnly = ['gemini-4-helium-high', 'gemini-4-helium-low', 'gemini-4-hydrogen-low'];
    const withNeon = ['gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-helium-high', 'gemini-4-hydrogen-low'];
    let mode: 'helium' | 'fail503' | 'neon' | 'hold-neon' = 'helium';
    let releaseHold!: () => void;
    let holdReady!: () => void;
    let holdPromise = new Promise<void>((r) => { holdReady = r; });
    const sessionModelsSeen: string[][] = [];

    const t = await openHost(tmp(), {
      initialInfo: { agy_model: 'gemini-4-neon', agy_effort: 'xhigh' },
      agyModelName: (id) => (id === 'gemini-4-neon' ? 'Gemini 4 Neon' : id === 'gemini-4-helium' ? 'Gemini 4 Helium' : undefined),
      onAgySessionModels: (ids) => sessionModelsSeen.push([...ids]),
      getModelConfig: async () => {
        if (mode === 'fail503') return { status: 503, body: 'upstream unavailable' };
        if (mode === 'hold-neon') {
          holdReady();
          await new Promise<void>((r) => { releaseHold = r; });
          return { body: mkConfigs(withNeon) };
        }
        return { body: mkConfigs(mode === 'neon' ? withNeon : heliumOnly) };
      },
    });
    try {
      const modelRpcCount = () => t.rpc.filter((r) => r.method === 'GetCascadeModelConfigData').length;
      // initialize read models once; begin() did not trigger a redundant refresh
      expect(modelRpcCount()).toBe(1);
      expect(t.info.agy_model).toBe('gemini-4-neon');
      expect(t.info.agy_effort).toBe('xhigh');

      // 1) Neon still absent: send rechecks ONCE in this session, refuses with 409 agy-model-unavailable, sends NOTHING on Helium
      await expect(t.s.send('первая попытка', [])).rejects.toMatchObject({
        status: 409,
        code: 'agy-model-unavailable',
        message: expect.stringContaining('Gemini 4 Neon'),
      });
      expect(modelRpcCount()).toBe(2);
      expect(t.sends()).toHaveLength(0);
      expect(t.hooks.filter((h) => h === 'user-prompt-submit')).toHaveLength(0);
      expect(t.info.agy_model).toBe('gemini-4-neon');
      expect(t.info.agy_effort).toBe('xhigh');

      // 2) Network/503 error during session model refresh: refuses without substitution and keeps previous model catalog
      mode = 'fail503';
      await expect(t.s.send('вторая попытка', [])).rejects.toMatchObject({
        status: 409,
        code: 'agy-model-unavailable',
        message: expect.stringMatching(/не удалось проверить доступ.*Gemini 4 Neon.*503/),
      });
      expect(modelRpcCount()).toBe(3);
      expect(t.sends()).toHaveLength(0);
      expect(t.info.agy_model).toBe('gemini-4-neon');

      // 3) Parallel syncModel() calls share a single GetCascadeModelConfigData RPC (single-flight)
      mode = 'hold-neon';
      holdPromise = new Promise<void>((r) => { holdReady = r; });
      const p1 = t.s.syncModel({ strict: true });
      const p2 = t.s.syncModel({ strict: true });
      await holdPromise;
      releaseHold();
      await Promise.all([p1, p2]);
      expect(modelRpcCount()).toBe(4); // only +1 RPC for both concurrent calls
      expect(sessionModelsSeen.at(-1)).toEqual(withNeon);

      // 4) Now send delivers ONCE on Neon XHigh without an extra GetCascadeModelConfigData call
      mode = 'neon';
      await t.s.send('работаем на неоне', []);
      await check(() => expect(t.sends()).toHaveLength(1));
      expect(modelRpcCount()).toBe(4);
      expect(t.sends()[0].args).toMatchObject({
        items: [{ text: 'работаем на неоне' }],
        cascadeConfig: { plannerConfig: { planModel: 'M_gemini-4-neon-xhigh' } },
      });
      // Steering mid-turn does not re-check or alter the running turn's model
      await t.s.send('уточнение в ходе', []);
      await check(() => expect(t.sends()).toHaveLength(2));
      expect(modelRpcCount()).toBe(4);
      t.running = false;
      t.update(t.steps.length - 1, { plannerResponse: { response: 'готово на неоне' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(t.stops).toEqual(['готово на неоне']));

      // 5) Explicit fallback choice by the user: switch to Helium and send cleanly
      await t.s.changeSelection(t.info, { model: 'gemini-4-helium', effort: 'high' });
      await t.s.send('на гелии по выбору', []);
      await check(() => expect(t.sends()).toHaveLength(3));
      expect(t.sends()[2].args).toMatchObject({
        cascadeConfig: { plannerConfig: { planModel: 'M_gemini-4-helium-high' } },
      });
      t.running = false;
      t.update(t.steps.length - 1, { plannerResponse: { response: 'готово на гелии' }, status: 'CORTEX_STEP_STATUS_DONE' });
      await check(() => expect(t.stops).toHaveLength(2));

      // 6) Stale session where Neon appears only after /model neon: /model refreshes session models once and switches
      mode = 'helium';
      const t2 = await openHost(tmp(), {
        initialInfo: { agy_model: 'gemini-4-neon', agy_effort: 'high' },
        getModelConfig: () => ({ body: mkConfigs(mode === 'neon' ? withNeon : heliumOnly) }),
      });
      try {
        // Recover Neon without plan change and immediately send in the stale session
        mode = 'neon';
        await t2.s.send('восстановился неон', []);
        await check(() => expect(t2.sends()).toHaveLength(1));
        expect(t2.rpc.filter((r) => r.method === 'GetCascadeModelConfigData')).toHaveLength(2);
        expect(t2.sends()[0].args).toMatchObject({
          items: [{ text: 'восстановился неон' }],
          cascadeConfig: { plannerConfig: { planModel: 'M_gemini-4-neon-high' } },
        });
      } finally {
        await t2.close();
      }
    } finally {
      await t.close();
    }
  }, 30_000);

  it('T-363: startup prompt refuses silent fallback, keeps interactive session open with error note, while standard auto-selection still sends normally', async () => {
    const mkConfigs = (ids: string[]) => ({
      clientModelConfigs: ids.map((modelId) => ({ modelId, modelOrAlias: { model: `M_${modelId}` } })),
      defaultOverrideModelConfig: { modelOrAlias: { model: `M_${ids[0]}` } },
    });
    const heliumOnly = ['gemini-4-helium-high', 'gemini-4-hydrogen-low'];

    // 1) Interactive session with explicit Neon + startup prompt while Neon is missing: no send, stays open & idle with error note
    const t = await openHost(tmp(), {
      initialInfo: { agy_model: 'gemini-4-neon', agy_effort: 'high' },
      beginPrompt: '/qed-task T-363',
      agyModelName: (id) => (id === 'gemini-4-neon' ? 'Gemini 4 Neon' : undefined),
      getModelConfig: () => ({ body: mkConfigs(heliumOnly) }),
    });
    try {
      expect(t.sends()).toHaveLength(0);
      expect(t.info.agy_model).toBe('gemini-4-neon');
      expect(t.info.state).toBe('idle');
      await t.chat.readNow();
      expect(t.chat.items()).toContainEqual(
        expect.objectContaining({
          kind: 'note',
          note: 'error',
          text: expect.stringMatching(/Gemini 4 Neon.*\/qed-task T-363/),
        }),
      );
      // User can switch explicitly to standard auto-selection («Как решит Antigravity») and send normally
      await t.s.changeSelection(t.info, { model: null, effort: null });
      await t.s.send('автовыбор', []);
      await check(() => expect(t.sends()).toHaveLength(1));
      expect(t.sends()[0].args).toMatchObject({
        cascadeConfig: { plannerConfig: { planModel: 'M_gemini-4-helium-high' } },
      });
    } finally {
      await t.close();
    }
  }, 20_000);

  it('T-390: shared-server SendUserCascadeMessage confirms acceptance immediately mid-turn and refuses on 503', async () => {
    const t = await openHost(tmp());
    try {
      // 1) Mid-turn steer confirms acceptance as soon as SendUserCascadeMessage responds (without waiting for IDLE)
      let accepted = 0;
      await t.s.send('первый шаг', [], { onAccepted: () => accepted++ });
      expect(accepted).toBe(1);
      expect(t.s.isWorking()).toBe(true);

      await t.s.send('уточнение на лету', [], { onAccepted: () => accepted++, strictDelivery: true });
      expect(accepted).toBe(2);
      expect(t.s.isWorking()).toBe(true);
      expect(t.stops).toEqual([]);

      // 2) Failed SendUserCascadeMessage (503) never calls onAccepted and rejects under strictDelivery
      t.failedSteer = true;
      await expect(t.s.send('отказ сервера', [], { onAccepted: () => accepted++, strictDelivery: true })).rejects.toThrow();
      expect(accepted).toBe(2);
      await check(() => expect(t.stops.at(-1)).toBe('final before error'));
    } finally {
      await t.close();
    }
  }, 20_000);

  it('T-415: CascadeRoute routes remote Cloud Code through SOCKS5 with auth and keep-alive, enforces strict policy fail-closed, and respects timeouts and aborts', async () => {
    let targetHits = 0;
    const target = http.createServer((req, res) => {
      targetHits++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url, hits: targetHits }));
    });
    const targetPort = await listen(target);

    // Local SOCKS5 server with RFC 1929 auth that remaps `remote.cloud.invalid` -> local target
    const socksSockets = new Set<net.Socket>();
    const socksTunnels: string[] = [];
    const socks = net.createServer((client) => {
      socksSockets.add(client);
      client.on('close', () => socksSockets.delete(client));
      client.on('error', () => undefined);
      let buf = Buffer.alloc(0);
      let stage = 0;
      client.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (stage < 3) {
          if (stage === 0) {
            if (buf.length < 2) return;
            const n = buf[1];
            if (buf.length < 2 + n) return;
            const methods = [...buf.subarray(2, 2 + n)];
            buf = buf.subarray(2 + n);
            if (!methods.includes(0x02)) { client.end(Buffer.from([5, 0xff])); return; }
            client.write(Buffer.from([5, 0x02]));
            stage = 1;
          } else if (stage === 1) {
            if (buf.length < 2) return;
            const ulen = buf[1];
            if (buf.length < 2 + ulen + 1) return;
            const user = buf.subarray(2, 2 + ulen).toString();
            const plen = buf[2 + ulen];
            if (buf.length < 3 + ulen + plen) return;
            const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
            buf = buf.subarray(3 + ulen + plen);
            const ok = user === 'devuser' && pass === 'devpass';
            client.write(Buffer.from([1, ok ? 0 : 1]));
            if (!ok) { client.end(); return; }
            stage = 2;
          } else if (stage === 2) {
            if (buf.length < 5) return;
            const atyp = buf[3];
            let host = '';
            let off = 4;
            if (atyp === 3) {
              const len = buf[4];
              if (buf.length < 5 + len + 2) return;
              host = buf.subarray(5, 5 + len).toString();
              off = 5 + len;
            } else { client.destroy(); return; }
            const port = buf.readUInt16BE(off);
            const rest = buf.subarray(off + 2);
            stage = 3;
            client.removeAllListeners('data');
            const up = net.connect({ host: '127.0.0.1', port: targetPort }, () => {
              socksTunnels.push(`${host}:${port}`);
              client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, (port >> 8) & 0xff, port & 0xff]));
              if (rest.length) up.write(rest);
              client.pipe(up);
              up.pipe(client);
            });
            up.on('error', () => client.destroy());
            client.on('error', () => up.destroy());
          }
        }
      });
    });
    await new Promise<void>((r) => socks.listen(0, '127.0.0.1', r));
    const socksPort = (socks.address() as net.AddressInfo).port;

    // Stalled SOCKS5 server: accepts TCP, drains bytes and never replies (tests timeout budget & abort cancellation)
    const stalledSockets = new Set<net.Socket>();
    const stalled = net.createServer((s) => {
      stalledSockets.add(s);
      s.resume();
      s.on('close', () => stalledSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => stalled.listen(0, '127.0.0.1', r));
    const stalledPort = (stalled.address() as net.AddressInfo).port;

    const qedHomeDir = tmp();
    const settingsFile = path.join(qedHomeDir, 'settings.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        network: { mode: 'strict-proxy', proxy: sampleLoginUrl(`socks5://127.0.0.1:${socksPort}`, 'devuser', 'devpass') },
      }),
    );

    const route = new CascadeRoute(
      { QED_HOME: qedHomeDir, CLOUD_CODE_URL: `http://remote.cloud.invalid:${targetPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
    );
    const stalledRoute = new CascadeRoute(
      { CLOUD_CODE_URL: `http://remote.cloud.invalid:${targetPort}`, HTTP_PROXY: `socks5://127.0.0.1:${stalledPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { timeoutMs: 200, connectTimeoutMs: 200 },
    );
    const loopbackRoute = new CascadeRoute(
      { CLOUD_CODE_URL: `http://127.0.0.1:${targetPort}`, HTTP_PROXY: 'socks5://127.0.0.1:1' },
      'bridge-tok',
      async () => '',
      false,
      () => true,
    );
    try {
      // 1) Remote Cloud Code goes through SOCKS5 with auth and reuses the tunneled keep-alive socket
      const baseUrl = await route.listen();
      const r1 = await fetch(`${baseUrl}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ ok: true, path: '/v1internal:fetchAvailableModels' });
      const r2 = await fetch(`${baseUrl}/v1internal:listExperiments`, { method: 'POST', body: '{}' });
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ ok: true, path: '/v1internal:listExperiments' });
      expect(socksTunnels).toEqual([`remote.cloud.invalid:${targetPort}`]);

      // 2) Loopback Cloud Code always bypasses external SOCKS5 proxy
      const localUrl = await loopbackRoute.listen();
      const rLocal = await fetch(`${localUrl}/v1internal:loadCodeAssist`, { method: 'POST', body: '{}' });
      expect(rLocal.status).toBe(200);

      // 3) Stalled SOCKS5 hits timeout budget promptly (504) and destroys the stalled socket
      const stalledUrl = await stalledRoute.listen();
      const t0 = Date.now();
      const rTimeout = await fetch(`${stalledUrl}/v1internal:fetchUserInfo`, { method: 'POST', body: '{}' });
      expect(rTimeout.status).toBe(504);
      expect(Date.now() - t0).toBeLessThan(3_000);
      await check(() => expect(stalledSockets.size).toBe(0));

      // 4) Client abort cancels stalled streaming request promptly without hanging
      const ac = new AbortController();
      const tAbort = Date.now();
      setTimeout(() => ac.abort(), 60);
      await expect(
        fetch(`${stalledUrl}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST',
          body: JSON.stringify({ request: { labels: { cascade_id: 'c1' } }, model: 'm' }),
          signal: ac.signal,
        }),
      ).rejects.toThrow();
      expect(Date.now() - tAbort).toBeLessThan(2_000);
      await check(() => expect(stalledSockets.size).toBe(0));

      // 5) Strict policy with missing proxy or invalid proxy URL fails closed (never silently goes direct)
      fs.writeFileSync(settingsFile, JSON.stringify({ network: { mode: 'strict-proxy' } }));
      expect(() => resolveRouteProxy(new URL('https://cloudcode-pa.googleapis.com'), { QED_HOME: qedHomeDir })).toThrow(/прокси/);
      expect(() => resolveRouteProxy(new URL('https://cloudcode-pa.googleapis.com'), { HTTPS_PROXY: 'notaproto://bad' })).toThrow(/вид прокси/);
      expect(matchesNoProxy('localhost,.internal.example,10.0.0.1:8080', 'api.internal.example', 443)).toBe(true);
      expect(matchesNoProxy('10.0.0.1:8080', '10.0.0.1', 443)).toBe(false);
    } finally {
      route.close();
      stalledRoute.close();
      loopbackRoute.close();
      for (const s of socksSockets) s.destroy();
      for (const s of stalledSockets) s.destroy();
      socks.close();
      stalled.close();
      target.closeAllConnections();
      target.close();
    }
  }, 20_000);

  it('T-415: AgySession distinguishes waitReady failure causes, unifies probe+connect into one WS, and retries pre-RPC ECONNRESET on attach', async () => {
    const token = 'b'.repeat(64);
    const makeApp = (liveRef: { live: boolean }): AgyApp => ({
      log: vi.fn(),
      version: 'test',
      info: () => ({ session_id: 's-t415', cwd: '.', state: 'starting' } as SessionInfo),
      changed: vi.fn(),
      live: () => liveRef.live,
      markIdle: vi.fn(),
      port: () => 0,
      sleepHold: () => null,
      limitHit: async () => undefined,
      hookEnv: () => ({}),
      sessionParams: () => ({ cwd: '.' }),
      runHook: async () => ({ context: '', block: null }),
    });

    // 1) Auth failure in statusFile stops waitReady immediately with kind === 'auth'
    const authStatus: AgyHostStartStatus = {
      state: 'failed',
      code: 'auth',
      message: 'Antigravity требует вход в аккаунт',
      retryable: false,
      tokenHash: hostTokenHash(token),
      updatedAt: Date.now(),
    };
    const sAuth = new AgySession(makeApp({ live: true }), 's-t415', 0, { token, readStatus: () => authStatus });
    expect(await sAuth.waitReady(5_000)).toBe(false);
    expect(sAuth.startFailure).toBeInstanceOf(AgyStartError);
    expect(sAuth.startFailure?.kind).toBe('auth');
    expect(sAuth.startFailure?.message).toContain('вход');
    sAuth.close();

    // 2) Early exit without statusFile gives kind === 'early-exit'
    const sEarly = new AgySession(makeApp({ live: false }), 's-t415', 0, { token, readStatus: () => null });
    expect(await sEarly.waitReady(5_000)).toBe(false);
    expect(sEarly.startFailure?.kind).toBe('early-exit');
    sEarly.close();

    // 3) Cancelled gives kind === 'cancelled'
    const sCancel = new AgySession(makeApp({ live: true }), 's-t415', 0, { token });
    sCancel.close();
    expect(await sCancel.waitReady(5_000)).toBe(false);
    expect(sCancel.startFailure?.kind).toBe('cancelled');

    // 4) Timeout gives kind === 'timeout'
    const sTimeout = new AgySession(makeApp({ live: true }), 's-t415', 0, { token });
    expect(await sTimeout.waitReady(120)).toBe(false);
    expect(sTimeout.startFailure?.kind).toBe('timeout');
    sTimeout.close();

    // 5) Unified waitReady + connect opens ONLY ONE WebSocket; attach() retries transient ECONNRESET before attached
    let connections = 0;
    let dropFirstN = 0;
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const wsPort = (wss.address() as net.AddressInfo).port;
    wss.on('connection', (ws) => {
      connections++;
      const n = connections;
      if (n <= dropFirstN) {
        ws.terminate();
        return;
      }
      ws.on('message', (raw) => {
        const m = JSON.parse(String(raw)) as { qed?: string };
        if (m.qed === 'attach') {
          ws.send(JSON.stringify({ qed: 'attached', seq: 0, tui: false, reloading: false, busy: false, session: 'conv-1', pid: 123 }));
        }
      });
    });
    try {
      const sSingle = new AgySession(makeApp({ live: true }), 's-t415', wsPort, { token });
      expect(await sSingle.waitReady(3_000)).toBe(true);
      await sSingle.connect();
      expect(connections).toBe(1);
      expect(sSingle.sessionId).toBe('conv-1');
      sSingle.close();

      connections = 0;
      dropFirstN = 2;
      const sAdopt = new AgySession(makeApp({ live: true }), 's-t415', wsPort, { token });
      await sAdopt.attach(5_000);
      expect(connections).toBe(3);
      expect(sAdopt.sessionId).toBe('conv-1');
      sAdopt.close();
    } finally {
      wss.close();
    }
  }, 15_000);

  it('T-431: isLongGenerationRoute classifies generation, streaming, image/predict and token-count endpoints while keeping metadata routes bounded', () => {
    const longRoutes = [
      '/v1internal:streamGenerateContent?alt=sse',
      '/v1internal:streamGenerateContent',
      '/v1internal:generateContent',
      '/v1internal:generateContent/',
      '/v1beta:streamGenerateContent?alt=sse',
      '/v1beta:generateContent',
      '/v1beta/models/gemini-2.5-flash-image:generateContent',
      '/v1internal:generateImage',
      '/v1internal:generateImages',
      '/v1internal:generateChat',
      '/v1internal:streamGenerateChat',
      '/v1internal:bidiGenerateContent',
      '/v1internal:noStreamGenerateContent',
      '/v1internal:batchGenerateContent',
      '/v1beta/models/gemini-2.5-pro:batchGenerateContent',
      '/v1beta/models/imagen-3.0:predict',
      '/v1internal:predictLongRunning',
      '/v1internal:streamRawPredict',
      '/v1internal:internalPredict',
      '/v1internal:completeCode',
      '/v1internal:countTokens',
      '/v1internal:COUNTtokens/',
      '/v1internal:computeTokens',
      '/v1internal:embedContent',
      '/v1internal/images/generations',
      '/v1internal:customAction?foo=1&alt=sse',
    ];
    for (const r of longRoutes) {
      expect(isLongGenerationRoute(r), r).toBe(true);
    }

    const shortRoutes = [
      '/v1internal:loadCodeAssist',
      '/v1internal:fetchAvailableModels',
      '/v1internal:fetchUserInfo',
      '/v1internal:listExperiments',
      '/v1internal:retrieveUserQuotaSummary',
      '/v1internal:retrieveUserQuota',
      '/v1internal:fetchAdminControls',
      '/v1internal:recordTelemetry',
      '/v1internal:onboardUser',
      '/v1internal:getOperation',
      '/',
    ];
    for (const r of shortRoutes) {
      expect(isLongGenerationRoute(r), r).toBe(false);
    }
  });

  it.each(['http', 'https'] as const)(
    'T-431: direct %s CascadeRoute allows generation header/TTFB delays past connectTimeoutMs on fresh and keep-alive sockets',
    async (proto) => {
      const tlsCreds = proto === 'https' ? testTlsCert(['localhost']) : null;
      let connCount = 0;
      let holdClosed = false;
      let holdStarted!: () => void;
      const holdReady = new Promise<void>((r) => {
        holdStarted = r;
      });
      const timers: NodeJS.Timeout[] = [];
      const handler: http.RequestListener = (req, res) => {
        const url = req.url ?? '';
        req.resume();
        req.on('end', () => {
          if (url.includes(':fetchAvailableModels')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ models: ['m1'] }));
            return;
          }
          if (url.includes(':fetchUserInfo')) {
            // Delayed metadata response should still be cut by timeoutMs -> 504
            const t = setTimeout(() => {
              if (!res.writableEnded && !res.destroyed) res.writeHead(200).end('{"late":true}');
            }, 600);
            timers.push(t);
            return;
          }
          if (url.includes('hold=1')) {
            res.on('close', () => {
              if (!res.writableFinished) holdClosed = true;
            });
            holdStarted();
            const t = setTimeout(() => {
              if (!res.writableEnded && !res.destroyed) res.writeHead(200).end('late');
            }, 10_000);
            timers.push(t);
            return;
          }
          if (url.includes(':streamGenerateContent')) {
            // Delay headers/first byte well beyond connectTimeoutMs (120ms), then pause again mid-stream
            const t1 = setTimeout(() => {
              if (res.destroyed) return;
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              res.write('data: {"chunk":1}\n\n');
              const t2 = setTimeout(() => {
                if (res.destroyed) return;
                res.end('data: {"chunk":2}\n\n');
              }, 220);
              timers.push(t2);
            }, 280);
            timers.push(t1);
            return;
          }
          // Non-streaming long routes (generateContent, generateImage, predict, countTokens, custom alt=sse)
          const t = setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, url }));
          }, 260);
          timers.push(t);
        });
      };

      const upstream = proto === 'https'
        ? https.createServer({ cert: tlsCreds!.cert, key: tlsCreds!.key }, handler)
        : http.createServer(handler);
      upstream.on(proto === 'https' ? 'secureConnection' : 'connection', () => {
        connCount++;
      });
      const upstreamPort = await listen(upstream);
      const upstreamHost = proto === 'https' ? 'localhost' : '127.0.0.1';
      const makeRoute = () =>
        new CascadeRoute(
          { CLOUD_CODE_URL: `${proto}://${upstreamHost}:${upstreamPort}` },
          'bridge-tok',
          async () => '',
          false,
          () => true,
          {
            connectTimeoutMs: 120,
            timeoutMs: 120,
            ...(tlsCreds
              ? {
                  tlsOptions: { ca: tlsCreds.cert },
                  // Dial 127.0.0.1 directly to avoid IPv6 ::1 Happy Eyeballs delay (250ms > 120ms),
                  // while keeping `localhost` in CLOUD_CODE_URL for SNI and certificate verification.
                  dial: (opts) => net.connect({ ...opts, host: '127.0.0.1' }),
                }
              : {}),
          },
        );
      const route = makeRoute();
      const route2 = makeRoute();
      const genBody = JSON.stringify({ request: { labels: { cascade_id: 'c-t431' }, contents: [] }, model: 'm' });
      try {
        const base = await route.listen();

        // 1) Fresh socket -> streamGenerateContent survives header delay (280ms) + mid-stream pause (220ms) > connectTimeoutMs (120ms)
        const rStreamFresh = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST',
          body: genBody,
        });
        expect(rStreamFresh.status).toBe(200);
        expect(await rStreamFresh.text()).toBe('data: {"chunk":1}\n\ndata: {"chunk":2}\n\n');
        expect(connCount).toBe(1);

        // 2) Keep-alive reused socket -> streamGenerateContent again on the same socket
        const rStreamReuse = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST',
          body: genBody,
        });
        expect(rStreamReuse.status).toBe(200);
        expect(await rStreamReuse.text()).toBe('data: {"chunk":1}\n\ndata: {"chunk":2}\n\n');
        expect(connCount).toBe(1);

        // 3) Keep-alive reused socket -> generateContent on the same socket
        const rGenReuse = await fetch(`${base}/v1internal:generateContent`, {
          method: 'POST',
          body: genBody,
        });
        expect(rGenReuse.status).toBe(200);
        expect(await rGenReuse.json()).toEqual({ ok: true, url: '/v1internal:generateContent' });
        expect(connCount).toBe(1);

        // 4) Second fresh pool: generateContent on fresh socket -> generateContent on keep-alive -> streamGenerateContent on keep-alive
        const base2 = await route2.listen();
        const rGenFresh = await fetch(`${base2}/v1internal:generateContent`, {
          method: 'POST',
          body: genBody,
        });
        expect(rGenFresh.status).toBe(200);
        expect(await rGenFresh.json()).toEqual({ ok: true, url: '/v1internal:generateContent' });
        expect(connCount).toBe(2);

        const rGenReuse2 = await fetch(`${base2}/v1internal:generateContent`, {
          method: 'POST',
          body: genBody,
        });
        expect(rGenReuse2.status).toBe(200);
        expect(connCount).toBe(2);

        const rStreamReuse2 = await fetch(`${base2}/v1internal:streamGenerateContent?alt=sse`, {
          method: 'POST',
          body: genBody,
        });
        expect(rStreamReuse2.status).toBe(200);
        expect(await rStreamReuse2.text()).toBe('data: {"chunk":1}\n\ndata: {"chunk":2}\n\n');
        expect(connCount).toBe(2);

        // 5) Other long generation/image/predict/token-count/SSE routes bypass the 15s metadata timeout too
        for (const extraPath of [
          '/v1internal:generateImage',
          '/v1beta/models/imagen-3:predict',
          '/v1internal:countTokens',
          '/v1internal:customFeed?alt=sse',
        ]) {
          const rExtra = await fetch(`${base}${extraPath}`, { method: 'POST', body: '{}' });
          expect(rExtra.status, extraPath).toBe(200);
          expect(await rExtra.json()).toEqual({ ok: true, url: extraPath });
        }
        expect(connCount).toBe(2);

        // 6) Short metadata request (timeoutMs=120ms) finishes fast; reusing its keep-alive socket for a slow generation
        //    must NOT be torn down when the earlier request's timeout window would have elapsed
        const rMeta = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
        expect(rMeta.status).toBe(200);
        const rGenAfterMeta = await fetch(`${base}/v1internal:generateContent`, { method: 'POST', body: genBody });
        expect(rGenAfterMeta.status).toBe(200);
        expect(connCount).toBe(2);

        // 7) Short metadata route that stalls past timeoutMs still fails with 504
        const rMetaTimeout = await fetch(`${base}/v1internal:fetchUserInfo`, { method: 'POST', body: '{}' });
        expect(rMetaTimeout.status).toBe(504);

        // 8) Client abort during long generation header wait cancels the upstream request deterministically
        const ac = new AbortController();
        const holdPromise = fetch(`${base}/v1internal:streamGenerateContent?alt=sse&hold=1`, {
          method: 'POST',
          body: genBody,
          signal: ac.signal,
        });
        await holdReady;
        ac.abort();
        await expect(holdPromise).rejects.toThrow();
        await check(() => expect(holdClosed).toBe(true));
      } finally {
        for (const t of timers) clearTimeout(t);
        route.close();
        route2.close();
        upstream.closeAllConnections();
        upstream.close();
      }
    },
    20_000,
  );

  it('T-431: direct HTTPS CascadeRoute by IP accepts matching IP SAN and rejects localhost-only certificate', async () => {
    const ipCert = testTlsCert(['127.0.0.1']);
    const localhostCert = testTlsCert(['localhost']);
    const ipServer = https.createServer({ cert: ipCert.cert, key: ipCert.key }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
    const hostServer = https.createServer({ cert: localhostCert.cert, key: localhostCert.key }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
    const ipPort = await listen(ipServer);
    const hostPort = await listen(hostServer);
    const goodRoute = new CascadeRoute(
      { CLOUD_CODE_URL: `https://127.0.0.1:${ipPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { tlsOptions: { ca: ipCert.cert } },
    );
    const badRoute = new CascadeRoute(
      { CLOUD_CODE_URL: `https://127.0.0.1:${hostPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { tlsOptions: { ca: localhostCert.cert } },
    );
    try {
      const goodBase = await goodRoute.listen();
      const rGood = await fetch(`${goodBase}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
      expect(rGood.status).toBe(200);

      const badBase = await badRoute.listen();
      const rBad = await fetch(`${badBase}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
      expect(rBad.status).toBe(502);
    } finally {
      goodRoute.close();
      badRoute.close();
      ipServer.closeAllConnections();
      ipServer.close();
      hostServer.closeAllConnections();
      hostServer.close();
    }
  });

  it('T-431: early upstream response (HTTP 413) destroys unfinished outgoing request in handle and forwardTerminal without leaking sockets', async () => {
    const earlyUpstreamSockets = new Set<net.Socket>();
    const upstream = http.createServer((req, res) => {
      if (req.url?.includes('early413')) {
        earlyUpstreamSockets.add(req.socket);
        req.socket.once('close', () => earlyUpstreamSockets.delete(req.socket));
        // Reply immediately with 413 keep-alive while the client upload is still open
        req.once('data', () => {
          res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
          res.end('too large');
        });
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      });
    });
    const earlyDaemonSockets = new Set<net.Socket>();
    const daemon = http.createServer((req, res) => {
      if (req.url === `/${SERVICE}/EarlyUpload`) {
        earlyDaemonSockets.add(req.socket);
        req.socket.once('close', () => earlyDaemonSockets.delete(req.socket));
        req.once('data', () => {
          res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'keep-alive' });
          res.end('daemon 413');
        });
        return;
      }
      req.resume();
      req.on('end', () => res.writeHead(200).end('daemon ok'));
    });

    const upstreamPort = await listen(upstream);
    const daemonPort = await listen(daemon);
    const route = new CascadeRoute(
      { CLOUD_CODE_URL: `http://127.0.0.1:${upstreamPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
    );
    const pendingClientReqs: http.ClientRequest[] = [];
    const sendUnfinished = (port: number, reqPath: string, headers: http.OutgoingHttpHeaders = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: reqPath, method: 'POST', headers: { 'transfer-encoding': 'chunked', ...headers } },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (body += c));
            res.on('end', () => {
              // Keep the client upload intentionally unfinished (no req.end()/req.destroy() yet)
              // so the assertion proves CascadeRoute itself destroys the unfinished outgoing request.
              resolve({ status: res.statusCode ?? 0, body });
            });
          },
        );
        pendingClientReqs.push(req);
        req.on('error', () => undefined);
        req.write('first-chunk-without-end');
      });

    try {
      const base = await route.listen();
      const routeUrl = new URL(base);
      const routePort = Number(routeUrl.port);
      route.terminal(daemonPort, 'term-tok', async () => {});

      // 1) handle() path: early 413 closes the unfinished upstream socket even while client request stays open
      const r1 = await sendUnfinished(routePort, `${routeUrl.pathname}/v1internal:uploadEarly413?early413=1`);
      expect(r1).toEqual({ status: 413, body: 'too large' });
      await check(() => expect(earlyUpstreamSockets.size).toBe(0));
      const rFollow = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: 'POST', body: '{}' });
      expect(rFollow.status).toBe(200);
      expect(await rFollow.json()).toEqual({ ok: true });

      // 2) forwardTerminal() path: early 413 closes the unfinished daemon socket and subsequent terminal RPCs succeed
      const r2 = await sendUnfinished(routePort, `/${SERVICE}/EarlyUpload`, {
        'x-codeium-csrf-token': 'term-tok',
        'content-type': 'application/proto',
      });
      expect(r2).toEqual({ status: 413, body: 'daemon 413' });
      await check(() => expect(earlyDaemonSockets.size).toBe(0));
      const rTermFollow = await fetch(`http://127.0.0.1:${routePort}/${SERVICE}/Heartbeat`, {
        method: 'POST',
        headers: { 'x-codeium-csrf-token': 'term-tok', 'content-type': 'application/proto' },
        body: 'ping',
      });
      expect(rTermFollow.status).toBe(200);
      expect(await rTermFollow.text()).toBe('daemon ok');

      // 3) Large 1 MiB body on a keep-alive client socket: after early 413, draining the paused incoming
      //    request body lets a second request succeed promptly on the exact same client keep-alive socket.
      const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const postOnAgent = (reqPath: string, payload: Buffer, headers: http.OutgoingHttpHeaders = {}) =>
        new Promise<{ status: number; body: string; socket: net.Socket | null }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: routePort,
              path: reqPath,
              method: 'POST',
              agent: keepAliveAgent,
              headers: { 'content-length': String(payload.length), ...headers },
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (c) => (body += c));
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body, socket: req.socket }));
            },
          );
          req.on('error', reject);
          req.end(payload);
        });
      const bigBody = Buffer.alloc(1024 * 1024, 0x61);
      try {
        const ka1 = await postOnAgent(`${routeUrl.pathname}/v1internal:uploadEarly413?early413=1`, bigBody);
        expect(ka1.status).toBe(413);
        expect(ka1.body).toBe('too large');
        await check(() => expect(earlyUpstreamSockets.size).toBe(0));
        const ka2 = await postOnAgent(`${routeUrl.pathname}/v1internal:fetchAvailableModels`, Buffer.from('{}'));
        expect(ka2.status).toBe(200);
        expect(JSON.parse(ka2.body)).toEqual({ ok: true });
        expect(ka2.socket).toBe(ka1.socket);

        const termKa1 = await postOnAgent(`/${SERVICE}/EarlyUpload`, bigBody, {
          'x-codeium-csrf-token': 'term-tok',
          'content-type': 'application/proto',
        });
        expect(termKa1.status).toBe(413);
        await check(() => expect(earlyDaemonSockets.size).toBe(0));
        const termKa2 = await postOnAgent(`/${SERVICE}/Heartbeat`, Buffer.from('ping'), {
          'x-codeium-csrf-token': 'term-tok',
          'content-type': 'application/proto',
        });
        expect(termKa2.status).toBe(200);
        expect(termKa2.body).toBe('daemon ok');
        expect(termKa2.socket).toBe(termKa1.socket);
      } finally {
        keepAliveAgent.destroy();
      }
    } finally {
      for (const req of pendingClientReqs) req.destroy();
      route.close();
      upstream.closeAllConnections();
      upstream.close();
      daemon.closeAllConnections();
      daemon.close();
    }
  });

  it('T-431: client disconnect mid-gzip in forwardTerminal aborts readBody and cleans up closing listeners', async () => {
    const received: Buffer[] = [];
    const daemon = http.createServer(async (req, res) => {
      received.push(await read(req));
      res.writeHead(200).end('ok');
    });
    const daemonPort = await listen(daemon);
    const route = new CascadeRoute(
      { CLOUD_CODE_URL: 'http://127.0.0.1:9999', USERPROFILE: 'real-home' },
      'bridge-tok',
      async () => '',
      false,
      () => true,
    );
    let beforeSendCalled!: () => void;
    const beforeSendHit = new Promise<void>((r) => {
      beforeSendCalled = r;
    });
    try {
      const base = await route.listen();
      const routePort = Number(new URL(base).port);
      route.terminal(daemonPort, 'gzip-tok', async () => {
        beforeSendCalled();
      });

      const fullGzip = gzipSync(Buffer.from('native-proto-message-body-for-gzip-abort-test'));
      const truncated = fullGzip.subarray(0, 10);
      const rawSock = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port: routePort }, () => resolve(s));
        s.once('error', reject);
      });
      rawSock.on('error', () => undefined);
      rawSock.write(
        `POST /${SERVICE}/SendUserCascadeMessage HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${routePort}\r\n` +
          `x-codeium-csrf-token: gzip-tok\r\n` +
          `content-type: application/proto\r\n` +
          `content-encoding: gzip\r\n` +
          `transfer-encoding: chunked\r\n\r\n` +
          `${truncated.length.toString(16)}\r\n`,
      );
      rawSock.write(truncated);
      rawSock.write('\r\n');
      await beforeSendHit;
      // Abruptly disconnect mid-gzip without finishing the stream
      rawSock.destroy();

      const closingSignal = (route as unknown as { closing: AbortController }).closing.signal;
      await check(() => expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0));
      expect(received).toHaveLength(0);

      // Subsequent valid gzip SendUserCascadeMessage still works cleanly
      const rOk = await fetch(`http://127.0.0.1:${routePort}/${SERVICE}/SendUserCascadeMessage`, {
        method: 'POST',
        headers: {
          'x-codeium-csrf-token': 'gzip-tok',
          'content-type': 'application/proto',
          'content-encoding': 'gzip',
        },
        body: fullGzip,
      });
      expect(rOk.status).toBe(200);
      expect(received).toHaveLength(1);
      expect(received[0].toString()).toContain('native-proto-message-body-for-gzip-abort-test');
      expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0);
    } finally {
      route.close();
      daemon.closeAllConnections();
      daemon.close();
    }
  });

  it('T-431: resolveRouteProxy bypasses proxy for IPv4-mapped loopback URLs and keeps proxy for external IPv4-mapped URLs, and invalid timeouts fall back to default', () => {
    const env = { HTTP_PROXY: 'socks5://127.0.0.1:1080', HTTPS_PROXY: 'socks5://127.0.0.1:1080' };
    // Node.js URL normalizes `http://[::ffff:127.0.0.1]:9999` hostname to `[::ffff:7f00:1]`
    expect(resolveRouteProxy(new URL('http://[::ffff:127.0.0.1]:9999'), env)).toBeNull();
    expect(resolveRouteProxy(new URL('https://[::ffff:127.0.0.2]:443'), env)).toBeNull();
    expect(resolveRouteProxy(new URL('https://[::ffff:192.0.2.1]:443'), env)).toMatchObject({
      kind: 'socks5',
      host: '127.0.0.1',
      port: 1080,
    });

    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      const route = new CascadeRoute(
        { CLOUD_CODE_URL: 'http://127.0.0.1:9999' },
        'bridge-tok',
        async () => '',
        false,
        () => true,
        { connectTimeoutMs: bad, timeoutMs: bad },
      );
      try {
        const internal = route as unknown as { connectTimeoutMs: number; timeoutMs: number };
        expect(internal.connectTimeoutMs).toBeGreaterThan(0);
        expect(internal.connectTimeoutMs).toBeLessThanOrEqual(2_147_483_647);
        expect(internal.timeoutMs).toBeGreaterThan(0);
        expect(internal.timeoutMs).toBeLessThanOrEqual(2_147_483_647);
      } finally {
        route.close();
      }
    }
    const maxRoute = new CascadeRoute(
      { CLOUD_CODE_URL: 'http://127.0.0.1:9999' },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 2_147_483_647, timeoutMs: 2_147_483_647 },
    );
    try {
      const internal = maxRoute as unknown as { connectTimeoutMs: number; timeoutMs: number };
      expect(internal.connectTimeoutMs).toBe(2_147_483_647);
      expect(internal.timeoutMs).toBe(2_147_483_647);
    } finally {
      maxRoute.close();
    }
  });

  it('T-431: immediate socket destroy/ECONNRESET right after connect fails cleanly without hang or uncaughtException, and OS ETIMEDOUT returns 504', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);

    const makeConnectThenDestroyRoute = (proto: 'http' | 'https', destroyErr?: Error) =>
      new CascadeRoute(
        { CLOUD_CODE_URL: `${proto}://127.0.0.1:9999` },
        'bridge-tok',
        async () => '',
        false,
        () => true,
        {
          connectTimeoutMs: 5_000,
          timeoutMs: 5_000,
          dial: () => {
            const s = new net.Socket();
            queueMicrotask(() => {
              s.emit('connect');
              if (destroyErr) s.destroy(destroyErr);
              else s.destroy();
            });
            return s;
          },
        },
      );

    const etimedoutRoute = new CascadeRoute(
      { CLOUD_CODE_URL: 'http://127.0.0.1:9999' },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      {
        connectTimeoutMs: 5_000,
        timeoutMs: 5_000,
        dial: () => {
          const s = new net.Socket();
          queueMicrotask(() => {
            s.destroy(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }));
          });
          return s;
        },
      },
    );

    const routes = [
      makeConnectThenDestroyRoute('http'),
      makeConnectThenDestroyRoute('http', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })),
      makeConnectThenDestroyRoute('https'),
      makeConnectThenDestroyRoute('https', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })),
      etimedoutRoute,
    ];
    try {
      for (const route of routes.slice(0, 4)) {
        const base = await route.listen();
        const t0 = Date.now();
        const r = await fetch(`${base}/v1internal:generateContent`, {
          method: 'POST',
          body: JSON.stringify({ request: { labels: { cascade_id: 'c-race' }, contents: [] }, model: 'm' }),
        });
        expect(r.status).toBe(502);
        expect(Date.now() - t0).toBeLessThan(2_000);
      }

      const timeoutBase = await etimedoutRoute.listen();
      const t0 = Date.now();
      const rTimeout = await fetch(`${timeoutBase}/v1internal:generateContent`, {
        method: 'POST',
        body: JSON.stringify({ request: { labels: { cascade_id: 'c-etimedout' }, contents: [] }, model: 'm' }),
      });
      expect(rTimeout.status).toBe(504);
      expect(Date.now() - t0).toBeLessThan(2_000);

      await new Promise((r) => setTimeout(r, 40));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const route of routes) route.close();
    }
  });

  it('T-431: immediate ECONNRESET right after TLS secureConnect in CascadeRoute fails with 502 without hang or uncaughtException', async () => {
    const ipCert = testTlsCert(['127.0.0.1']);
    const upstream = https.createServer({ cert: ipCert.cert, key: ipCert.key }, (_req, res) => {
      res.writeHead(200).end('ok');
    });
    const upstreamPort = await listen(upstream);
    const route = new CascadeRoute(
      { CLOUD_CODE_URL: `https://127.0.0.1:${upstreamPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 5_000, timeoutMs: 5_000, tlsOptions: { ca: ipCert.cert } },
    );

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    const origEmit = tls.TLSSocket.prototype.emit;
    let armed = true;
    tls.TLSSocket.prototype.emit = function (this: tls.TLSSocket, event: string | symbol, ...args: unknown[]) {
      const res = origEmit.call(this, event, ...args);
      if (armed && event === 'secureConnect') {
        this.destroy(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));
      }
      return res;
    };

    try {
      const base = await route.listen();
      const t0 = Date.now();
      const r = await fetch(`${base}/v1internal:generateContent`, {
        method: 'POST',
        body: JSON.stringify({ request: { labels: { cascade_id: 'c-tls-race' }, contents: [] }, model: 'm' }),
      });
      expect(r.status).toBe(502);
      expect(Date.now() - t0).toBeLessThan(2_000);
      await new Promise((r) => setTimeout(r, 40));
      expect(uncaught).toEqual([]);
    } finally {
      armed = false;
      tls.TLSSocket.prototype.emit = origEmit;
      process.off('uncaughtException', onUncaught);
      route.close();
      upstream.closeAllConnections();
      upstream.close();
    }
  });

  it('T-431: HTTP CONNECT proxy status 504 returns 504 while CONNECT 502 returns 502', async () => {
    const startConnectResponder = async (statusLine: string) => {
      const s = net.createServer((sock) => {
        sock.once('data', () => {
          sock.end(`HTTP/1.1 ${statusLine}\r\nContent-Length: 0\r\n\r\n`);
        });
        sock.on('error', () => undefined);
      });
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      return { server: s, port: (s.address() as net.AddressInfo).port };
    };
    const p504 = await startConnectResponder('504 Gateway Timeout');
    const p502 = await startConnectResponder('502 Bad Gateway');
    const r504 = new CascadeRoute(
      { CLOUD_CODE_URL: 'https://remote.cloud.invalid:443', HTTPS_PROXY: `http://127.0.0.1:${p504.port}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 5_000, timeoutMs: 5_000 },
    );
    const r502 = new CascadeRoute(
      { CLOUD_CODE_URL: 'https://remote.cloud.invalid:443', HTTPS_PROXY: `http://127.0.0.1:${p502.port}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 5_000, timeoutMs: 5_000 },
    );
    try {
      const b504 = await r504.listen();
      const res504 = await fetch(`${b504}/v1internal:generateContent`, {
        method: 'POST',
        body: JSON.stringify({ request: { labels: { cascade_id: 'c-504' }, contents: [] }, model: 'm' }),
      });
      expect(res504.status).toBe(504);

      const b502 = await r502.listen();
      const res502 = await fetch(`${b502}/v1internal:generateContent`, {
        method: 'POST',
        body: JSON.stringify({ request: { labels: { cascade_id: 'c-502' }, contents: [] }, model: 'm' }),
      });
      expect(res502.status).toBe(502);
    } finally {
      r504.close();
      r502.close();
      p504.server.close();
      p502.server.close();
    }
  });

  it('T-431: client disconnect during pending context() or beforeSend() cleans up immediately without breaking shared startup waits', async () => {
    const upstreamBodies: string[] = [];
    const upstream = http.createServer(async (req, res) => {
      upstreamBodies.push((await read(req)).toString());
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    });
    const daemonBodies: string[] = [];
    const daemon = http.createServer(async (req, res) => {
      daemonBodies.push((await read(req)).toString());
      res.writeHead(200).end('term-ok');
    });
    const upstreamPort = await listen(upstream);
    const daemonPort = await listen(daemon);

    let resolveCtx!: (v: string) => void;
    let onCtxEnter!: () => void;
    const ctxEntered = new Promise<void>((r) => {
      onCtxEnter = r;
    });
    const sharedContext = new Promise<string>((r) => {
      resolveCtx = r;
    });

    let resolveBefore!: () => void;
    let onBeforeEnter!: () => void;
    const beforeEntered = new Promise<void>((r) => {
      onBeforeEnter = r;
    });
    const sharedBeforeSend = new Promise<void>((r) => {
      resolveBefore = r;
    });

    const route = new CascadeRoute(
      { CLOUD_CODE_URL: `http://127.0.0.1:${upstreamPort}`, USERPROFILE: 'real-home' },
      'bridge-tok',
      async () => {
        onCtxEnter();
        return sharedContext;
      },
      false,
      () => true,
    );
    const closingSignal = (route as unknown as { closing: AbortController }).closing.signal;
    const genBody = JSON.stringify({
      request: { labels: { cascade_id: 'c-abort', last_step_index: 0 }, contents: [] },
      model: 'm',
      requestType: 'agent',
    });

    try {
      const base = await route.listen();
      const routePort = Number(new URL(base).port);
      route.terminal(daemonPort, 'tok-wait', async () => {
        onBeforeEnter();
        return sharedBeforeSend;
      });

      // 1) Client aborts while context() is still pending -> handler exits & removes closing listener immediately
      const ac1 = new AbortController();
      const p1 = fetch(`${base}/v1internal:generateContent`, { method: 'POST', body: genBody, signal: ac1.signal });
      const p1Check = expect(p1).rejects.toThrow();
      await ctxEntered;
      ac1.abort();
      await p1Check;
      await check(() => expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0));

      // Resolving the shared context promise later delivers cleanly for a second request
      const p2 = fetch(`${base}/v1internal:generateContent`, { method: 'POST', body: genBody });
      resolveCtx('shared-extra-rules');
      const r2 = await p2;
      expect(r2.status).toBe(200);
      expect(upstreamBodies).toHaveLength(1);
      expect(upstreamBodies[0]).toContain('shared-extra-rules');
      expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0);

      // 2) Client aborts while beforeSend() is still pending -> forwardTerminal exits & removes closing listener immediately
      const ac3 = new AbortController();
      const p3 = fetch(`http://127.0.0.1:${routePort}/${SERVICE}/SendUserCascadeMessage`, {
        method: 'POST',
        headers: { 'x-codeium-csrf-token': 'tok-wait', 'content-type': 'application/proto' },
        body: 'first-aborted',
        signal: ac3.signal,
      });
      const p3Check = expect(p3).rejects.toThrow();
      await beforeEntered;
      ac3.abort();
      await p3Check;
      await check(() => expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0));

      // Resolving the shared beforeSend promise later lets a subsequent terminal send succeed
      const p4 = fetch(`http://127.0.0.1:${routePort}/${SERVICE}/SendUserCascadeMessage`, {
        method: 'POST',
        headers: { 'x-codeium-csrf-token': 'tok-wait', 'content-type': 'application/proto' },
        body: 'second-live',
      });
      resolveBefore();
      const r4 = await p4;
      expect(r4.status).toBe(200);
      expect(daemonBodies).toHaveLength(1);
      expect(daemonBodies[0]).toContain('second-live');
      expect(getEventListeners(closingSignal, 'abort')).toHaveLength(0);
    } finally {
      resolveCtx('');
      resolveBefore();
      route.close();
      upstream.closeAllConnections();
      upstream.close();
      daemon.closeAllConnections();
      daemon.close();
    }
  });

  it('T-431: AgyClient.connect timeout during stalled WebSocket handshake never triggers uncaughtException', async () => {
    const serverSockets = new Set<net.Socket>();
    const blackhole = net.createServer((s) => {
      serverSockets.add(s);
      s.resume();
      s.on('close', () => serverSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => blackhole.listen(0, '127.0.0.1', r));
    const port = (blackhole.address() as net.AddressInfo).port;
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      for (let i = 0; i < 3; i++) {
        await expect(AgyClient.connect(`ws://127.0.0.1:${port}`, 'tok', 60)).rejects.toThrow(/держатель Antigravity/);
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(uncaught).toEqual([]);
      await check(() => expect(serverSockets.size).toBe(0));
    } finally {
      process.off('uncaughtException', onUncaught);
      for (const s of serverSockets) s.destroy();
      blackhole.close();
    }
  });

  it('T-431: stalled direct TCP connect, stalled direct TLS handshake and stalled SOCKS5 still fail with 504 on connectTimeoutMs', async () => {
    const genBody = JSON.stringify({ request: { labels: { cascade_id: 'c-stall' }, contents: [] }, model: 'm' });

    // 1) Stalled direct TCP connect (socket never emits `connect`) -> 504 on connectTimeoutMs + socket destroyed
    const dialedSockets: net.Socket[] = [];
    const stalledTcpRoute = new CascadeRoute(
      { CLOUD_CODE_URL: 'http://127.0.0.1:9999' },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      {
        connectTimeoutMs: 150,
        timeoutMs: 5_000,
        dial: () => {
          const s = new net.Socket();
          dialedSockets.push(s);
          return s;
        },
      },
    );

    // 2) Stalled direct TLS handshake (server accepts TCP but never answers TLS ClientHello) -> 504 on connectTimeoutMs
    const tlsStallSockets = new Set<net.Socket>();
    const tlsStallServer = net.createServer((s) => {
      tlsStallSockets.add(s);
      s.resume();
      s.on('close', () => tlsStallSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => tlsStallServer.listen(0, '127.0.0.1', r));
    const tlsStallPort = (tlsStallServer.address() as net.AddressInfo).port;
    const stalledTlsRoute = new CascadeRoute(
      { CLOUD_CODE_URL: `https://127.0.0.1:${tlsStallPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 150, timeoutMs: 5_000 },
    );

    // 3) Stalled SOCKS5 proxy on streamGenerateContent -> 504 on connectTimeoutMs
    const socksStallSockets = new Set<net.Socket>();
    const socksStallServer = net.createServer((s) => {
      socksStallSockets.add(s);
      s.resume();
      s.on('close', () => socksStallSockets.delete(s));
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => socksStallServer.listen(0, '127.0.0.1', r));
    const socksStallPort = (socksStallServer.address() as net.AddressInfo).port;
    const stalledSocksRoute = new CascadeRoute(
      { CLOUD_CODE_URL: 'https://remote.cloud.invalid:443', HTTPS_PROXY: `socks5://127.0.0.1:${socksStallPort}` },
      'bridge-tok',
      async () => '',
      false,
      () => true,
      { connectTimeoutMs: 150, timeoutMs: 5_000 },
    );

    try {
      const tcpBase = await stalledTcpRoute.listen();
      const tTcp = Date.now();
      const rTcpStream = await fetch(`${tcpBase}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', body: genBody });
      expect(rTcpStream.status).toBe(504);
      expect(Date.now() - tTcp).toBeLessThan(3_000);
      const rTcpGen = await fetch(`${tcpBase}/v1internal:generateContent`, { method: 'POST', body: genBody });
      expect(rTcpGen.status).toBe(504);
      expect(dialedSockets.length).toBeGreaterThanOrEqual(2);
      expect(dialedSockets.every((s) => s.destroyed)).toBe(true);

      const tlsBase = await stalledTlsRoute.listen();
      const tTls = Date.now();
      const rTls = await fetch(`${tlsBase}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', body: genBody });
      expect(rTls.status).toBe(504);
      expect(Date.now() - tTls).toBeLessThan(3_000);
      await check(() => expect(tlsStallSockets.size).toBe(0));

      const socksBase = await stalledSocksRoute.listen();
      const tSocks = Date.now();
      const rSocks = await fetch(`${socksBase}/v1internal:streamGenerateContent?alt=sse`, { method: 'POST', body: genBody });
      expect(rSocks.status).toBe(504);
      expect(Date.now() - tSocks).toBeLessThan(3_000);
      await check(() => expect(socksStallSockets.size).toBe(0));
    } finally {
      stalledTcpRoute.close();
      stalledTlsRoute.close();
      stalledSocksRoute.close();
      for (const s of dialedSockets) s.destroy();
      for (const s of tlsStallSockets) s.destroy();
      for (const s of socksStallSockets) s.destroy();
      tlsStallServer.close();
      socksStallServer.close();
    }
  }, 20_000);
});
