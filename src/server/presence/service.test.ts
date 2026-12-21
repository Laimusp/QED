import { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsResponse, WorkPresenceSnapshot } from '../../shared/api.js';
import { startServer, type RunningServer } from '../serve.js';
import { api, connect, fakePicker, fakeRunner, isType, makeRepo } from '../server-testkit.js';
import { DiscordAppIconResolver, type AppIconFetchResult } from './appicon.js';
import { DiscordDetectableCache } from './detectable.js';
import { DiscordIpcClient, IPC_OP_FRAME, IPC_OP_HANDSHAKE, IpcFrameDecoder, encodeIpcFrame, type IpcFrame } from './ipc.js';
import type { OsMonitor, OsSample } from './win32.js';

class MockIpcSocket extends Duplex {
  readonly written: IpcFrame[] = [];
  private readonly dec = new IpcFrameDecoder();
  _read(): void {}
  _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void): void {
    this.written.push(...this.dec.push(chunk));
    cb();
  }
  serverSend(op: number, payload: unknown): void {
    this.push(encodeIpcFrame(op, payload));
  }
}

class FakeOsMonitor implements OsMonitor {
  started = false;
  startCalls = 0;
  stopCalls = 0;
  constructor(readonly emitSample: (s: OsSample) => void) {}
  start(): void {
    if (!this.started) this.startCalls++;
    this.started = true;
  }
  stop(): void {
    if (this.started) this.stopCalls++;
    this.started = false;
  }
  running(): boolean {
    return this.started;
  }
}

describe('PresenceService end-to-end server integration (T-316)', () => {
  let repo: string;
  let tmpHome: string;
  let srv: RunningServer;
  let base: string;
  let osMon: FakeOsMonitor;
  let ipcSockets: MockIpcSocket[];
  let detectableFetch: ReturnType<typeof vi.fn>;
  let appIconFetch: ReturnType<typeof vi.fn>;
  let mockIconHash: string | null;

  beforeEach(async () => {
    repo = makeRepo('qed-presence-repo-');
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-presence-srv-'));
    ipcSockets = [];
    mockIconHash = null;
    detectableFetch = vi.fn().mockResolvedValue([
      { name: 'Counter-Strike 2', executables: [{ os: 'win32', name: 'game/bin/win64/cs2.exe' }] },
    ]);
    appIconFetch = vi.fn(async (url: string): Promise<AppIconFetchResult> => {
      if (url.endsWith('/assets')) return { ok: true, status: 200, json: [] };
      return { ok: true, status: 200, json: { id: '123456789012345678', icon: mockIconHash } };
    });

    const ipc = new DiscordIpcClient({
      pid: 777,
      throttleMs: 0,
      pipePaths: () => ['pipe-0'],
      connectSocket: () => {
        const s = new MockIpcSocket();
        ipcSockets.push(s);
        queueMicrotask(() => s.serverSend(IPC_OP_FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }));
        return s;
      },
    });
    const detectable = new DiscordDetectableCache({
      file: path.join(tmpHome, 'discord-detectable.json'),
      fetchJson: detectableFetch,
    });
    const appIcon = new DiscordAppIconResolver({
      file: path.join(tmpHome, 'discord-app-icon.json'),
      fetchJson: appIconFetch,
    });

    srv = await startServer({
      root: repo,
      port: 0,
      open: false,
      runner: fakeRunner(repo),
      picker: fakePicker(),
      recentFile: path.join(tmpHome, 'recent.json'),
      settingsFile: path.join(tmpHome, 'settings.json'),
      presence: true,
      presenceIpc: ipc,
      presenceDetectable: detectable,
      presenceAppIcon: appIcon,
      presenceOsMonitor: (onSample) => {
        osMon = new FakeOsMonitor(onSample);
        return osMon;
      },
      presenceTickMs: 60_000,
    });
    base = srv.url;
  });

  afterEach(async () => {
    await srv?.close();
    if (repo) fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it('stays completely off by default (zero IPC, zero OS polling, zero detectable fetch), enables live via PATCH /api/settings, distinguishes browser vs CLI requests, enforces privacy & game priority', async () => {
    // 1) Off by default: zero OS polling, zero IPC connection, zero detectable catalog fetch
    const init = await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence');
    expect(init.status).toBe(200);
    expect(init.body).toMatchObject({ enabled: false, mode: 'idle', discord_status: 'off', project: null });
    expect(osMon.startCalls).toBe(0);
    expect(ipcSockets).toHaveLength(0);
    expect(detectableFetch).not.toHaveBeenCalled();
    expect(appIconFetch).not.toHaveBeenCalled();

    // 2) Enable via PATCH /api/settings with Application ID → starts OS monitor, detectable cache, and connects Discord IPC
    const enabled = await api<SettingsResponse>(base, 'PATCH', '/api/settings', {
      discord_presence: true,
      discord_app_id: '123456789012345678',
    });
    expect(enabled.status).toBe(200);
    expect(osMon.running()).toBe(true);
    expect(osMon.startCalls).toBe(1);
    await expect.poll(() => ipcSockets.length).toBe(1);
    await expect.poll(() => srv.app.presence.snapshot().discord_status).toBe('connected');
    expect(ipcSockets[0].written[0]).toEqual({
      op: IPC_OP_HANDSHAKE,
      payload: { v: 1, client_id: '123456789012345678' },
    });

    // 3) CLI-style local request (no Origin / no Sec-Fetch-Site) does NOT activate human work status
    const cliTask = await api(base, 'POST', '/api/tasks', { text: 'CLI created task' });
    expect(cliTask.status, cliTask.text).toBe(200);
    expect((await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body.mode).toBe('idle');

    // System input (ReviewService / MergeQueue) and hook noise never activate status
    srv.app.presence.markSystemInput('sys-session');
    expect((await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body.mode).toBe('idle');

    // Browser-originated request (has Origin header) DOES activate human work status
    const uiTask = await api(base, 'POST', '/api/tasks', { text: 'Human board task' }, undefined, { Origin: base });
    expect(uiTask.status, uiTask.text).toBe(200);
    expect((await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body.mode).toBe('writing');

    // 4) Browser UI WebSocket trusted pulse keeps status active; project name stays hidden by default
    const c = await connect(base.replace(/^http/, 'ws') + '/ws');
    try {
      await c.wait(isType('state'));
      c.send({ type: 'presence', visible: true, focused: true, active: true, client: 'pc' });
      await expect
        .poll(async () => (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body.mode)
        .toBe('writing');

      const snapHidden = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(snapHidden.device).toBe('pc');
      expect(snapHidden.project).toBeNull(); // privacy by default!

      // Verify Discord IPC received SET_ACTIVITY without project name and reports missing app icon
      const lastActivity = () => {
        const frames = ipcSockets[0].written.filter(
          (f) => f.op === IPC_OP_FRAME && (f.payload as { cmd?: string })?.cmd === 'SET_ACTIVITY',
        );
        return (
          frames.at(-1)?.payload as
            | { args?: { activity?: { details: string; state: string; assets?: { large_image: string; large_text?: string } } } }
            | undefined
        )?.args?.activity;
      };
      expect(lastActivity()?.details).toBe('Пишет в QED · 🖥️ ПК');
      await expect
        .poll(async () => (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body.discord_icon)
        .toBe('missing');
      expect(lastActivity()?.assets).toBeUndefined();

      // Uploading an icon in Discord Developer Portal + GET /api/presence?refresh=1 pushes assets.large_image immediately (T-317)
      mockIconHash = 'abc123icon789';
      const refreshed = await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence?refresh=1');
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.discord_icon).toBe('ok');
      expect(lastActivity()?.assets).toEqual({
        large_image: 'https://cdn.discordapp.com/app-icons/123456789012345678/abc123icon789.png?size=512',
        large_text: 'QED',
      });

      // 5) Whitelisting the project reveals its name in snapshot & Discord activity
      const repoName = path.basename(repo);
      const wl = await api<SettingsResponse>(base, 'PATCH', '/api/settings', {
        discord_project_whitelist: [repoName],
      });
      expect(wl.status).toBe(200);
      const snapShown = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(snapShown.project).toBe(repoName);
      expect(lastActivity()?.details).toContain(repoName);

      // 6) Remote Android work updates status even while PC GetLastInputInfo reports 3 hours of idle
      const baseTime = Date.now();
      osMon.emitSample({
        idleMs: 3 * 3600_000,
        exePath: 'C:\\Windows\\explorer.exe',
        exeName: 'explorer.exe',
        windowClass: 'Progman',
        d3dFullscreen: false,
        windowFullscreen: false,
        steamRunningAppId: 0,
        steamGameName: '',
        at: baseTime,
      });
      srv.app.presence.onBoardPresence({
        connId: 'dev-android-1',
        deviceId: 'phone-1',
        visible: true,
        focused: true,
        active: true,
        client: 'android',
        repoRoot: repo,
      });
      const phoneSnap = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(phoneSnap.mode).toBe('writing');
      expect(phoneSnap.device).toBe('android');
      expect(lastActivity()?.details).toContain('📱 Android');

      // 7) Foreground game on PC clears Discord Rich Presence after hysteresis, and minimizing + working in QED restores it
      const gameSample = (at: number): OsSample => ({
        idleMs: 200,
        exePath: 'C:\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe',
        exeName: 'cs2.exe',
        windowClass: 'SDL_app',
        d3dFullscreen: true,
        windowFullscreen: true,
        steamRunningAppId: 730,
        steamGameName: 'Counter-Strike 2',
        at,
      });
      osMon.emitSample(gameSample(baseTime + 1_000));
      osMon.emitSample(gameSample(baseTime + 26_000));
      const gameSnap = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(gameSnap.mode).toBe('game');
      expect(gameSnap.game_name).toBe('Counter-Strike 2');
      // Last SET_ACTIVITY cleared Discord status (omits activity)
      expect(lastActivity()).toBeUndefined();

      // Minimize game & work in QED on PC → restores status after exit hysteresis
      const desktopSample = (at: number): OsSample => ({
        idleMs: 100,
        exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        exeName: 'chrome.exe',
        windowClass: 'Chrome_WidgetWin_1',
        d3dFullscreen: false,
        windowFullscreen: false,
        steamRunningAppId: 730,
        steamGameName: 'Counter-Strike 2',
        at,
      });
      osMon.emitSample(desktopSample(baseTime + 30_000));
      srv.app.presence.onHumanAction({ kind: 'draft', deviceId: null, sessionId: 's-pc', repoRoot: repo, anchorSession: false });
      osMon.emitSample(desktopSample(baseTime + 75_000));
      const restoredSnap = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(restoredSnap.mode).toBe('writing');
      expect(restoredSnap.device).toBe('pc');
      expect(lastActivity()?.details).toContain('🖥️ ПК');

      // 8) Disabling via PATCH /api/settings immediately stops OS monitor and disconnects IPC
      const disabled = await api<SettingsResponse>(base, 'PATCH', '/api/settings', { discord_presence: false });
      expect(disabled.status).toBe(200);
      expect(osMon.running()).toBe(false);
      expect(osMon.stopCalls).toBe(1);
      const offSnap = (await api<WorkPresenceSnapshot>(base, 'GET', '/api/presence')).body;
      expect(offSnap).toMatchObject({ enabled: false, mode: 'idle', discord_status: 'off' });
    } finally {
      c.close();
    }
  });
});
