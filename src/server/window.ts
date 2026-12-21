/**
 * The board's own window on the PC (D-2026-10-23-T018). The board installed as an app (PWA: «Установить» in the address
 * bar of a Chromium-based browser, once) opens in a window of its own — its taskbar button and icon, no tabs, and the
 * browser reserves no keys there, so Ctrl+W/T/N reach the terminal. `qed serve --open` opens it this way:
 *   1. the Start-menu shortcut the browser made at the install — the one whose arguments name `--app-id=<id>` of
 *      http://127.0.0.1:<port>/. The shortcut supplies the browser and its launch arguments;
 *   2. no shortcut — `chrome.exe --app=<url>`: an app window without the install (favicon, a new window per call);
 *   3. no Chrome — a tab of the default browser, as before.
 * QED.exe (src/skills/launcher/QED.cs) opens the window the same way in C#: keep the two in step.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_HOST } from '../shared/api.js';

/** The one address of the board: another host or port is another app for the browser (its own window, icon, storage). */
export function boardUrl(port: number): string {
  return `http://${DEFAULT_HOST}:${port}/`;
}

/**
 * Chromium's id of a web app with this manifest id (`"id": "/"` resolves to the start URL's origin + `/`): SHA-256 of
 * the id, SHA-256 of that digest, its first 16 bytes as hex digits, each digit 0–f → a letter a–p
 * (`GenerateAppIdFromManifestId` → `crx_file::id_util::GenerateId`). http://127.0.0.1:4242/ → fdbdpdcjpmknfhkjdkfddlpebgehpaah.
 */
export function appIdFor(manifestId: string): string {
  const once = createHash('sha256').update(manifestId, 'utf8').digest();
  const hex = createHash('sha256').update(once).digest().subarray(0, 16).toString('hex');
  return [...hex].map((d) => String.fromCharCode(97 + parseInt(d, 16))).join('');
}

/** The user's Start-menu programs folder, where the browsers put the shortcuts of installed apps. */
export function startMenuDir(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.APPDATA ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null;
}

/** A shortcut is a few KB; anything bigger is not one to read. */
const LNK_MAX_BYTES = 64 * 1024;

/**
 * The newest `.lnk` under `dir` (subfolders up to `depth` deep) whose bytes hold `--app-id=<appId>` — a shortcut keeps
 * its arguments as UTF-16LE text. null — the board is not installed as an app (or the folder is unreadable).
 */
export function findAppShortcut(appId: string, dir: string | null, depth = 3): string | null {
  if (!dir) return null;
  const needle = Buffer.from(`--app-id=${appId}`, 'utf16le');
  let best: string | null = null;
  let bestTime = -Infinity;
  const stack: { dir: string; left: number }[] = [{ dir, left: depth }];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const file = path.join(cur.dir, e.name);
      if (e.isDirectory()) {
        if (cur.left > 0) stack.push({ dir: file, left: cur.left - 1 });
        continue;
      }
      if (!e.isFile() || !/\.lnk$/i.test(e.name)) continue;
      try {
        const st = fs.statSync(file);
        if (st.size > LNK_MAX_BYTES || st.mtimeMs <= bestTime) continue;
        if (!fs.readFileSync(file).includes(needle)) continue;
        best = file;
        bestTime = st.mtimeMs;
      } catch {
        /* unreadable shortcut */
      }
    }
  }
  return best;
}

/** chrome.exe in its usual places (machine-wide, 32-bit, per-user install); null — no Chrome. */
export function findChrome(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = fs.existsSync): string | null {
  const rel = path.win32.join('Google', 'Chrome', 'Application', 'chrome.exe');
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
    if (!base) continue;
    const file = path.win32.join(base, rel);
    if (exists(file)) return file;
  }
  return null;
}

/** How the board opens: `app` — the installed app's shortcut; `chrome` — `chrome.exe --app=`; `tab` — the default browser. */
export type WindowHow = 'app' | 'chrome' | 'tab';
export interface WindowPlan {
  how: WindowHow;
  /** the shortcut, chrome.exe or the URL */
  target: string;
  args: string[];
}

export interface WindowOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Start-menu folder to search (tests); null — none */
  startMenu?: string | null;
  /** chrome.exe (tests); null — none */
  chrome?: string | null;
}

export function planBoardWindow(port: number, o: WindowOptions = {}): WindowPlan {
  const url = boardUrl(port);
  if ((o.platform ?? process.platform) !== 'win32') return { how: 'tab', target: url, args: [] };
  const env = o.env ?? process.env;
  const lnk = findAppShortcut(appIdFor(url), o.startMenu === undefined ? startMenuDir(env) : o.startMenu);
  if (lnk) return { how: 'app', target: lnk, args: [] };
  const chrome = o.chrome === undefined ? findChrome(env) : o.chrome;
  if (chrome) return { how: 'chrome', target: chrome, args: [`--app=${url}`] };
  return { how: 'tab', target: url, args: [] };
}

/** One line for the journal: which window opens and, short of the app, how to get it. */
export function describeWindow(plan: WindowPlan): string {
  if (plan.how === 'app') return 'открываю доску: окно приложения QED';
  if (plan.how === 'chrome') return 'открываю доску окном Chrome; своё окно со значком — «Установить» в адресной строке браузера';
  return 'открываю доску вкладкой браузера; своё окно — «Установить» в адресной строке браузера';
}

/**
 * Starts the plan, detached from the server: `cmd /c start` (hidden itself) — the shell opens the shortcut, Chrome or
 * the URL as a normal window. Not a direct spawn of chrome.exe: `windowsHide` would hand Chrome's first window SW_HIDE.
 * Detached also keeps a browser that starts now out of the server's job object (libuv kills that job with the server).
 * env QED_OPEN_DRY=1 (tests, smoke runs): nothing starts, the caller only logs the plan.
 */
export function launchWindow(plan: WindowPlan, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.QED_OPEN_DRY === '1') return false;
  try {
    const child =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/c', 'start', '', plan.target, ...plan.args], { windowsHide: true, detached: true, stdio: 'ignore' })
        : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [plan.target], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false; // no browser: the URL is printed anyway
  }
}

/** Opens the board window for a server on `port`; the line says how (the journal and the console). */
export function openBoardWindow(port: number, say: (line: string) => void, o: WindowOptions = {}): WindowPlan {
  const plan = planBoardWindow(port, o);
  const env = o.env ?? process.env;
  if (launchWindow(plan, env)) say(describeWindow(plan));
  else if (env.QED_OPEN_DRY === '1') say(`открыл бы окно доски: ${plan.how} ${[plan.target, ...plan.args].join(' ')}`);
  return plan;
}
