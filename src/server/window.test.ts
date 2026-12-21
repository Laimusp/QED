import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DONE_MARKER_RE } from '../shared/schema.js';
import { appIdFor, boardUrl, describeWindow, findAppShortcut, findChrome, openBoardWindow, planBoardWindow, startMenuDir } from './window.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-окно-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A stand-in for a browser's app shortcut: a binary header, then the arguments as UTF-16LE text, as in a real .lnk. */
function writeLnk(file: string, args: string, size = 0): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = Buffer.concat([Buffer.from([0x4c, 0, 0, 0, 1, 0x14, 2, 0]), Buffer.alloc(64), Buffer.from(args, 'utf16le')]);
  fs.writeFileSync(file, size > body.length ? Buffer.concat([body, Buffer.alloc(size - body.length)]) : body);
}

const QED_ID = 'fdbdpdcjpmknfhkjdkfddlpebgehpaah';

describe('the board window', () => {
  it('appIdFor: Chromium ids — the board on 127.0.0.1:4242, on localhost (another app), YouTube', () => {
    expect(appIdFor(boardUrl(4242))).toBe(QED_ID);
    expect(boardUrl(4242)).toBe('http://127.0.0.1:4242/');
    expect(appIdFor('http://localhost:4242/')).toBe('ncjbkbeabhlljihokcidmgmbfjmhbodf');
    expect(appIdFor('https://www.youtube.com/')).toBe('adnlfjpnmidfimlkaohpidplnoimahfh');
    expect(appIdFor(boardUrl(4243))).toMatch(/^[a-p]{32}$/);
    expect(appIdFor(boardUrl(4243))).not.toBe(QED_ID);
  });

  it('findAppShortcut: the newest shortcut naming the board, in any subfolder; others, deep and oversized ones are skipped', () => {
    const menu = path.join(tmp, 'Programs');
    writeLnk(path.join(menu, 'Приложения Chrome', 'YouTube.lnk'), '--profile-directory=Default --app-id=adnlfjpnmidfimlkaohpidplnoimahfh');
    expect(findAppShortcut(QED_ID, menu)).toBeNull();
    const chrome = path.join(menu, 'Приложения Chrome', 'QED.lnk');
    writeLnk(chrome, `--profile-directory=Default --app-id=${QED_ID}`);
    expect(findAppShortcut(QED_ID, menu)).toBe(chrome);
    // installed in a different browser later: its shortcut is the newer one
    const newer = path.join(menu, 'Другой браузер', 'QED.lnk');
    writeLnk(newer, `--profile-directory=Default --app-id=${QED_ID}`);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(chrome, past, past);
    expect(findAppShortcut(QED_ID, menu)).toBe(newer);
    // the text in another encoding is not a shortcut's argument
    const ascii = path.join(tmp, 'ascii');
    fs.mkdirSync(ascii);
    fs.writeFileSync(path.join(ascii, 'QED.lnk'), `--app-id=${QED_ID}`);
    expect(findAppShortcut(QED_ID, ascii)).toBeNull();
    // deeper than asked, bigger than a shortcut, not a .lnk
    const deep = path.join(tmp, 'deep');
    writeLnk(path.join(deep, 'a', 'b', 'c', 'd', 'QED.lnk'), `--app-id=${QED_ID}`);
    expect(findAppShortcut(QED_ID, deep)).toBeNull();
    expect(findAppShortcut(QED_ID, deep, 4)).toBe(path.join(deep, 'a', 'b', 'c', 'd', 'QED.lnk'));
    const big = path.join(tmp, 'big');
    writeLnk(path.join(big, 'QED.lnk'), `--app-id=${QED_ID}`, 70 * 1024);
    writeLnk(path.join(big, 'QED.url'), `--app-id=${QED_ID}`);
    expect(findAppShortcut(QED_ID, big)).toBeNull();
    // no folder at all
    expect(findAppShortcut(QED_ID, path.join(tmp, 'нет такой'))).toBeNull();
    expect(findAppShortcut(QED_ID, null)).toBeNull();
  });

  it('findChrome: machine-wide first, then 32-bit, then the per-user install; none → null', () => {
    const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' };
    const only = (want: string) => (f: string) => f === want;
    expect(findChrome(env, only('C:\\PF\\Google\\Chrome\\Application\\chrome.exe'))).toBe('C:\\PF\\Google\\Chrome\\Application\\chrome.exe');
    expect(findChrome(env, only('C:\\PF86\\Google\\Chrome\\Application\\chrome.exe'))).toBe('C:\\PF86\\Google\\Chrome\\Application\\chrome.exe');
    expect(findChrome(env, only('C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'))).toBe('C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
    expect(findChrome(env, () => false)).toBeNull();
    expect(findChrome({}, () => true)).toBeNull();
  });

  it('planBoardWindow: the installed app, else chrome --app, else a tab; not Windows → a tab', () => {
    const menu = path.join(tmp, 'plan');
    expect(planBoardWindow(4242, { platform: 'win32', startMenu: menu, chrome: 'C:\\chrome.exe' })).toEqual({ how: 'chrome', target: 'C:\\chrome.exe', args: ['--app=http://127.0.0.1:4242/'] });
    expect(planBoardWindow(4242, { platform: 'win32', startMenu: menu, chrome: null })).toEqual({ how: 'tab', target: 'http://127.0.0.1:4242/', args: [] });
    const lnk = path.join(menu, 'Приложения Chrome', 'QED.lnk');
    writeLnk(lnk, `--profile-directory=Default --app-id=${QED_ID}`);
    expect(planBoardWindow(4242, { platform: 'win32', startMenu: menu, chrome: 'C:\\chrome.exe' })).toEqual({ how: 'app', target: lnk, args: [] });
    // another port is another app: its shortcut is not this one
    expect(planBoardWindow(4243, { platform: 'win32', startMenu: menu, chrome: null }).how).toBe('tab');
    expect(planBoardWindow(4242, { platform: 'linux', startMenu: menu, chrome: 'C:\\chrome.exe' })).toEqual({ how: 'tab', target: 'http://127.0.0.1:4242/', args: [] });
    expect(startMenuDir({ APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' })).toBe(path.join('C:\\Users\\dev\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
    expect(startMenuDir({})).toBeNull();
  });

  it('openBoardWindow with QED_OPEN_DRY=1 launches nothing and says what it would open; the lines have no «готово»-words', () => {
    const lines: string[] = [];
    const plan = openBoardWindow(4242, (l) => lines.push(l), { platform: 'win32', env: { QED_OPEN_DRY: '1' }, startMenu: null, chrome: 'C:\\chrome.exe' });
    expect(plan.how).toBe('chrome');
    expect(lines).toEqual(['открыл бы окно доски: chrome C:\\chrome.exe --app=http://127.0.0.1:4242/']);
    for (const how of ['app', 'chrome', 'tab'] as const) {
      const text = describeWindow({ how, target: 'x', args: [] });
      expect(text).toMatch(/^открываю доску/);
      expect(text).not.toMatch(DONE_MARKER_RE);
    }
  });
});
