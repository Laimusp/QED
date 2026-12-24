import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { CONHOST_CLOSE_DELAY_MS, closeConptyHost, extendConptyConnectionTimeout, PtyManager, PtySpawnError, ScrollbackRing } from './pty.js';

const WIN = process.platform === 'win32';
const ECHO = WIN ? { file: 'cmd.exe', args: ['/c', 'echo HELLO'] } : { file: 'sh', args: ['-c', 'echo HELLO'] };
const SLEEP = { file: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] };
const base = { cwd: process.cwd(), env: process.env, cols: 80, rows: 24 };

const strip = (b: Buffer) => b.toString('utf8').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

function onExit(m: PtyManager, id: string): Promise<number> {
  return new Promise((r) => m.on('exit', (sid, code) => sid === id && r(code)));
}

describe('ScrollbackRing', () => {
  it('drops oldest chunks whole once over the limit', () => {
    const ring = new ScrollbackRing(10);
    ring.push(Buffer.from('aaaa'));
    ring.push(Buffer.from('bbbb'));
    ring.push(Buffer.from('cc'));
    expect(ring.read().toString()).toBe('aaaabbbbcc');
    ring.push(Buffer.from('d'));
    expect(ring.read().toString()).toBe('bbbbccd');
    expect(ring.bytes()).toBe(7);
  });

  it('keeps the tail of a single oversized chunk', () => {
    const ring = new ScrollbackRing(4);
    ring.push(Buffer.from('0123456789'));
    expect(ring.read().toString()).toBe('6789');
    ring.push(Buffer.from('x'));
    expect(ring.read().toString()).toBe('x');
  });
});

describe('PtyManager', () => {
  it('spawns echo, streams HELLO, exits 0, keeps scrollback, reports pid', async () => {
    const m = new PtyManager();
    const chunks: Buffer[] = [];
    m.on('data', (_id, c) => chunks.push(c));
    const pidEvent = new Promise<number>((r) => m.on('pid', (_id, pid) => r(pid)));
    const exit = onExit(m, 's1');
    const { pid } = m.spawn({ id: 's1', ...ECHO, ...base });
    expect(pid).toBeGreaterThanOrEqual(0);
    expect(m.isLive('s1')).toBe(true);
    expect(m.liveIds()).toEqual(['s1']);
    if (!(pid > 0)) expect(await pidEvent).toBeGreaterThan(0);
    expect(m.pid('s1')).toBeGreaterThan(0);
    expect(await exit).toBe(0);
    expect(m.isLive('s1')).toBe(false);
    expect(strip(Buffer.concat(chunks))).toContain('HELLO');
    expect(strip(m.scrollback('s1'))).toContain('HELLO');
    expect(m.write('s1', 'x')).toBe(false);
    m.release('s1');
    expect(m.has('s1')).toBe(false);
  });

  it('bounds scrollback by the configured limit', async () => {
    const m = new PtyManager({ scrollbackBytes: 64 });
    const exit = onExit(m, 'big');
    m.spawn({ id: 'big', file: process.execPath, args: ['-e', "process.stdout.write('A'.repeat(5000))"], ...base, cols: 200 });
    await exit;
    expect(m.scrollback('big').length).toBeLessThanOrEqual(64);
    expect(m.scrollback('big').length).toBeGreaterThan(0);
  });

  it('throws PtySpawnError for a missing executable', () => {
    const m = new PtyManager();
    const file = WIN ? 'C:\\nonexistent\\claude.exe' : '/nonexistent/claude';
    expect(() => m.spawn({ id: 'nope', file, args: ['--version'], ...base })).toThrow(PtySpawnError);
    expect(m.has('nope')).toBe(false);
  });

  it('kill ends a long-running process and marks it killed', async () => {
    const m = new PtyManager({ killGraceMs: 300 });
    const exit = onExit(m, 'long');
    m.spawn({ id: 'long', ...SLEEP, ...base });
    expect(m.resize('long', 100, 40)).toBe(true);
    expect(m.kill('long')).toBe(true);
    await exit;
    expect(m.wasKilled('long')).toBe(true);
    expect(m.isLive('long')).toBe(false);
    expect(m.kill('long')).toBe(false);
  });

  it('numbers the chunks and keeps a snapshot of the screen after the exit, until release', async () => {
    const m = new PtyManager();
    const seqs: number[] = [];
    m.on('data', (_id, _c, seq) => seqs.push(seq));
    const exit = onExit(m, 'snap');
    m.spawn({ id: 'snap', file: process.execPath, args: ['-e', "process.stdout.write('\\x1b[?1049h\\x1b[?2004hSNAPSHOT_OK\\r\\n')"], ...base });
    await exit;
    expect(seqs.length).toBeGreaterThan(0);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    const snap = await m.snapshot('snap');
    expect(snap?.seq).toBe(seqs.length);
    expect([snap?.cols, snap?.rows]).toEqual([80, 24]);
    const text = snap!.data.toString('utf8');
    expect(text).toContain('SNAPSHOT_OK');
    expect(text).toContain('\x1b[?2004h');
    // at the exit the mirror became its last screen and was freed: the same answer, again and again
    expect((await m.snapshot('snap'))!.data.toString('utf8')).toBe(text);
    m.release('snap');
    expect(await m.snapshot('snap')).toBeNull();
  });

  it.skipIf(!WIN)('the ConPTY host of an exited child goes away (it would live until the server stops)', async () => {
    // pids, not a count: hosts of the earlier tests in this worker are closing at the same time
    const conhosts = (): Set<number> =>
      new Set(
        spawnSync('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} AND Name='conhost.exe'" | ForEach-Object { $_.ProcessId }`], {
          encoding: 'utf8',
          windowsHide: true,
        })
          .stdout.split(/\s+/)
          .filter(Boolean)
          .map(Number),
      );
    const before = conhosts();
    const m = new PtyManager();
    const exit = onExit(m, 'host');
    m.spawn({ id: 'host', ...ECHO, ...base });
    await exit;
    const mine = [...conhosts()].filter((pid) => !before.has(pid));
    expect(mine).toHaveLength(1);
    await new Promise((r) => setTimeout(r, CONHOST_CLOSE_DELAY_MS + 1500));
    expect(conhosts().has(mine[0])).toBe(false);
    // a pty after that works (node-pty's own kill path corrupts the heap here, see PtyManager.kill)
    const exit2 = onExit(m, 'after');
    m.spawn({ id: 'after', ...ECHO, ...base });
    expect(await exit2).toBe(0);
    m.release('host');
    m.release('after');
  }, 20_000);

  it.skipIf(!WIN)('the output worker thread of an exited child ends, its last output is delivered (T-226)', async () => {
    // one worker thread per pty reads ConPTY's output; node-pty ends it only in kill(), which QED does not call on
    // Windows — the terminal holder grew by a thread and ~14 MB per exited session
    type Agent = { _conoutSocketWorker?: { _worker?: { once(ev: 'exit', fn: () => void): void; threadId: number } } };
    const m = new PtyManager();
    const out: Buffer[] = [];
    m.on('data', (sid, b) => sid === 'worker' && out.push(b));
    const exit = onExit(m, 'worker');
    m.spawn({ id: 'worker', file: 'cmd.exe', args: ['/c', 'echo LAST_LINE_T226'], ...base });
    const pty = (m as unknown as { entries: Map<string, { pty: { _agent?: Agent } | null }> }).entries.get('worker')!.pty!;
    const worker = pty._agent?._conoutSocketWorker?._worker;
    expect(worker, 'node-pty build without a conout worker: the test no longer checks anything').toBeDefined();
    const workerGone = new Promise<void>((r) => worker!.once('exit', r));
    expect(await exit).toBe(0);
    expect(strip(Buffer.concat(out))).toContain('LAST_LINE_T226');
    // closeConptyHost at CONHOST_CLOSE_DELAY_MS, then node-pty's 1 s flush interval before terminate()
    const timeout = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), CONHOST_CLOSE_DELAY_MS + 1_000 + 8_000));
    expect(await Promise.race([workerGone.then(() => 'gone' as const), timeout])).toBe('gone');
    m.release('worker');
  }, 30_000);

  it('closeConptyHost frees the host and the output worker, each on its own, and tolerates a build without them', () => {
    const calls: string[] = [];
    const pty = (agent: unknown) => ({ _agent: agent }) as unknown as Parameters<typeof closeConptyHost>[0];
    closeConptyHost(pty({ _inSocket: { destroy: () => calls.push('in') }, _conoutSocketWorker: { dispose: () => calls.push('worker') } }));
    expect(calls).toEqual(['in', 'worker']);
    calls.length = 0;
    closeConptyHost(pty({ _inSocket: { destroy: () => { throw new Error('closed'); } }, _conoutSocketWorker: { dispose: () => calls.push('worker') } }));
    expect(calls).toEqual(['worker']);
    expect(() => closeConptyHost(pty({ _inSocket: { destroy: () => calls.push('in') } }))).not.toThrow();
    expect(() => closeConptyHost(pty(undefined))).not.toThrow();
  });

  it('extendConptyConnectionTimeout replaces node-pty 5 s connect timer and tolerates missing private fields', () => {
    vi.useFakeTimers();
    try {
      const errors: string[] = [];
      const agent: {
        _connectionTimeout?: NodeJS.Timeout;
        _pendingPtyInfo?: { pty: number };
        _failPtyConnection: (err: Error) => void;
      } = {
        _pendingPtyInfo: { pty: 1 },
        _failPtyConnection(err: Error) {
          if (!this._pendingPtyInfo) return;
          this._pendingPtyInfo = undefined;
          if (this._connectionTimeout) {
            clearTimeout(this._connectionTimeout);
            this._connectionTimeout = undefined;
          }
          errors.push(err.message);
        },
      };
      agent._connectionTimeout = setTimeout(() => agent._failPtyConnection(new Error('old 5s')), 5_000);
      const fakePty = { _agent: agent } as unknown as Parameters<typeof extendConptyConnectionTimeout>[0];
      expect(extendConptyConnectionTimeout(fakePty, 30_000)).toBe(true);
      vi.advanceTimersByTime(10_000);
      expect(errors).toEqual([]);
      vi.advanceTimersByTime(20_000);
      expect(errors).toEqual(['Timed out waiting for ConPTY output worker']);

      // Tolerates builds without WindowsPtyAgent internals
      expect(extendConptyConnectionTimeout({} as unknown as Parameters<typeof extendConptyConnectionTimeout>[0], 30_000)).toBe(false);
      expect(extendConptyConnectionTimeout({ _agent: {} } as unknown as Parameters<typeof extendConptyConnectionTimeout>[0], 30_000)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a duplicate live id', async () => {
    const m = new PtyManager();
    m.spawn({ id: 'dup', ...SLEEP, ...base });
    expect(() => m.spawn({ id: 'dup', ...SLEEP, ...base })).toThrow(/уже запущена/);
    const exit = onExit(m, 'dup');
    m.killAll();
    await exit;
  });

  it('evicts oldest exited entries past endedMax and clears their scrollback', async () => {
    const m = new PtyManager({ endedMax: 2 });
    for (const id of ['e1', 'e2', 'e3']) {
      const exit = onExit(m, id);
      m.spawn({ id, ...ECHO, ...base });
      await exit;
    }
    expect(m.has('e1')).toBe(false);
    expect(m.scrollback('e1').length).toBe(0);
    expect(m.has('e2')).toBe(true);
    expect(m.has('e3')).toBe(true);
    m.release('e2');
    m.release('e3');
  });
});
