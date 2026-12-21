import { describe, expect, it } from 'vitest';
import { DetectableIndex } from './detectable.js';
import { classifyForegroundGame, parseRawOsSample, type OsSample } from './win32.js';

function sample(overrides: Partial<OsSample> = {}): OsSample {
  return {
    idleMs: 1000,
    exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    exeName: 'chrome.exe',
    windowClass: 'Chrome_WidgetWin_1',
    d3dFullscreen: false,
    windowFullscreen: false,
    steamRunningAppId: 0,
    steamGameName: '',
    at: 100_000,
    ...overrides,
  };
}

describe('Windows foreground game classification (T-316)', () => {
  const detectable = new DetectableIndex([
    { name: 'Counter-Strike 2', exes: ['game/bin/win64/cs2.exe'] },
    { name: 'Minecraft', exes: ['minecraft.windows.exe'] },
  ]);
  const emptyCfg = { extraGames: [], ignoreGames: [] };

  it('never classifies browsers, IDEs, media players, OBS, or game launchers as games — even in fullscreen or with Steam running', () => {
    for (const exe of ['chrome.exe', 'vlc.exe', 'obs64.exe', 'code.exe', 'steam.exe', 'epicgameslauncher.exe', 'discord.exe', 'qed.exe']) {
      const res = classifyForegroundGame(
        sample({
          exePath: `C:\\Apps\\${exe}`,
          exeName: exe,
          d3dFullscreen: true,
          windowFullscreen: true,
          steamRunningAppId: 730,
          steamGameName: 'Counter-Strike 2',
        }),
        emptyCfg,
        detectable,
      );
      expect(res, exe).toEqual({ isGame: false, name: null, source: null });
    }
  });

  it('never classifies Windows desktop / shell classes as games', () => {
    const res = classifyForegroundGame(
      sample({ exeName: 'customshell.exe', windowClass: 'WorkerW', d3dFullscreen: true, windowFullscreen: true }),
      emptyCfg,
      detectable,
    );
    expect(res).toEqual({ isGame: false, name: null, source: null });
  });

  it('detects a Steam game when foreground is in steamapps/common or fullscreen, but NOT when Alt-Tabbed to QED/Chrome', () => {
    const inGame = classifyForegroundGame(
      sample({
        exePath: 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Hades\\x64\\Hades.exe',
        exeName: 'hades.exe',
        steamRunningAppId: 1145360,
        steamGameName: 'Hades',
      }),
      emptyCfg,
      detectable,
    );
    expect(inGame).toEqual({ isGame: true, name: 'Hades', source: 'steam' });

    // Game minimized in background (Steam RunningAppID still > 0), user Alt-Tabbed to Chrome / QED
    const altTabbed = classifyForegroundGame(
      sample({
        exePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        exeName: 'chrome.exe',
        steamRunningAppId: 1145360,
        steamGameName: 'Hades',
      }),
      emptyCfg,
      detectable,
    );
    expect(altTabbed).toEqual({ isGame: false, name: null, source: null });

    // Non-Steam non-fullscreen helper app while Steam RunningAppID > 0 is NOT falsely classified as Steam game
    const helperTool = classifyForegroundGame(
      sample({
        exePath: 'C:\\Tools\\MyUtility\\util.exe',
        exeName: 'util.exe',
        steamRunningAppId: 1145360,
        steamGameName: 'Hades',
        d3dFullscreen: false,
        windowFullscreen: false,
      }),
      emptyCfg,
      detectable,
    );
    expect(helperTool).toEqual({ isGame: false, name: null, source: null });
  });

  it('detects games via cached Discord detectable catalog and D3D fullscreen fallback', () => {
    const det = classifyForegroundGame(
      sample({
        exePath: 'D:\\Games\\CS2\\game\\bin\\win64\\cs2.exe',
        exeName: 'cs2.exe',
      }),
      emptyCfg,
      detectable,
    );
    expect(det).toEqual({ isGame: true, name: 'Counter-Strike 2', source: 'detectable' });

    const d3d = classifyForegroundGame(
      sample({
        exePath: 'D:\\Indie\\UnknownGame\\indiegame.exe',
        exeName: 'indiegame.exe',
        d3dFullscreen: true,
      }),
      emptyCfg,
      detectable,
    );
    expect(d3d).toEqual({ isGame: true, name: 'indiegame', source: 'd3d' });
  });

  it('respects user extraGames (even overriding built-in non-games) and user ignoreGames (overriding everything)', () => {
    // Manual extra game
    const extra = classifyForegroundGame(
      sample({ exePath: 'D:\\Custom\\myrpg.exe', exeName: 'myrpg.exe' }),
      { extraGames: ['myrpg.exe'], ignoreGames: [] },
      detectable,
    );
    expect(extra).toEqual({ isGame: true, name: 'myrpg', source: 'manual' });

    // Ignore wins over extra, Steam, detectable, and D3D
    const ignored = classifyForegroundGame(
      sample({
        exePath: 'D:\\Games\\CS2\\game\\bin\\win64\\cs2.exe',
        exeName: 'cs2.exe',
        d3dFullscreen: true,
        steamRunningAppId: 730,
        steamGameName: 'Counter-Strike 2',
      }),
      { extraGames: ['cs2.exe'], ignoreGames: ['cs2.exe'] },
      detectable,
    );
    expect(ignored).toEqual({ isGame: false, name: null, source: null });
  });

  it('parseRawOsSample safely parses worker JSON and rejects malformed lines', () => {
    expect(parseRawOsSample('not-json', 500)).toBeNull();
    expect(parseRawOsSample('[]', 500)).toBeNull();
    const parsed = parseRawOsSample(
      JSON.stringify({
        idleMs: 4200,
        exePath: 'C:\\Games\\Dota2\\dota2.exe',
        exeName: 'DOTA2.EXE',
        windowClass: 'SDL_app',
        d3dFullscreen: true,
        windowFullscreen: true,
        steamRunningAppId: 570,
        steamGameName: 'Dota 2',
      }),
      12345,
    );
    expect(parsed).toEqual({
      idleMs: 4200,
      exePath: 'C:\\Games\\Dota2\\dota2.exe',
      exeName: 'dota2.exe',
      windowClass: 'SDL_app',
      d3dFullscreen: true,
      windowFullscreen: true,
      steamRunningAppId: 570,
      steamGameName: 'Dota 2',
      at: 12345,
    });
  });
});
