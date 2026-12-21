/**
 * A language server of agy for tests (T-254, ls.ts): the two calls the rewind makes, its CSRF token checked as agy's is
 * (another one — 401 «invalid CSRF token», live 22.11). Named *.test.ts so tsc keeps it out of dist; a smoke test inside.
 */
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { AgyStep } from './ls.js';

export interface FakeLs {
  port: number;
  /** the conversations' steps, by id */
  steps: Map<string, AgyStep[]>;
  /** optional cascade status by id (e.g. CASCADE_RUN_STATUS_RUNNING) */
  status: Map<string, string>;
  /** the calls in order: method and body */
  calls: Array<{ method: string; body: Record<string, unknown> }>;
  /** the next revert fails with this status (once) */
  failRevert: number | null;
  /** the revert says yes and cuts nothing (once) */
  ignoreRevert: boolean;
  close(): Promise<void>;
}

export async function fakeLs(token: string): Promise<FakeLs> {
  const state: Omit<FakeLs, 'port' | 'close'> = { steps: new Map(), status: new Map(), calls: [], failRevert: null, ignoreRevert: false };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.headers['x-codeium-csrf-token'] !== token) return send(401, { code: 'unauthenticated', message: 'unauthenticated: invalid CSRF token' });
      const method = (req.url ?? '').split('/').pop() ?? '';
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      } catch {
        return send(400, { code: 'invalid_argument', message: 'bad json' });
      }
      state.calls.push({ method, body });
      const id = String(body.cascadeId ?? '');
      const steps = state.steps.get(id);
      if (method === 'GetCascadeTrajectory') {
        if (!steps) return send(404, { code: 'not_found', message: 'cascade not found' });
        const st = state.status.get(id);
        return send(200, { ...(st ? { status: st } : {}), trajectory: { cascadeId: id, steps } });
      }
      if (method === 'RevertToCascadeStep') {
        if (!steps) return send(404, { code: 'not_found', message: 'cascade not found' });
        if (state.failRevert !== null) {
          const status = state.failRevert;
          state.failRevert = null;
          return send(status, { code: 'internal', message: 'revert failed' });
        }
        if (state.ignoreRevert) state.ignoreRevert = false;
        else state.steps.set(id, steps.slice(0, Number(body.stepIndex) + 1));
        return send(200, { metadata: {} });
      }
      return send(404, { code: 'unimplemented', message: 'no such method' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return Object.assign(state, {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  });
}

describe('the fake language server of agy', () => {
  it('cuts a conversation after the step asked and wants the token', async () => {
    const ls = await fakeLs('t');
    ls.steps.set('c', [{ type: 'A' }, { type: 'B' }, { type: 'C' }]);
    const call = (method: string, body: unknown, token = 't') =>
      fetch(`http://127.0.0.1:${ls.port}/exa.language_server_pb.LanguageServerService/${method}`, { method: 'POST', headers: { 'x-codeium-csrf-token': token }, body: JSON.stringify(body) });
    expect((await call('GetCascadeTrajectory', { cascadeId: 'c' }, 'other')).status).toBe(401);
    expect((await call('RevertToCascadeStep', { cascadeId: 'c', stepIndex: 0 })).status).toBe(200);
    expect(ls.steps.get('c')).toEqual([{ type: 'A' }]);
    await ls.close();
  });
});
