/**
 * Where the person's message came from (T-314): the line `qed hook user-prompt-submit` adds for the session — a device
 * («сюда» is it, `qed device … --to here`), this PC again after a device — from the board's answer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DONE_MARKER_RE } from '../shared/schema.js';
import { originLine, originNote } from './hook.js';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

describe('the origin of a message', () => {
  it('a device with its agent, without one, this PC again; nothing to tell — no line', () => {
    const mac = originLine({ device: { id: 'd1', name: 'MacBook', os: 'macos', agent: 'online' }, tell: true });
    expect(mac).toMatch(/^QED: это сообщение пришло с устройства «MacBook» \(macOS, мини-агент на связи\): «сюда», «тут», «здесь», «на рабочий стол» — это устройство, не ПК\./);
    expect(mac).toContain('qed device put <файлы> --to here');
    const none = originLine({ device: { id: 'd2', name: 'Телефон', os: '', agent: 'none' }, tell: true });
    expect(none).toMatch(/\(мини-агента нет\)/);
    expect(none).toMatch(/«Настроить агента»/);
    expect(originLine({ device: null, tell: true })).toMatch(/^QED: это сообщение пришло с этого ПК/);
    expect(originLine({ device: null, tell: false })).toBe('');
    expect(originLine(null)).toBe('');
    for (const l of [mac, none]) expect(l).not.toMatch(DONE_MARKER_RE);
  });

  it('the board asked by the session of the terminal (QED_SESSION); no board or no answer — no line, no wait', async () => {
    const asked: string[] = [];
    const srv = http.createServer((req, res) => {
      asked.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ device: { id: 'd1', name: 'MacBook', os: 'macos', agent: 'offline' }, tell: true }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    expect(await originNote({ QED_PORT: String(port), QED_SESSION: 'sess-1' })).toMatch(/«MacBook» \(macOS, мини-агент не в сети\)/);
    expect(asked).toEqual(['/api/sessions/sess-1/origin']);
    expect(await originNote({ QED_PORT: String(port) })).toBe('');
    expect(await originNote({ QED_SESSION: 'sess-1' })).toBe('');
    expect(await originNote({ QED_PORT: String(port), QED_SESSION: 'a/../b' })).toBe('');
  });
});
