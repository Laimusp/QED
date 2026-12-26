import { describe, expect, it } from 'vitest';
import { fakeLs } from './fakels-testkit.js';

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
