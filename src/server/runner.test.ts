import { describe, expect, it } from 'vitest';
import { KeyedOrder, cliEnv } from './runner.js';

describe('cliEnv', () => {
  it('drops the Claude Code session id the server inherited: `qed start` from the board must not attach a foreign session', () => {
    const env = cliEnv({ CLAUDE_CODE_SESSION_ID: 'parent-session', PATH: 'p', QED_PORT: '4242' }, { QED_X: '1' });
    expect(env).toEqual({ PATH: 'p', QED_PORT: '4242', QED_X: '1' });
  });

  it('keeps everything else and never changes the env it got', () => {
    const src = { CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_EFFORT_LEVEL: 'high' };
    expect(cliEnv(src)).toEqual({ CLAUDE_CODE_EFFORT_LEVEL: 'high' });
    expect(src.CLAUDE_CODE_SESSION_ID).toBe('s');
  });
});

describe('KeyedOrder (T-170)', () => {
  const gate = () => {
    let open!: () => void;
    const p = new Promise<void>((r) => (open = r));
    return { p, open };
  };
  const tick = () => new Promise((r) => setImmediate(r));

  it('an action waits for the earlier ones of its keys, however they ended, and not for other keys', async () => {
    const order = new KeyedOrder();
    const log: string[] = [];
    const a = gate();
    const merge = order.run(['A', 'B'], async () => {
      log.push('слияние A+B');
      await a.p;
      throw new Error('проверка не прошла');
    });
    const sameCard = order.run(['B'], async () => void log.push('B'));
    const other = order.run(['C'], async () => void log.push('C'));
    await other;
    await tick();
    expect(log).toEqual(['слияние A+B', 'C']);
    expect(order.busy().sort()).toEqual(['A', 'B']);
    a.open();
    await expect(merge).rejects.toThrow('проверка не прошла');
    await sameCard;
    expect(log).toEqual(['слияние A+B', 'C', 'B']);
    await tick();
    expect(order.busy()).toEqual([]);
  });
});
