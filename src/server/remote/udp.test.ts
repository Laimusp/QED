/**
 * T-236: the client of the channel over UDP. A fake client (node, the test's own script) holds the forward's port the way
 * hysteria.exe would; QED_HOME is a temp folder, ports are free ones — nothing touches the owner's ~/.qed or the VPS.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { killChild, killProcesses, type ProcessMark } from '../proc.js';
import { UdpChannel, udpForwards } from './udp.js';

const FAKE = `
const fs = require('node:fs');
const net = require('node:net');
const port = Number(process.argv[2]);
const stopFile = process.argv[3];
if (process.argv[4] === 'fail') { console.log('FATAL failed to initialize client {"error":"bad", "auth":"s3cret"}'); process.exit(1); }
const srv = net.createServer((c) => c.end()).listen(port, '127.0.0.1', () => console.log('fake client on ' + port));
setInterval(() => {
  if (stopFile && fs.existsSync(stopFile)) { srv.close(); process.exit(0); }
}, 25);
`;

const homes: string[] = [];
const stopFiles: string[] = [];
const marks: ProcessMark[] = [];
const kids: ChildProcess[] = [];

afterEach(async () => {
  for (const child of kids.splice(0)) killChild(child);
  for (const file of stopFiles.splice(0)) {
    try {
      fs.writeFileSync(file, '1', 'utf8');
    } catch {
      /* dir already gone */
    }
  }
  const left = marks.splice(0);
  if (left.length) await killProcesses(left, { tree: false });
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function until(what: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > end) throw new Error('не дождались');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Connect to the fake client: trying to bind its port races with the client's own listen(). */
async function clientListening(port: number, dir: string): Promise<void> {
  try {
    await until(() => new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
      socket.setTimeout(250, () => { socket.destroy(); resolve(false); });
    }));
  } catch {
    const file = path.join(dir, 'udp.log');
    const output = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : 'журнала нет';
    throw new Error(`клиент не ответил на порту ${port}: ${output}`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function yaml(sshPort: number, httpsPort: number | null): string {
  return [
    'server: 203.0.113.9:8445',
    'auth: secret',
    'tcpForwarding:',
    `  - listen: 127.0.0.1:${sshPort}`,
    '    remote: 127.0.0.1:22',
    ...(httpsPort ? [`  - listen: 127.0.0.1:${httpsPort}`, '    remote: 127.0.0.1:443'] : []),
    '',
  ].join('\n');
}

function setup(o: { mode?: 'fail'; disabled?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-udp-'));
  homes.push(home);
  const stopFile = path.join(home, 'stop-client');
  stopFiles.push(stopFile);
  const dir = path.join(home, 'remote');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(home, 'fake-client.cjs');
  fs.writeFileSync(script, FAKE, 'utf8');
  const logs: string[] = [];
  const launches: string[][] = [];
  const ours = new Set<number>();
  const ch = new UdpChannel({
    enabled: o.disabled ? undefined : true,
    env: { QED_HOME: home },
    log: (l) => void logs.push(l),
    everyMs: 60_000,
    command: (s) => {
      const port = udpForwards(fs.readFileSync(s.config, 'utf8'))[0]!.listen;
      const args = [script, String(port), stopFile, ...(o.mode ? [o.mode] : [])];
      launches.push(args);
      return { cmd: process.execPath, args };
    },
    isClient: (pid) => ours.has(pid),
  });
  const pidOf = (): number | null => {
    try {
      const pid = (JSON.parse(fs.readFileSync(path.join(dir, 'udp.pid'), 'utf8')) as { pid: number }).pid;
      ours.add(pid);
      marks.push({ pid, at: Date.now() });
      return pid;
    } catch {
      return null;
    }
  };
  return { home, dir, ch, logs, launches, pidOf, ours };
}

describe('T-236: the forwards of udp.yaml', () => {
  it('pairs of listen/remote on 127.0.0.1, CRLF and quotes too; anything else is not a forward', () => {
    expect(udpForwards(yaml(42122, 42144))).toEqual([
      { listen: 42122, remote: 22 },
      { listen: 42144, remote: 443 },
    ]);
    expect(udpForwards('tcpForwarding:\r\n  - listen: "127.0.0.1:1000"\r\n    remote: \'127.0.0.1:2222\'\r\n')).toEqual([{ listen: 1000, remote: 2222 }]);
    expect(udpForwards('tcpForwarding:\n  - listen: 0.0.0.0:1000\n    remote: 127.0.0.1:22\n  - listen: 127.0.0.1:99999\n    remote: 127.0.0.1:22\n')).toEqual([]);
    expect(udpForwards('')).toEqual([]);
  });
});

describe('T-236: the client of the channel over UDP', () => {
  it('ignores a complete client setup unless explicitly enabled', async () => {
    const t = setup({ disabled: true });
    fs.writeFileSync(path.join(t.dir, 'hysteria.exe'), '', 'utf8');
    fs.writeFileSync(path.join(t.dir, 'udp.yaml'), yaml(await freePort(), 42144), 'utf8');
    t.ch.start();
    await t.ch.tick();
    expect(t.launches).toEqual([]);
    expect(t.ch.selfCheckPort()).toBeNull();
    t.ch.stop();
  });

  it('off without udp.yaml or hysteria.exe: nothing starts, no self-check port', async () => {
    const t = setup();
    await t.ch.tick();
    fs.writeFileSync(path.join(t.dir, 'udp.yaml'), yaml(await freePort(), 443), 'utf8');
    await t.ch.tick(); // no hysteria.exe yet
    expect(t.launches).toEqual([]);
    expect(t.ch.selfCheckPort()).toBeNull();
    expect(fs.existsSync(path.join(t.dir, 'udp.pid'))).toBe(false);
  });

  it('starts the client once, leaves a running one alone, restarts it for a new udp.yaml, stops it when the file goes', async () => {
    const t = setup();
    const ssh = await freePort();
    const https = await freePort();
    fs.writeFileSync(path.join(t.dir, 'hysteria.exe'), '', 'utf8');
    fs.writeFileSync(path.join(t.dir, 'udp.yaml'), yaml(ssh, https), 'utf8');
    await t.ch.tick();
    expect(t.launches).toHaveLength(1);
    expect(t.ch.selfCheckPort()).toBe(https);
    await clientListening(ssh, t.dir);
    const first = t.pidOf()!;
    expect(first).toBeGreaterThan(0);
    expect(t.logs).toContain(`канал по UDP: запущен клиент Hysteria2 (127.0.0.1:${ssh} → SSH VPS)`);
    // held → nothing new
    await t.ch.tick();
    expect(t.launches).toHaveLength(1);
    // a new config → the old client goes, a new one comes
    fs.appendFileSync(path.join(t.dir, 'udp.yaml'), '# другой\n', 'utf8');
    await t.ch.tick();
    await until(() => !alive(first));
    t.ours.delete(first);
    expect(t.launches).toHaveLength(2);
    await clientListening(ssh, t.dir);
    const second = t.pidOf()!;
    expect(second).not.toBe(first);
    // the file goes → the client goes, udp.pid with it
    fs.rmSync(path.join(t.dir, 'udp.yaml'));
    await t.ch.tick();
    await until(() => !alive(second));
    t.ours.delete(second);
    expect(fs.existsSync(path.join(t.dir, 'udp.pid'))).toBe(false);
    expect(t.ch.selfCheckPort()).toBeNull();
    expect(t.logs).toContain('канал по UDP выключен: нет udp.yaml или hysteria.exe в ~/.qed/remote');
  });

  it('the server stops → its client goes with it; a client left by a dead server is taken over, not doubled', async () => {
    const t = setup();
    const ssh = await freePort();
    fs.writeFileSync(path.join(t.dir, 'hysteria.exe'), '', 'utf8');
    fs.writeFileSync(path.join(t.dir, 'udp.yaml'), yaml(ssh, null), 'utf8');
    await t.ch.tick();
    await clientListening(ssh, t.dir);
    const pid = t.pidOf()!;
    // the next server (a new channel object) finds it running with the same config: nothing new starts
    const next = new UdpChannel({ enabled: true, env: { QED_HOME: t.home }, log: () => undefined, everyMs: 60_000, command: () => ({ cmd: process.execPath, args: ['-e', 'process.exit(3)'] }), isClient: (x) => t.ours.has(x) });
    await next.tick();
    expect(alive(pid)).toBe(true);
    t.ch.stop();
    // `t.ch` stopping takes the client down even though `next` took it over: one udp.pid, one client
    await until(() => !alive(pid));
    t.ours.delete(pid);
    expect(fs.existsSync(path.join(t.dir, 'udp.pid'))).toBe(false);
    expect(t.logs).toContain('канал по UDP: клиент остановлен — сервер QED остановлен');
    next.stop();
  });

  it('a pid of udp.pid that is not the client any more is never stopped', async () => {
    const t = setup();
    // The saved pid now belongs to an unrelated process. No client or forward needs to start for this case.
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
    kids.push(other);
    const pid = other.pid!;
    expect(pid).toBeGreaterThan(0);
    fs.writeFileSync(path.join(t.dir, 'udp.pid'), JSON.stringify({ pid, size: 1, mtimeMs: 1 }), 'utf8');
    await t.ch.tick();
    expect(alive(pid)).toBe(true);
    expect(fs.existsSync(path.join(t.dir, 'udp.pid'))).toBe(false);
  });

  it('a client that exits at once: its last line in the journal without the password, no SSH forward → said once', async () => {
    const t = setup({ mode: 'fail' });
    fs.writeFileSync(path.join(t.dir, 'hysteria.exe'), '', 'utf8');
    fs.writeFileSync(path.join(t.dir, 'udp.yaml'), yaml(await freePort(), null), 'utf8');
    await t.ch.tick();
    await until(() => t.logs.some((l) => l.startsWith('канал по UDP: клиент вышел сразу')));
    const line = t.logs.find((l) => l.startsWith('канал по UDP: клиент вышел сразу'))!;
    expect(line).toContain('FATAL failed to initialize client');
    expect(line).not.toContain('s3cret');
    // no forward to the VPS's SSH: one line, no start
    const u = setup();
    fs.writeFileSync(path.join(u.dir, 'hysteria.exe'), '', 'utf8');
    fs.writeFileSync(path.join(u.dir, 'udp.yaml'), 'tcpForwarding:\n  - listen: 127.0.0.1:1\n    remote: 127.0.0.1:443\n', 'utf8');
    await u.ch.tick();
    await u.ch.tick();
    expect(u.launches).toEqual([]);
    expect(u.logs.filter((l) => l.includes('нет пересылки на SSH VPS'))).toHaveLength(1);
  });
});
