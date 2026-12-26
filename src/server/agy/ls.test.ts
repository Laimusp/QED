import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeLs } from './fakels-testkit.js';
import { AGY_LS_TOKEN_ENV, AgyLs, agyLs, agyLsToken, cascadeBusy, isTrajectoryBusy, parsePorts } from './ls.js';

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyls-'));
  env = { ...process.env, QED_HOME: home };
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("agy's language server (T-254)", () => {
  it('the token: the same for a session every time (a restarted server tells it again), another for another session', () => {
    expect(AGY_LS_TOKEN_ENV).toBe('ANTIGRAVITY_SERVER_CSRF_TOKEN');
    const a = agyLsToken('s1', env);
    expect(a).toMatch(/^[0-9a-f]{48}$/);
    expect(agyLsToken('s1', env)).toBe(a);
    expect(agyLsToken('s2', env)).not.toBe(a);
    // its secret is QED's own, kept in the folder of agy's main profile
    expect(fs.existsSync(path.join(home, 'agy-main', 'ls-secret'))).toBe(true);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-agyls2-'));
    try {
      expect(agyLsToken('s1', { ...process.env, QED_HOME: other })).not.toBe(a);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("the ports of agy's pid: netstat lines on Windows, lsof lines elsewhere", () => {
    const netstat = [
      'Active Connections',
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:1149         0.0.0.0:0              LISTENING       42768',
      '  TCP    127.0.0.1:1150         0.0.0.0:0              LISTENING       42768',
      '  TCP    127.0.0.1:1150         127.0.0.1:25800        ESTABLISHED     42768',
      '  TCP    0.0.0.0:4242           0.0.0.0:0              LISTENING       100',
      '  TCP    [::1]:5000             [::]:0                 LISTENING       42768',
    ].join('\r\n');
    expect(parsePorts(netstat, 42768, 'win32')).toEqual([1149, 1150, 5000]);
    expect(parsePorts(netstat, 100, 'win32')).toEqual([4242]);
    expect(parsePorts('p42768\nf12\nn127.0.0.1:1149\nf13\nn127.0.0.1:1150\n', 42768, 'linux')).toEqual([1149, 1150]);
  });

  it('the steps of a conversation and its cut; a wrong token — said in plain words', async () => {
    const token = agyLsToken('s1', env);
    const ls = await fakeLs(token);
    try {
      ls.steps.set('c1', [{ type: 'CORTEX_STEP_TYPE_USER_INPUT' }, { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' }]);
      const client = new AgyLs(ls.port, token);
      expect((await client.steps('c1')).length).toBe(2);
      await client.revert('c1', -1);
      expect(ls.calls.at(-1)).toEqual({ method: 'RevertToCascadeStep', body: { cascadeId: 'c1', stepIndex: -1, conversationOnly: true } });
      expect(await client.steps('c1')).toEqual([]);
      await expect(new AgyLs(ls.port, 'nope').steps('c1')).rejects.toThrow('сервер Antigravity не принял ключ доступа');
      await expect(client.steps('none')).rejects.toThrow('сервер Antigravity ответил 404: cascade not found');
    } finally {
      await ls.close();
    }
  });

  it('T-290: an empty trajectory where protobuf omits `steps` returns [] instead of throwing', async () => {
    const token = agyLsToken('s1', env);
    const srv = http.createServer((_q, r) => {
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end(JSON.stringify({ trajectory: { cascadeId: 'empty' } }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    try {
      expect(await new AgyLs(port, token).steps('empty')).toEqual([]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('found among the ports of the pid: the HTTPS one skipped, the one that takes the token kept for the next time', async () => {
    const token = agyLsToken('s1', env);
    const ls = await fakeLs(token);
    // agy's other port: gRPC over TLS — a plain request gets a plain 400
    const tls = http.createServer((_q, r) => {
      r.writeHead(400, { 'Content-Type': 'text/plain' });
      r.end('Client sent an HTTP request to an HTTPS server.\n');
    });
    await new Promise<void>((r) => tls.listen(0, '127.0.0.1', r));
    const tlsPort = (tls.address() as AddressInfo).port;
    try {
      ls.steps.set('c1', []);
      let asked = 0;
      const ports = async () => {
        asked++;
        return [tlsPort, ls.port];
      };
      const found = await agyLs(7001, 's1', 'c1', env, ports);
      expect(found.port).toBe(ls.port);
      expect((await agyLs(7001, 's1', 'c1', env, ports)).port).toBe(ls.port);
      expect(asked).toBe(1);
      // a session agy was started for without QED's token (an older server): it says so
      await expect(agyLs(7002, 's-other', 'c1', env, ports)).rejects.toThrow('сессия начата до этой версии QED');
      await expect(agyLs(7003, 's1', 'c1', env, async () => [tlsPort])).rejects.toThrow('сервер Antigravity не отвечает');
      await expect(agyLs(7004, 's1', 'c1', env, async () => [])).rejects.toThrow('сервер Antigravity не найден');
    } finally {
      await ls.close();
      await new Promise<void>((r) => tls.close(() => r()));
    }
  });

  it('T-259: cascadeBusy detects an active turn in TUI via GetCascadeTrajectory', async () => {
    expect(isTrajectoryBusy({ status: 'CASCADE_RUN_STATUS_RUNNING', trajectory: { steps: [] } })).toBe(true);
    expect(isTrajectoryBusy({ status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [{ status: 'CORTEX_STEP_STATUS_RUNNING' }] } })).toBe(true);
    expect(isTrajectoryBusy({ status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [{ status: 'CORTEX_STEP_STATUS_DONE' }] } })).toBe(false);
    expect(isTrajectoryBusy(null)).toBeNull();
    const token = agyLsToken('s1', env);
    const ls = await fakeLs(token);
    try {
      ls.steps.set('c1', [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' }]);
      ls.status.set('c1', 'CASCADE_RUN_STATUS_RUNNING');
      expect(await cascadeBusy(7010, token, 'c1', async () => [ls.port])).toBe(true);
      ls.status.set('c1', 'CASCADE_RUN_STATUS_IDLE');
      expect(await cascadeBusy(7010, token, 'c1', async () => [ls.port])).toBe(false);
      expect(await cascadeBusy(7011, token, 'c1', async () => [])).toBeNull();
      expect(await cascadeBusy(7011, '', 'c1', async () => [ls.port])).toBeNull();
    } finally {
      await ls.close();
    }
  });

  it('T-326: steps() preserves plannerResponse, checkpoint, askQuestion, and toolCall metadata fields', async () => {
    const token = agyLsToken('s1', env);
    const ls = await fakeLs(token);
    try {
      ls.steps.set('c2', [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: 'hi' }] } },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          plannerResponse: { thinking: 'thought', response: 'hi', modifiedResponse: 'hi!', toolCalls: [{ id: 'tc1', name: 'ask_question' }] },
        },
        {
          type: 'CORTEX_STEP_TYPE_ASK_QUESTION',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { toolCall: { id: 'tc1', name: 'ask_question' } },
          askQuestion: { questions: [{ question: 'Pick?', writeInResponse: 'A' }] },
        },
        {
          type: 'CORTEX_STEP_TYPE_CHECKPOINT',
          status: 'CORTEX_STEP_STATUS_DONE',
          checkpoint: { includedStepIndexEnd: 3, sessionSummary: '<summary>ok</summary>', renderLatestCheckpoint: true },
        },
      ]);
      const client = new AgyLs(ls.port, token);
      const got = await client.steps('c2');
      expect(got[1].plannerResponse).toEqual({ thinking: 'thought', response: 'hi', modifiedResponse: 'hi!', toolCalls: [{ id: 'tc1', name: 'ask_question' }] });
      expect(got[2].askQuestion?.questions?.[0]?.writeInResponse).toBe('A');
      expect(got[3].checkpoint?.sessionSummary).toBe('<summary>ok</summary>');
    } finally {
      await ls.close();
    }
  });
});
