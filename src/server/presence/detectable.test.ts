import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DETECTABLE_RETRY_MS,
  DETECTABLE_TTL_MS,
  DetectableIndex,
  DiscordDetectableCache,
  parseDetectableCatalog,
} from './detectable.js';

describe('Discord detectable games catalog (T-316)', () => {
  it('parseDetectableCatalog keeps win32 non-launcher executables and filters launchers, non-games, and bare generic exes', () => {
    const raw = [
      {
        name: 'Counter-Strike 2',
        executables: [
          { os: 'win32', name: 'game/bin/win64/cs2.exe', is_launcher: false },
          { os: 'linux', name: 'cs2.sh', is_launcher: false },
          { os: 'win32', name: 'cs2_launcher.exe', is_launcher: true },
        ],
      },
      {
        name: 'Elden Ring',
        executables: [
          { os: 'win32', name: '>eldenring.exe' },
          { os: 'win32', name: 'ELDENRING.EXE' }, // duplicate
        ],
      },
      {
        name: 'Generic Game',
        executables: [
          { os: 'win32', name: 'game.exe' }, // bare generic — dropped
          { os: 'win32', name: 'mygenericgame/bin/game.exe' }, // path-qualified — kept
        ],
      },
      {
        name: 'Google Chrome',
        executables: [{ os: 'win32', name: 'chrome.exe' }], // built-in non-game — dropped
      },
      {
        name: 'Steam',
        executables: [{ os: 'win32', name: 'steam.exe' }], // launcher — dropped
      },
      {
        name: 'Launcher Only',
        executables: [{ os: 'win32', name: 'launcher_only.exe', is_launcher: true }],
      },
      null,
      'invalid',
    ];

    const entries = parseDetectableCatalog(raw);
    expect(entries).toEqual([
      { name: 'Counter-Strike 2', exes: ['game/bin/win64/cs2.exe'] },
      { name: 'Elden Ring', exes: ['eldenring.exe'] },
      { name: 'Generic Game', exes: ['mygenericgame/bin/game.exe'] },
    ]);
  });

  it('DetectableIndex matches path suffixes with longest-suffix priority, bare names, and blocks NON_GAME_EXES', () => {
    const index = new DetectableIndex([
      { name: 'Counter-Strike 2', exes: ['game/bin/win64/cs2.exe'] },
      { name: 'Other CS2 Mod', exes: ['win64/cs2.exe'] },
      { name: 'Elden Ring', exes: ['eldenring.exe'] },
      { name: 'Generic Game', exes: ['mygenericgame/bin/game.exe'] },
    ]);

    expect(index.match('C:\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe', 'cs2.exe')).toEqual({
      name: 'Counter-Strike 2',
    });
    expect(index.match('D:\\Custom\\win64\\cs2.exe', 'cs2.exe')).toEqual({
      name: 'Other CS2 Mod',
    });
    expect(index.match('D:\\Games\\EldenRing\\eldenring.exe', 'ELDENRING.EXE')).toEqual({
      name: 'Elden Ring',
    });
    expect(index.match('C:\\Games\\MyGenericGame\\bin\\game.exe', 'game.exe')).toEqual({
      name: 'Generic Game',
    });
    // Unrelated path with generic game.exe does NOT match
    expect(index.match('C:\\Tools\\OtherApp\\game.exe', 'game.exe')).toBeNull();
    // Browsers / editors never match
    expect(index.match('C:\\Program Files\\Google\\Chrome\\chrome.exe', 'chrome.exe')).toBeNull();
  });

  describe('DiscordDetectableCache lifecycle & offline resilience', () => {
    let dir: string;
    let file: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-detectable-'));
      file = path.join(dir, 'discord-detectable.json');
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('performs zero disk or network I/O until start() is called', () => {
      const fetchJson = vi.fn();
      fs.writeFileSync(
        file,
        JSON.stringify({ version: 1, fetched_at: 1000, entries: [{ name: 'Dota 2', exes: ['dota2.exe'] }] }),
      );
      const cache = new DiscordDetectableCache({ file, fetchJson, now: () => 2000 });
      // Before start(): nothing loaded, nothing fetched
      expect(cache.entryCount).toBe(0);
      expect(cache.match('C:\\dota2.exe', 'dota2.exe')).toBeNull();
      expect(fetchJson).not.toHaveBeenCalled();

      // After start() with fresh disk cache: loads disk, still zero network fetch
      cache.start();
      expect(cache.entryCount).toBe(1);
      expect(cache.match('C:\\dota2.exe', 'dota2.exe')).toEqual({ name: 'Dota 2' });
      expect(fetchJson).not.toHaveBeenCalled();
      cache.stop();
    });

    it('fetches when cache is absent or expired, writes disk cache atomically, and respects retry backoff on error', async () => {
      let now = 1_000_000;
      const fetchJson = vi.fn().mockResolvedValueOnce([
        { name: 'Cyberpunk 2077', executables: [{ os: 'win32', name: 'bin/x64/cyberpunk2077.exe' }] },
      ]);
      const cache = new DiscordDetectableCache({ file, fetchJson, now: () => now });
      cache.start();
      await vi.waitFor(() => expect(cache.entryCount).toBe(1));
      expect(cache.match('D:\\Games\\Cyberpunk 2077\\bin\\x64\\Cyberpunk2077.exe', 'cyberpunk2077.exe')).toEqual({
        name: 'Cyberpunk 2077',
      });
      expect(fs.existsSync(file)).toBe(true);
      cache.stop();

      // Re-instantiate with stale clock → triggers refresh, handles network error without losing existing cache
      const logs: string[] = [];
      now += DETECTABLE_TTL_MS + 1000;
      const failingFetch = vi.fn().mockRejectedValue(new Error('offline'));
      const cache2 = new DiscordDetectableCache({
        file,
        fetchJson: failingFetch,
        now: () => now,
        log: (l) => logs.push(l),
      });
      cache2.start();
      await vi.waitFor(() => expect(failingFetch).toHaveBeenCalledTimes(1));
      // Old disk cache remains usable offline
      expect(cache2.match('D:\\Games\\Cyberpunk 2077\\bin\\x64\\Cyberpunk2077.exe', 'cyberpunk2077.exe')).toEqual({
        name: 'Cyberpunk 2077',
      });
      expect(logs.some((l) => l.includes('offline'))).toBe(true);

      // Within retry window, another refresh is not auto-triggered on restart of timer; after retry window it can refresh
      now += DETECTABLE_RETRY_MS + 1000;
      expect(await cache2.refresh()).toBe(false);
      cache2.stop();
    });
  });
});
