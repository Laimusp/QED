/**
 * Cached official Discord detectable games catalog (`https://discord.com/api/v10/applications/detectable`, T-316).
 *
 * Filters to Windows (`os === 'win32'`) non-launcher executables (`is_launcher !== true`), skips generic filenames
 * (unless qualified by a parent directory suffix) and known non-game apps/browsers/IDEs/launchers so foreground
 * game detection never false-positives on Chrome, VS Code, OBS or Steam itself.
 *
 * Strictly opt-in: never loads or fetches while `discord_presence` is off.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../shared/store.js';

export const DISCORD_DETECTABLE_URL = 'https://discord.com/api/v10/applications/detectable';
/** Refresh cached Discord detectable list at most once every 7 days. */
export const DETECTABLE_TTL_MS = 7 * 24 * 3600_000;
/** Retry failed network fetches at most once every 6 hours. */
export const DETECTABLE_RETRY_MS = 6 * 3600_000;
const FETCH_TIMEOUT_MS = 20_000;

export interface DetectableEntry {
  name: string;
  /** Normalized lowercase win32 non-launcher executables (`cs2.exe` or `win64/eldenring.exe`). */
  exes: string[];
}

interface DetectableCacheFile {
  version: 1;
  fetched_at: number;
  entries: DetectableEntry[];
}

/**
 * Built-in non-game executables excluded from game classification (browsers, editors, IDEs, terminals, comms,
 * media players, streaming tools, game launchers, Windows shell). Lowercase basenames.
 */
export const NON_GAME_EXES: ReadonlySet<string> = new Set([
  // Windows shell & system
  'explorer.exe',
  'dwm.exe',
  'searchhost.exe',
  'searchapp.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'lockapp.exe',
  'taskmgr.exe',
  'applicationframehost.exe',
  'systemsettings.exe',
  'textinputhost.exe',
  'qed.exe',
  // Browsers
  'chrome.exe',
  'msedge.exe',
  'firefox.exe',
  'opera.exe',
  'opera_gx.exe',
  'brave.exe',
  'vivaldi.exe',
  'arc.exe',
  'browser.exe',
  'yandex.exe',
  'waterfox.exe',
  'librewolf.exe',
  'zen.exe',
  // IDEs, editors, terminals & dev tools
  'code.exe',
  'code - insiders.exe',
  'cursor.exe',
  'windsurf.exe',
  'antigravity.exe',
  'zed.exe',
  'devenv.exe',
  'idea64.exe',
  'webstorm64.exe',
  'pycharm64.exe',
  'rider64.exe',
  'goland64.exe',
  'clion64.exe',
  'phpstorm64.exe',
  'datagrip64.exe',
  'studio64.exe',
  'sublime_text.exe',
  'notepad++.exe',
  'notepad.exe',
  'windowsterminal.exe',
  'wt.exe',
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'conhost.exe',
  'wezterm-gui.exe',
  'alacritty.exe',
  'kitty.exe',
  'mintty.exe',
  'git-bash.exe',
  'postman.exe',
  'insomnia.exe',
  'docker desktop.exe',
  'wsl.exe',
  'vmware.exe',
  'virtualbox.exe',
  'virtualboxvm.exe',
  // Comms, productivity, media & creative apps
  'discord.exe',
  'discordptb.exe',
  'discordcanary.exe',
  'telegram.exe',
  'slack.exe',
  'teams.exe',
  'ms-teams.exe',
  'zoom.exe',
  'obs64.exe',
  'obs32.exe',
  'streamlabs obs.exe',
  'vlc.exe',
  'mpv.exe',
  'mpc-hc64.exe',
  'potplayermini64.exe',
  'spotify.exe',
  'musicbee.exe',
  'foobar2000.exe',
  'blender.exe',
  'photoshop.exe',
  'illustrator.exe',
  'afterfx.exe',
  'adobe premiere pro.exe',
  'resolve.exe',
  'figma.exe',
  'notion.exe',
  'obsidian.exe',
  'winword.exe',
  'excel.exe',
  'powerpnt.exe',
  'onenote.exe',
  'acrobat.exe',
  // Game launchers & overlays (explicitly excluded per T-316)
  'steam.exe',
  'steamwebhelper.exe',
  'steamservice.exe',
  'epicgameslauncher.exe',
  'epicwebhelper.exe',
  'battle.net.exe',
  'agent.exe',
  'eadesktop.exe',
  'eabackgroundservice.exe',
  'origin.exe',
  'ubisoftconnect.exe',
  'upc.exe',
  'uplay.exe',
  'galaxyclient.exe',
  'gog galaxy.exe',
  'riotclientservices.exe',
  'riotclientux.exe',
  'riotclientuxrender.exe',
  'xboxpcapp.exe',
  'xboxapp.exe',
  'gamingservices.exe',
  'playnite.desktopapp.exe',
  'playnite.fullscreenapp.exe',
  'heroic.exe',
  'itch.exe',
  'wargaminggamecenter.exe',
  'wgc.exe',
  'vkplay.exe',
  'lghub.exe',
  'geforceexperience.exe',
  'nvidia app.exe',
  'nvidia share.exe',
  'radeonsoftware.exe',
  'msiafterburner.exe',
  'rtss.exe',
  'overwolf.exe',
]);

/** Bare filenames too generic to identify a game without a parent folder path suffix. */
const GENERIC_BARE_EXES: ReadonlySet<string> = new Set([
  'game.exe',
  'client.exe',
  'main.exe',
  'app.exe',
  'start.exe',
  'launcher.exe',
  'bootstrap.exe',
  'bootstrapper.exe',
  'run.exe',
  'bin.exe',
  'play.exe',
  'update.exe',
  'updater.exe',
  'setup.exe',
  'install.exe',
  'installer.exe',
  'server.exe',
  'helper.exe',
  'service.exe',
  'worker.exe',
  'crashhandler.exe',
  'crashreporter.exe',
  'unitycrashhandler64.exe',
  'unitycrashhandler32.exe',
  'node.exe',
  'python.exe',
  'pythonw.exe',
  'java.exe',
  'javaw.exe',
  'dotnet.exe',
  'electron.exe',
  'nw.exe',
]);

/** Normalizes a Discord detectable executable entry (`>win64/game.exe` → `win64/game.exe`). */
function normalizeDetectableExe(raw: string): string | null {
  let s = raw.trim().replace(/^>+/, '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!s || !s.endsWith('.exe')) return null;
  const base = s.split('/').pop() ?? '';
  if (!base || NON_GAME_EXES.has(base)) return null;
  // Drop generic bare exe names (keep multi-segment paths like `mygame/bin/game.exe`)
  if (!s.includes('/') && GENERIC_BARE_EXES.has(base)) return null;
  return s;
}

/** Parses raw JSON from Discord's `/api/v10/applications/detectable` into compact win32 non-launcher entries. */
export function parseDetectableCatalog(raw: unknown): DetectableEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DetectableEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    const executables = Array.isArray(obj.executables) ? obj.executables : [];
    if (!name || !executables.length) continue;
    const exes: string[] = [];
    const seen = new Set<string>();
    for (const ex of executables) {
      if (!ex || typeof ex !== 'object' || Array.isArray(ex)) continue;
      const e = ex as Record<string, unknown>;
      if (e.os !== 'win32') continue;
      if (e.is_launcher === true) continue;
      if (typeof e.name !== 'string') continue;
      const norm = normalizeDetectableExe(e.name);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      exes.push(norm);
    }
    if (exes.length) out.push({ name, exes });
  }
  return out;
}

/** Fast lookup index built from `DetectableEntry[]`. */
export class DetectableIndex {
  private readonly byBare = new Map<string, string>();
  /** Multi-segment path suffixes bucketed by basename (`cs2.exe` → `[{ suffix, name }]`). */
  private readonly byPathBase = new Map<string, Array<{ suffix: string; name: string }>>();

  constructor(entries: readonly DetectableEntry[]) {
    for (const entry of entries) {
      for (const exe of entry.exes) {
        if (exe.includes('/')) {
          const base = exe.split('/').pop()!;
          let list = this.byPathBase.get(base);
          if (!list) {
            list = [];
            this.byPathBase.set(base, list);
          }
          list.push({ suffix: `/${exe}`, name: entry.name });
        } else if (!this.byBare.has(exe)) {
          this.byBare.set(exe, entry.name);
        }
      }
    }
    // Longest (most specific) path suffixes first
    for (const list of this.byPathBase.values()) {
      list.sort((a, b) => b.suffix.length - a.suffix.length);
    }
  }

  get size(): number {
    return this.byBare.size + this.byPathBase.size;
  }

  /** Matches a foreground executable path/name against Discord's detectable catalog. */
  match(exePath: string, exeName: string): { name: string } | null {
    const base = exeName.trim().toLowerCase();
    if (!base || NON_GAME_EXES.has(base)) return null;
    const normPath = exePath.trim().replace(/\\/g, '/').toLowerCase();
    const pathCandidates = this.byPathBase.get(base);
    if (pathCandidates && normPath) {
      const padded = normPath.startsWith('/') ? normPath : `/${normPath}`;
      for (const cand of pathCandidates) {
        if (padded.endsWith(cand.suffix)) return { name: cand.name };
      }
    }
    const bare = this.byBare.get(base);
    return bare ? { name: bare } : null;
  }
}

export interface DetectableCacheOptions {
  /** Cache file path (`~/.qed/discord-detectable.json`). */
  file: string;
  log?: (line: string) => void;
  now?: () => number;
  url?: string;
  ttlMs?: number;
  retryMs?: number;
  fetchJson?: (url: string, signal: AbortSignal) => Promise<unknown>;
}

async function defaultFetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export function detectableCachePath(settingsFile: string): string {
  return path.join(path.dirname(settingsFile), 'discord-detectable.json');
}

/**
 * Manages loading, indexing, and background refresh of Discord's detectable games list.
 * Does zero disk or network I/O until `start()` is explicitly called.
 */
export class DiscordDetectableCache {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly url: string;
  private readonly ttlMs: number;
  private readonly retryMs: number;
  private readonly fetchJson: (url: string, signal: AbortSignal) => Promise<unknown>;

  private index = new DetectableIndex([]);
  private fetchedAt = 0;
  private lastAttemptAt = 0;
  private loadedDisk = false;
  private started = false;
  private inflight: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: DetectableCacheOptions) {
    this.file = opts.file;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.url = opts.url ?? DISCORD_DETECTABLE_URL;
    this.ttlMs = opts.ttlMs ?? DETECTABLE_TTL_MS;
    this.retryMs = opts.retryMs ?? DETECTABLE_RETRY_MS;
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
  }

  /** Starts cache usage (loads disk snapshot and schedules refresh if stale). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.loadFromDisk();
    this.maybeRefresh();
    this.timer = setInterval(() => this.maybeRefresh(), Math.min(this.retryMs, 3600_000));
    this.timer.unref?.();
  }

  /** Stops timers and aborts any in-flight HTTP fetch. */
  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflight) {
      this.inflight.abort();
      this.inflight = null;
    }
  }

  /** Matches foreground executable against the cached index. */
  match(exePath: string, exeName: string): { name: string } | null {
    return this.index.match(exePath, exeName);
  }

  /** Current indexed entry count (diagnostics/tests). */
  get entryCount(): number {
    return this.index.size;
  }

  private loadFromDisk(): void {
    if (this.loadedDisk) return;
    this.loadedDisk = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<DetectableCacheFile>;
      if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
        const clean: DetectableEntry[] = [];
        for (const e of raw.entries) {
          if (e && typeof e.name === 'string' && Array.isArray(e.exes)) {
            const exes = e.exes.filter((x): x is string => typeof x === 'string' && !!x);
            if (exes.length) clean.push({ name: e.name, exes });
          }
        }
        this.index = new DetectableIndex(clean);
        this.fetchedAt = typeof raw.fetched_at === 'number' && Number.isFinite(raw.fetched_at) ? raw.fetched_at : 0;
      }
    } catch {
      /* cache absent or broken — will refresh in background */
    }
  }

  private maybeRefresh(): void {
    if (!this.started || this.inflight) return;
    const now = this.now();
    if (this.fetchedAt > 0 && now - this.fetchedAt < this.ttlMs) return;
    if (this.lastAttemptAt > 0 && now - this.lastAttemptAt < this.retryMs) return;
    void this.refresh();
  }

  /** Forces an immediate refresh (used internally and in tests). */
  async refresh(): Promise<boolean> {
    if (this.inflight) return false;
    this.lastAttemptAt = this.now();
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    timeout.unref?.();
    this.inflight = ac;
    try {
      const json = await this.fetchJson(this.url, ac.signal);
      if (!this.started && ac.signal.aborted) return false;
      const entries = parseDetectableCatalog(json);
      if (!entries.length) return false;
      this.index = new DetectableIndex(entries);
      this.fetchedAt = this.now();
      const payload: DetectableCacheFile = { version: 1, fetched_at: this.fetchedAt, entries };
      try {
        writeFileAtomic(this.file, JSON.stringify(payload));
      } catch (e) {
        this.log(`статус Discord: кэш списка игр не записан — ${(e as Error).message}`);
      }
      return true;
    } catch (e) {
      if (!ac.signal.aborted) {
        this.log(`статус Discord: список игр Discord не обновился — ${(e as Error).message}`);
      }
      return false;
    } finally {
      clearTimeout(timeout);
      if (this.inflight === ac) this.inflight = null;
    }
  }
}
