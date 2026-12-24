/**
 * Universal storage routing (`projects_dir`, `artifacts_dir` -> `reports/` & `scratch/`) and home-root/OS-system
 * write protection across Claude Code, Antigravity and Codex (T-376).
 *
 * Security & usability invariants:
 * - Service files and loose chats stay in `~/.qed/` and `~/.qed/chats` (D-2026-11-06-T200, D-2026-12-22-T350).
 * - User-facing agent reports and scratch files live in a visible folder outside `~/.qed/` (`~/qed-files` by default,
 *   fallback `~/qed-artifacts` if `~/qed-files/.qed/config.yaml` exists) with two lazy flat subfolders: `reports/`
 *   and `scratch/`. Neither folder is created eagerly.
 * - When `protect_home_root !== false` and `QED_ALLOW_HOME_WRITE !== '1'`, blocks writing non-dot files directly into
 *   the home root (`~`), creating new non-dot 1st-level folders in `~` (except `projects_dir` and `artifacts_dir`),
 *   writing into nonexistent 1st-level folders in `~`, and writing to filesystem roots or OS system folders.
 * - Always allows dotfiles/dot-folders in `~` (`.claude.json`, `.gitconfig`, `.ssh`, `.qed`, ...), existing subfolders
 *   (`cwd`, `Desktop`, `Downloads`, `Documents`, etc.), `projects_dir`, `artifacts_dir`, `os.tmpdir()`, cleanup moves
 *   out of `~`, and all reads.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BoardSettings } from './api.js';
import { CONFIG_FILE } from './schema.js';
import { QED_DIR } from './store.js';

export const QED_ALLOW_HOME_WRITE_ENV = 'QED_ALLOW_HOME_WRITE';
export const QED_OWNER_HOME_ENV = 'QED_OWNER_HOME';

export const DEFAULT_PROJECTS_CANDIDATES = ['Projects', 'VSCode', 'Code', 'dev', 'workspace', 'src'] as const;
export const DEFAULT_ARTIFACTS_DIR_NAME = 'qed-files';
export const FALLBACK_ARTIFACTS_DIR_NAME = 'qed-artifacts';
export const REPORTS_SUBDIR = 'reports';
export const SCRATCH_SUBDIR = 'scratch';

export const STORAGE_PATH_MAX = 260;

export type HomeGuardCode =
  | 'home-root-file'
  | 'home-top-dir-create'
  | 'home-nonexistent-top-dir'
  | 'system-dir'
  | 'drive-root';

export type HomeGuardResult =
  | { allow: true }
  | { allow: false; code: HomeGuardCode; target: string; reason: string };

export interface ResolvedStorageDirs {
  home: string;
  projectsDir: string;
  projectsSource: 'setting' | 'detected' | 'existing' | 'default';
  artifactsDir: string;
  artifactsSource: 'setting' | 'default' | 'fallback';
  reportsDir: string;
  scratchDir: string;
}

export interface ResolveStorageOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  qedHomeDir?: string;
  projectsFile?: string;
  recentFile?: string;
  /** Override known project roots instead of reading projects.json/recent.json (tests). */
  knownProjects?: readonly string[];
  tmpDir?: string;
  existsDir?: (dir: string) => boolean;
  existsFile?: (file: string) => boolean;
}

export interface HomeGuardContext {
  home: string;
  cwd?: string;
  projectsDir: string;
  artifactsDir: string;
  reportsDir: string;
  scratchDir: string;
  tmpDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsDir?: (dir: string) => boolean;
  isDirectoryCreate?: boolean;
  /** Set false in synthetic cross-platform tests to skip realpath lookups on the host filesystem. */
  checkRealpath?: boolean;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/|\\\?\?\\)/;

function pathLib(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function isCaseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

function normCase(p: string, platform: NodeJS.Platform): string {
  const lib = pathLib(platform);
  const resolved = lib.resolve(p);
  const parsed = lib.parse(resolved);
  const cleaned = resolved.length > parsed.root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isCaseInsensitive(platform) ? cleaned.toLowerCase() : cleaned;
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return normCase(a, platform) === normCase(b, platform);
}

function isSameOrInside(candidate: string, parent: string, platform: NodeJS.Platform): boolean {
  const a = normCase(candidate, platform);
  const b = normCase(parent, platform);
  if (a === b) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = b.endsWith(sep) ? b : b + sep;
  return a.startsWith(prefix);
}

function defaultExistsDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function defaultExistsFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function envLookup(env: NodeJS.ProcessEnv, key: string, ci: boolean): string | undefined {
  if (!ci) {
    const v = env[key];
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
  }
  const low = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === low && typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function looksLikeIsolatedAgyHome(candidate: string, qedHomeDir: string | undefined, platform: NodeJS.Platform): boolean {
  if (qedHomeDir) {
    const lib = pathLib(platform);
    if (
      isSameOrInside(candidate, lib.join(qedHomeDir, 'agy-main'), platform) ||
      isSameOrInside(candidate, lib.join(qedHomeDir, 'agy-sub'), platform) ||
      isSameOrInside(candidate, lib.join(qedHomeDir, 'agy-profile'), platform)
    ) {
      return true;
    }
  }
  const slash = candidate.replace(/\\/g, '/').toLowerCase();
  return /\/\.qed\/(?:agy-main(?:\/|$)|agy-sub\/|agy-profile(?:\/|$))/.test(slash) || /\/agy-main\/servers\/session-[a-z0-9]+/i.test(slash);
}

/**
 * Resolves the genuine user home directory even when Antigravity isolated `USERPROFILE` / `HOME`
 * to `<QED_HOME>/agy-main/servers/session-*` or `<QED_HOME>/agy-sub/<id>` (T-334, T-376).
 */
export function realUserHome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fallbackHome: string = os.homedir(),
): string {
  const lib = pathLib(platform);
  const ci = platform === 'win32';
  const rawQedHome = envLookup(env, 'QED_HOME', ci);
  const qedHomeDir = rawQedHome && lib.isAbsolute(rawQedHome) ? lib.resolve(rawQedHome) : undefined;
  const usable = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    if (!trimmed || !lib.isAbsolute(trimmed)) return undefined;
    const resolved = lib.resolve(trimmed);
    if (looksLikeIsolatedAgyHome(resolved, qedHomeDir, platform)) return undefined;
    return resolved;
  };

  const explicit = usable(envLookup(env, QED_OWNER_HOME_ENV, ci));
  if (explicit) return explicit;

  if (platform === 'win32') {
    const fromProfile = usable(envLookup(env, 'USERPROFILE', true));
    if (fromProfile) return fromProfile;
    const drive = envLookup(env, 'HOMEDRIVE', true);
    const homePath = envLookup(env, 'HOMEPATH', true);
    if (drive && homePath) {
      const combined = usable(`${drive}${homePath}`);
      if (combined) return combined;
    }
  } else {
    const fromHome = usable(envLookup(env, 'HOME', false));
    if (fromHome) return fromHome;
  }

  const fromFallback = usable(fallbackHome);
  if (fromFallback) return fromFallback;

  if (qedHomeDir && lib.basename(qedHomeDir).toLowerCase() === '.qed') {
    const parent = lib.dirname(qedHomeDir);
    if (parent !== qedHomeDir) return parent;
  }
  return lib.resolve(fallbackHome);
}

/** True when `v` is syntactically a valid configured storage directory path (`~/` or absolute). */
export function validStorageDirInput(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s || s.length > STORAGE_PATH_MAX) return false;
  if (CONTROL_CHAR_RE.test(s)) return false;
  if (UNC_OR_DEVICE_RE.test(s)) return false;
  if (s === '~') return false;
  if (/^~[\\/]/.test(s)) {
    const tail = s.slice(2).trim();
    if (!tail) return false;
    if (tail.includes(':')) return false;
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(s)) {
    const afterDrive = s.slice(2);
    if (afterDrive.includes(':')) return false;
    return true;
  }
  if (s.startsWith('/')) {
    return !s.includes(':');
  }
  return false;
}

/** Expands leading `~`, shell home variables (`$HOME`, `%USERPROFILE%`, `$env:USERPROFILE`), and Git Bash `/c/...` on Windows. */
export function expandUserPath(raw: string, home: string, platform: NodeJS.Platform = process.platform): string {
  const lib = pathLib(platform);
  let p = raw.trim();
  if (!p) return p;

  if (p === '~' || /^~[\\/]/.test(p)) {
    const rest = p.length > 2 ? p.slice(2) : '';
    return rest ? lib.resolve(home, rest) : lib.resolve(home);
  }
  const homeVar = /^(?:\$\{HOME\}|\$HOME|\$env:USERPROFILE|\$USERPROFILE|%USERPROFILE%)(?:([\\/])(.*))?$/i.exec(p);
  if (homeVar) {
    const rest = homeVar[2] ?? '';
    return rest ? lib.resolve(home, rest) : lib.resolve(home);
  }
  if (platform === 'win32') {
    const gitBash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
    if (gitBash) {
      return lib.resolve(`${gitBash[1].toUpperCase()}:\\`, (gitBash[2] ?? '').replace(/\//g, '\\'));
    }
  }
  return p;
}

/** System directories that must never be written to by agents or chosen as project/artifact roots. */
export function systemDirectories(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home?: string): string[] {
  const lib = pathLib(platform);
  if (platform === 'win32') {
    const ci = true;
    const winRoot = envLookup(env, 'SystemRoot', ci) ?? envLookup(env, 'windir', ci) ?? 'C:\\Windows';
    const drive = lib.parse(lib.resolve(winRoot)).root || 'C:\\';
    const list = [
      winRoot,
      envLookup(env, 'ProgramFiles', ci) ?? lib.join(drive, 'Program Files'),
      envLookup(env, 'ProgramFiles(x86)', ci) ?? lib.join(drive, 'Program Files (x86)'),
      envLookup(env, 'ProgramData', ci) ?? lib.join(drive, 'ProgramData'),
      lib.join(drive, 'System Volume Information'),
      lib.join(drive, 'Recovery'),
      lib.join(drive, '$Recycle.Bin'),
      lib.join(drive, 'Boot'),
      lib.join(drive, 'PerfLogs'),
    ];
    return [...new Set(list.map((d) => lib.resolve(d)))];
  }
  const posix = [
    '/etc',
    '/private/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/boot',
    '/dev',
    '/proc',
    '/sys',
    '/lib',
    '/lib64',
    '/var/db',
    '/private/var/db',
    '/var/log',
    '/private/var/log',
    '/var/run',
    '/private/var/run',
  ];
  if (platform === 'darwin') {
    posix.push('/System', '/Library', '/Applications', '/Cores');
  } else {
    posix.push('/System');
  }
  if (!home || normCase(home, platform) !== '/root') {
    posix.push('/root');
  }
  return posix;
}

/** Mirrors `notAProject` in `src/context/chatnotes.ts` for universal project-parent detection. */
export function isNonProjectDir(
  dir: string,
  opts: { home: string; tmpDir?: string; system?: readonly string[]; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv },
): boolean {
  const platform = opts.platform ?? process.platform;
  const lib = pathLib(platform);
  const abs = lib.resolve(dir);
  const parsed = lib.parse(abs);
  if (abs === parsed.root || lib.dirname(abs) === abs) return true;

  const exact = [
    opts.home,
    ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive', 'OneDrive/Desktop', 'OneDrive/Documents', 'Рабочий стол', 'Документы', 'Загрузки'].map((x) =>
      lib.join(opts.home, ...x.split('/')),
    ),
  ];
  if (exact.some((x) => samePath(x, abs, platform))) return true;

  const sys = opts.system ?? systemDirectories(opts.env ?? process.env, platform, opts.home);
  const tmpRelevant = opts.tmpDir && !isSameOrInside(opts.home, opts.tmpDir, platform) ? [opts.tmpDir] : [];
  const trees = [
    lib.join(opts.home, 'AppData'),
    lib.join(opts.home, '.claude'),
    lib.join(opts.home, '.qed'),
    lib.join(opts.home, '.codex'),
    lib.join(opts.home, '.gemini'),
    lib.join(opts.home, '.config'),
    ...tmpRelevant,
    ...sys,
  ];
  if (trees.some((t) => isSameOrInside(abs, t, platform))) return true;
  const parts = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean).map((p) => (isCaseInsensitive(platform) ? p.toLowerCase() : p));
  return parts.includes('node_modules') || parts.includes('.git');
}

function readKnownProjectRoots(projectsFile: string, recentFile: string, platform: NodeJS.Platform): { all: string[]; pinned: Set<string> } {
  const lib = pathLib(platform);
  const seen = new Set<string>();
  const all: string[] = [];
  const pinned = new Set<string>();
  const add = (raw: unknown, isPinned: boolean) => {
    if (typeof raw !== 'string') return;
    const t = raw.trim();
    if (!t || !lib.isAbsolute(t)) return;
    const abs = lib.resolve(t);
    const key = normCase(abs, platform);
    if (isPinned) pinned.add(key);
    if (seen.has(key)) return;
    seen.add(key);
    all.push(abs);
  };

  try {
    const parsed = JSON.parse(fs.readFileSync(projectsFile, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (Array.isArray(parsed.pinned)) {
        for (const p of parsed.pinned) add(p, true);
      }
      if (parsed.names && typeof parsed.names === 'object' && !Array.isArray(parsed.names)) {
        for (const k of Object.keys(parsed.names as Record<string, unknown>)) add(k, false);
      }
    }
  } catch {
    /* missing or unreadable projects.json */
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(recentFile, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (Array.isArray(parsed)) {
      for (const r of parsed) add(r, false);
    }
  } catch {
    /* missing or unreadable recent.json */
  }

  return { all, pinned };
}

/**
 * Resolves effective `projects_dir`, `artifacts_dir`, `reports/`, and `scratch/` lazily (never creates folders).
 */
export function resolveStorageDirs(
  settings?: Partial<Pick<BoardSettings, 'projects_dir' | 'artifacts_dir'>> | null,
  opts: ResolveStorageOptions = {},
): ResolvedStorageDirs {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const lib = pathLib(platform);
  const home = lib.resolve(opts.home ?? realUserHome(env, platform));
  const qedHomeDir = lib.resolve(opts.qedHomeDir ?? (env.QED_HOME?.trim() ? env.QED_HOME.trim() : lib.join(home, QED_DIR)));
  const tmpDir = opts.tmpDir ?? os.tmpdir();
  const existsDir = opts.existsDir ?? defaultExistsDir;
  const existsFile = opts.existsFile ?? defaultExistsFile;
  const sys = systemDirectories(env, platform, home);

  // 1. projects_dir
  let projectsDir: string | null = null;
  let projectsSource: ResolvedStorageDirs['projectsSource'] = 'default';

  const rawProj = settings?.projects_dir;
  if (validStorageDirInput(rawProj)) {
    const expanded = expandUserPath(rawProj, home, platform);
    if (lib.isAbsolute(expanded)) {
      projectsDir = lib.resolve(expanded);
      projectsSource = 'setting';
    }
  }

  if (!projectsDir) {
    const projectsFile = opts.projectsFile ?? lib.join(qedHomeDir, 'projects.json');
    const recentFile = opts.recentFile ?? lib.join(qedHomeDir, 'recent.json');
    const { all: knownList, pinned } = opts.knownProjects
      ? {
          all: [...new Set(opts.knownProjects.filter((p) => lib.isAbsolute(p)).map((p) => lib.resolve(p)))],
          pinned: new Set<string>(),
        }
      : readKnownProjectRoots(projectsFile, recentFile, platform);

    const parentCounts = new Map<string, { dir: string; count: number; pinnedCount: number; order: number }>();
    let order = 0;
    for (const proj of knownList) {
      if (isSameOrInside(proj, qedHomeDir, platform)) continue;
      if (isNonProjectDir(proj, { home, tmpDir, system: sys, platform, env })) continue;
      const parent = lib.dirname(proj);
      if (samePath(parent, home, platform)) continue;
      if (isSameOrInside(parent, qedHomeDir, platform)) continue;
      if (isNonProjectDir(parent, { home, tmpDir, system: sys, platform, env })) continue;
      if (!existsDir(parent)) continue;
      const key = normCase(parent, platform);
      const hit = parentCounts.get(key);
      const isPin = pinned.has(normCase(proj, platform)) ? 1 : 0;
      if (hit) {
        hit.count++;
        hit.pinnedCount += isPin;
      } else {
        parentCounts.set(key, { dir: parent, count: 1, pinnedCount: isPin, order: order++ });
      }
    }

    const candidates = [...parentCounts.values()].filter((c) => c.count >= 2);
    if (candidates.length) {
      const preferredOrder = (dir: string): number => {
        const idx = DEFAULT_PROJECTS_CANDIDATES.findIndex((name) => samePath(dir, lib.join(home, name), platform));
        return idx >= 0 ? idx : DEFAULT_PROJECTS_CANDIDATES.length;
      };
      candidates.sort(
        (a, b) =>
          b.count - a.count ||
          preferredOrder(a.dir) - preferredOrder(b.dir) ||
          b.pinnedCount - a.pinnedCount ||
          a.order - b.order,
      );
      projectsDir = candidates[0].dir;
      projectsSource = 'detected';
    }
  }

  if (!projectsDir) {
    for (const name of DEFAULT_PROJECTS_CANDIDATES) {
      const candidate = lib.join(home, name);
      if (existsDir(candidate)) {
        projectsDir = candidate;
        projectsSource = 'existing';
        break;
      }
    }
  }

  if (!projectsDir) {
    projectsDir = lib.join(home, DEFAULT_PROJECTS_CANDIDATES[0]);
    projectsSource = 'default';
  }

  // 2. artifacts_dir
  let artifactsDir: string | null = null;
  let artifactsSource: ResolvedStorageDirs['artifactsSource'] = 'default';

  const rawArt = settings?.artifacts_dir;
  if (validStorageDirInput(rawArt)) {
    const expanded = expandUserPath(rawArt, home, platform);
    if (lib.isAbsolute(expanded)) {
      artifactsDir = lib.resolve(expanded);
      artifactsSource = 'setting';
    }
  }

  if (!artifactsDir) {
    const primary = lib.join(home, DEFAULT_ARTIFACTS_DIR_NAME);
    if (existsFile(lib.join(primary, QED_DIR, CONFIG_FILE))) {
      artifactsDir = lib.join(home, FALLBACK_ARTIFACTS_DIR_NAME);
      artifactsSource = 'fallback';
    } else {
      artifactsDir = primary;
      artifactsSource = 'default';
    }
  }

  return {
    home,
    projectsDir,
    projectsSource,
    artifactsDir,
    artifactsSource,
    reportsDir: lib.join(artifactsDir, REPORTS_SUBDIR),
    scratchDir: lib.join(artifactsDir, SCRATCH_SUBDIR),
  };
}

/** Validates a user-configured `projects_dir` or `artifacts_dir` against unsafe roots and QED internals. */
export function storageDirProblem(
  raw: string,
  kind: 'projects' | 'artifacts',
  opts: { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; qedHomeDir?: string; existsFile?: (f: string) => boolean } = {},
): string | null {
  const label = kind === 'projects' ? 'папка проектов' : 'папка отчётов и черновиков';
  if (!validStorageDirInput(raw)) {
    return `${label}: укажи полный путь или путь от ~/ (например, ~/Projects), без сетевых путей и управляющих символов`;
  }
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const lib = pathLib(platform);
  const home = lib.resolve(opts.home ?? realUserHome(env, platform));
  const qedHomeDir = lib.resolve(opts.qedHomeDir ?? (env.QED_HOME?.trim() ? env.QED_HOME.trim() : lib.join(home, QED_DIR)));
  const expanded = lib.resolve(expandUserPath(raw, home, platform));
  const parsed = lib.parse(expanded);
  if (expanded === parsed.root || lib.dirname(expanded) === expanded) {
    return `${label}: нельзя выбрать корень диска — укажи подпапку`;
  }
  if (samePath(expanded, home, platform)) {
    return `${label}: нельзя выбрать сам корень домашней папки ~ — укажи подпапку`;
  }
  if (isSameOrInside(expanded, qedHomeDir, platform)) {
    return `${label}: папка должна быть вне ~/.qed (служебные файлы QED защищены от вложений)`;
  }
  const sys = systemDirectories(env, platform, home);
  if (sys.some((s) => isSameOrInside(expanded, s, platform))) {
    return `${label}: нельзя выбрать системную папку ОС`;
  }
  const existsFile = opts.existsFile ?? defaultExistsFile;
  if (kind === 'artifacts' && existsFile(lib.join(expanded, QED_DIR, CONFIG_FILE))) {
    return `${label}: в этой папке уже лежит проект QED (.qed/config.yaml) — выбери отдельную папку`;
  }
  return null;
}

/** True when home-root/system write protection is active (default on; disabled via setting or QED_ALLOW_HOME_WRITE=1). */
export function isHomeGuardEnabled(
  settings?: Partial<Pick<BoardSettings, 'protect_home_root'>> | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env[QED_ALLOW_HOME_WRITE_ENV] === '1') return false;
  return settings?.protect_home_root !== false;
}

/** Builds a `HomeGuardContext` directly from board settings + env. */
export function buildHomeGuardContext(
  settings?: Partial<Pick<BoardSettings, 'projects_dir' | 'artifacts_dir'>> | null,
  opts: ResolveStorageOptions & { cwd?: string; checkRealpath?: boolean } = {},
): HomeGuardContext {
  const dirs = resolveStorageDirs(settings, opts);
  return {
    home: dirs.home,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    projectsDir: dirs.projectsDir,
    artifactsDir: dirs.artifactsDir,
    reportsDir: dirs.reportsDir,
    scratchDir: dirs.scratchDir,
    tmpDir: opts.tmpDir ?? os.tmpdir(),
    platform: opts.platform ?? process.platform,
    env: opts.env ?? process.env,
    existsDir: opts.existsDir,
    checkRealpath: opts.checkRealpath,
  };
}

/** Formats a clear, actionable Russian denial message naming exact allowed destinations (no `claimsDone` words). */
export function formatHomeGuardDenial(code: HomeGuardCode, target: string, ctx: Pick<HomeGuardContext, 'home' | 'reportsDir' | 'scratchDir' | 'projectsDir' | 'platform'>): string {
  const platform = ctx.platform ?? process.platform;
  const lib = pathLib(platform);
  const desktop = lib.join(ctx.home, 'Desktop');
  const downloads = lib.join(ctx.home, 'Downloads');
  const headline =
    code === 'home-root-file'
      ? `Запись файла напрямую в корень домашней папки запрещена политикой QED (${target}).`
      : code === 'home-top-dir-create'
        ? `Создание новой папки верхнего уровня в домашней папке запрещено политикой QED (${target}).`
        : code === 'home-nonexistent-top-dir'
          ? `Запись в несуществующую папку верхнего уровня в домашней папке запрещена политикой QED (${target}).`
          : code === 'drive-root'
            ? `Запись напрямую в корень диска запрещена политикой QED (${target}).`
            : `Запись в системную папку ОС запрещена политикой QED (${target}).`;
  return [
    headline,
    `Куда сохранять вместо этого:`,
    `- Отчёты, сводки и handoff: ${ctx.reportsDir} (плоско YYYY-MM-DD_<тема>.<ext>)`,
    `- Черновики, скрипты, скриншоты и файлы для вложения: ${ctx.scratchDir}`,
    `- Новые проекты: ${ctx.projectsDir}`,
    `- По явной просьбе на этот ПК: ${desktop} или ${downloads}`,
    `Файлы проекта пиши в рабочую папку проекта; скрытые dot-файлы настроек в ~ (например ~/.gitconfig) разрешены.`,
  ].join('\n');
}

function deepestRealPath(abs: string): string | null {
  let cur = path.resolve(abs);
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

function isNullDevice(raw: string, platform: NodeJS.Platform): boolean {
  const s = raw.trim().toLowerCase();
  if (s === '/dev/null' || s === '/dev/stdout' || s === '/dev/stderr' || s === '$null' || s === 'nul' || s === 'null') return true;
  if (platform === 'win32' && /^(?:\\\\\.\\)?(?:nul|con)$/i.test(s)) return true;
  return false;
}

function evaluateResolvedPath(abs: string, ctx: HomeGuardContext): HomeGuardResult {
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const lib = pathLib(platform);
  const home = lib.resolve(ctx.home);
  const projectsDir = lib.resolve(ctx.projectsDir);
  const artifactsDir = lib.resolve(ctx.artifactsDir);
  const tmpCandidates = [
    ctx.tmpDir,
    env.TEMP,
    env.TMP,
    env.TMPDIR,
    ...(platform !== 'win32' ? ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'] : []),
  ].filter((x): x is string => typeof x === 'string' && !!x.trim() && lib.isAbsolute(x.trim()) && !isSameOrInside(home, x.trim(), platform));

  // Always allow temp directories (skipping any temp root that is an ancestor of `home`, e.g. isolated test homes under os.tmpdir())
  if (tmpCandidates.some((t) => isSameOrInside(abs, t, platform))) {
    return { allow: true };
  }

  // Always allow configured/auto-detected projects_dir and artifacts_dir (even when lazy / not created yet)
  if (isSameOrInside(abs, projectsDir, platform) || isSameOrInside(abs, artifactsDir, platform)) {
    return { allow: true };
  }

  const parsed = lib.parse(abs);

  // 1. OS system directories
  const sysDirs = systemDirectories(env, platform, home);
  if (sysDirs.some((s) => isSameOrInside(abs, s, platform))) {
    return { allow: false, code: 'system-dir', target: abs, reason: formatHomeGuardDenial('system-dir', abs, ctx) };
  }

  // 2. Filesystem root itself or direct child of drive/fs root (e.g. C:\junk.txt, /junk.txt, C:\NewRandomDir)
  //    or direct child of /Users, /home, C:\Users outside home
  const parent = lib.dirname(abs);
  if (abs === parsed.root) {
    return { allow: false, code: 'drive-root', target: abs, reason: formatHomeGuardDenial('drive-root', abs, ctx) };
  }
  const existsDir = ctx.existsDir ?? defaultExistsDir;
  if (parent === parsed.root) {
    // Allow no-op mkdir on an existing top-level directory (e.g. mkdir -p /tmp or existing D:\Work), block new files/dirs in root
    if (ctx.isDirectoryCreate && existsDir(abs)) return { allow: true };
    return { allow: false, code: 'drive-root', target: abs, reason: formatHomeGuardDenial('drive-root', abs, ctx) };
  }
  const usersContainer = lib.dirname(home);
  if (usersContainer !== parsed.root && samePath(parent, usersContainer, platform) && !samePath(abs, home, platform)) {
    if (ctx.isDirectoryCreate && existsDir(abs)) return { allow: true };
    return { allow: false, code: 'system-dir', target: abs, reason: formatHomeGuardDenial('system-dir', abs, ctx) };
  }

  // 3. Inside user home directory (~)
  if (isSameOrInside(abs, home, platform)) {
    const rel = lib.relative(home, abs);
    const segs = rel.split(/[\\/]+/).filter(Boolean);

    // Targeting ~ itself
    if (segs.length === 0) {
      if (ctx.isDirectoryCreate) return { allow: true };
      return { allow: false, code: 'home-root-file', target: abs, reason: formatHomeGuardDenial('home-root-file', abs, ctx) };
    }

    // Always allow dotfiles and dot-directories in ~ (.claude.json, .gitconfig, .ssh, .qed, ...)
    if (segs[0].startsWith('.')) {
      return { allow: true };
    }

    // Direct child of ~ (1st level, non-dot, and not projectsDir / artifactsDir which passed above)
    if (segs.length === 1) {
      if (ctx.isDirectoryCreate) {
        if (existsDir(abs)) return { allow: true };
        return { allow: false, code: 'home-top-dir-create', target: abs, reason: formatHomeGuardDenial('home-top-dir-create', abs, ctx) };
      }
      return { allow: false, code: 'home-root-file', target: abs, reason: formatHomeGuardDenial('home-root-file', abs, ctx) };
    }

    // Nested inside a 1st-level non-dot folder under ~: allow ONLY if that 1st-level folder already exists
    // (covers cwd projects, Desktop, Downloads, Documents, AppData, Library, etc.)
    const firstDir = lib.join(home, segs[0]);
    if (existsDir(firstDir)) {
      return { allow: true };
    }
    return {
      allow: false,
      code: 'home-nonexistent-top-dir',
      target: abs,
      reason: formatHomeGuardDenial('home-nonexistent-top-dir', abs, ctx),
    };
  }

  // Outside home and outside system/drive-root -> allowed (e.g. D:\Work\repo\file.ts)
  return { allow: true };
}

/** Checks a single write/create/move destination path against home-root and OS-system protection. */
export function checkWritePath(rawPath: string, ctx: HomeGuardContext): HomeGuardResult {
  if (typeof rawPath !== 'string') return { allow: true };
  const trimmed = rawPath.trim();
  if (!trimmed) return { allow: true };
  const platform = ctx.platform ?? process.platform;
  if (isNullDevice(trimmed, platform)) return { allow: true };
  // Ignore URLs and unexpanded dynamic shell expressions that aren't home variables
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(trimmed)) return { allow: true };

  const lib = pathLib(platform);
  const home = lib.resolve(ctx.home);
  const expanded = expandUserPath(trimmed, home, platform);
  if (!expanded) return { allow: true };

  // Unresolved shell variables (e.g. $OUT_FILE, %TEMP%\foo) — expand %TEMP%/%TMP% if present, otherwise skip unknown vars
  if (/^(?:\$env:(?:TEMP|TMP)|%(?:TEMP|TMP)%|\$TMPDIR)[\\/]/i.test(expanded)) {
    return { allow: true };
  }
  if (/^\$[A-Za-z_{]|^%[^%\s]+%/.test(expanded)) {
    return { allow: true };
  }

  let abs: string;
  if (lib.isAbsolute(expanded)) {
    abs = lib.resolve(expanded);
  } else if (ctx.cwd && lib.isAbsolute(ctx.cwd)) {
    abs = lib.resolve(ctx.cwd, expanded);
  } else {
    return { allow: true };
  }

  const lexical = evaluateResolvedPath(abs, ctx);
  if (!lexical.allow) return lexical;

  // Catch symlinks pointing into forbidden locations (only when running against real host filesystem)
  if (ctx.checkRealpath !== false && platform === process.platform && !ctx.existsDir) {
    const real = deepestRealPath(abs);
    if (real && !samePath(real, abs, platform)) {
      const realCheck = evaluateResolvedPath(real, ctx);
      if (!realCheck.allow) return realCheck;
    }
  }
  return { allow: true };
}

/** Checks only OS system / drive-root protection (used for deletions so cleaning up stray files in `~` stays allowed). */
function checkSystemDeletePath(rawPath: string, ctx: HomeGuardContext): HomeGuardResult {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return { allow: true };
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  const lib = pathLib(platform);
  const home = lib.resolve(ctx.home);
  const expanded = expandUserPath(rawPath, home, platform);
  let abs: string;
  if (lib.isAbsolute(expanded)) abs = lib.resolve(expanded);
  else if (ctx.cwd && lib.isAbsolute(ctx.cwd)) abs = lib.resolve(ctx.cwd, expanded);
  else return { allow: true };

  const parsed = lib.parse(abs);
  if (abs === parsed.root) {
    return { allow: false, code: 'drive-root', target: abs, reason: formatHomeGuardDenial('drive-root', abs, ctx) };
  }
  const sys = systemDirectories(env, platform, home);
  if (sys.some((s) => isSameOrInside(abs, s, platform))) {
    return { allow: false, code: 'system-dir', target: abs, reason: formatHomeGuardDenial('system-dir', abs, ctx) };
  }
  return { allow: true };
}

// ---------- shell command write extraction -----------------------------------------------------------------

interface ShellToken {
  text: string;
  quoted: boolean;
}

interface ShellSegment {
  tokens: ShellToken[];
  redirects: string[];
  raw: string;
}

/** Removes heredoc body lines (`<<EOF ... EOF` or PowerShell `@' ... '@` / `@" ... "@`) so payload text isn't misparsed as shell commands. */
function stripHeredocBodies(script: string): string {
  const lines = script.split(/\r?\n/);
  const out: string[] = [];
  let endMarker: string | null = null;
  let psHereEnd: string | null = null;

  for (const line of lines) {
    if (endMarker !== null) {
      if (line.trim() === endMarker) endMarker = null;
      continue;
    }
    if (psHereEnd !== null) {
      if (line.trimStart().startsWith(psHereEnd)) psHereEnd = null;
      continue;
    }
    out.push(line);
    const hd = /<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/.exec(line);
    if (hd) {
      endMarker = hd[1] ?? hd[2] ?? hd[3] ?? null;
      continue;
    }
    if (/@'\s*$/.test(line)) {
      psHereEnd = "'@";
    } else if (/@"\s*$/.test(line)) {
      psHereEnd = '"@';
    }
  }
  return out.join('\n');
}

function shellBaseName(raw: string): string {
  const clean = raw.trim().replace(/^["']|["']$/g, '');
  const parts = clean.split(/[/\\]/);
  return (parts[parts.length - 1] ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

/** Unwraps one outermost shell invocation (`powershell -Command "..."`, `cmd /c ...`, `bash -lc ...`) when present. */
function unwrapOuterShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const tokens: string[] = [];
  let cur = '';
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && trimmed[i + 1] === '"') {
        cur += '"';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        tokens.push(cur);
        cur = '';
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) tokens.push(cur);
  if (tokens.length < 3) return trimmed;
  const base = shellBaseName(tokens[0]);
  if (base === 'powershell' || base === 'pwsh') {
    for (let i = 1; i < tokens.length - 1; i++) {
      const f = tokens[i].toLowerCase();
      if (f === '-command' || f === '-c') return tokens.slice(i + 1).join(' ');
    }
  } else if (base === 'cmd') {
    for (let i = 1; i < tokens.length - 1; i++) {
      if (tokens[i].toLowerCase() === '/c') return tokens.slice(i + 1).join(' ');
    }
  } else if (base === 'bash' || base === 'sh' || base === 'zsh' || base === 'dash') {
    for (let i = 1; i < tokens.length - 1; i++) {
      if (/^-[a-z]*c[a-z]*$/.test(tokens[i])) return tokens.slice(i + 1).join(' ');
    }
  }
  return trimmed;
}

/** Splits a shell command into segments while extracting unquoted file output redirections (`>`, `>>`, `>|`, `1>`, `&>`, `*>`). */
function parseShellSegments(script: string): ShellSegment[] {
  const clean = stripHeredocBodies(script);
  const segments: ShellSegment[] = [];
  let tokens: ShellToken[] = [];
  let redirects: string[] = [];
  let cur = '';
  let has = false;
  let wasQuoted = false;
  let quote: "'" | '"' | null = null;
  let expectRedirectTarget = false;
  let segStart = 0;

  const flushToken = () => {
    if (!has) return;
    if (expectRedirectTarget) {
      redirects.push(cur);
      expectRedirectTarget = false;
    } else {
      tokens.push({ text: cur, quoted: wasQuoted });
    }
    cur = '';
    has = false;
    wasQuoted = false;
  };

  const flushSegment = (endIdx: number) => {
    flushToken();
    expectRedirectTarget = false;
    if (tokens.length || redirects.length) {
      segments.push({ tokens, redirects, raw: clean.slice(segStart, endIdx) });
      tokens = [];
      redirects = [];
    }
    segStart = endIdx + 1;
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1] ?? '';

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next === '"') {
        cur += '"';
        i++;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    // Comment to end of line
    if (ch === '#' && !has && (i === 0 || /\s/.test(clean[i - 1] ?? ''))) {
      while (i < clean.length && clean[i] !== '\n') i++;
      flushSegment(i);
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
      wasQuoted = true;
      continue;
    }

    if (ch === ';' || ch === '\n' || ch === '\r') {
      flushSegment(i);
      continue;
    }
    if (ch === '|') {
      if (next === '|') {
        flushSegment(i);
        i++;
        segStart = i + 1;
      } else {
        flushSegment(i);
      }
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        flushSegment(i);
        i++;
        segStart = i + 1;
        continue;
      }
      if (next === '>') {
        flushToken();
        i += clean[i + 2] === '>' ? 2 : 1;
        expectRedirectTarget = true;
        continue;
      }
    }

    // Output redirections: `>`, `>>`, `>|`, `1>`, `1>>`, `2>`, `*>`
    if (ch === '>') {
      // Ignore `2>&1`, `>&2`, `>&1`
      if (next === '&') {
        flushToken();
        i += 2;
        continue;
      }
      // Check fd prefix attached as sole current token (`1`, `2`, `*`)
      let isStderr = false;
      if (has && !wasQuoted && (cur === '1' || cur === '2' || cur === '*')) {
        isStderr = cur === '2';
        cur = '';
        has = false;
      } else {
        flushToken();
      }
      if (next === '>' || next === '|') i++;
      // If stderr redirect to &1 / /dev/null / $null / nul, skip
      const ahead = clean.slice(i + 1).trimStart();
      if (isStderr && /^(?:&1|\$null|\/dev\/null|nul)(?=$|[\s;|&])/i.test(ahead)) {
        continue;
      }
      expectRedirectTarget = true;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    cur += ch;
    has = true;
  }
  flushSegment(clean.length);
  return segments;
}

function flagValue(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  const lowSet = new Set(names.map((n) => n.toLowerCase()));
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const low = a.toLowerCase();
    if (lowSet.has(low) && i + 1 < args.length) {
      out.push(args[++i]);
      continue;
    }
    for (const n of lowSet) {
      if (low.startsWith(`${n}=`) || low.startsWith(`${n}:`)) {
        const val = a.slice(n.length + 1);
        if (val) out.push(val);
        break;
      }
    }
  }
  return out;
}

function positionalArgs(args: readonly string[], flagsWithVal: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!afterDashDash && a === '--') {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && a.startsWith('-') && a.length > 1) {
      const low = a.toLowerCase();
      if (flagsWithVal.has(low)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** Extracts literal target paths from inline Python / Node / .NET file-write snippets inside a shell command. */
function extractInlineScriptWrites(raw: string): Array<{ target: string; isDir?: boolean }> {
  const out: Array<{ target: string; isDir?: boolean }> = [];
  const patterns: Array<{ re: RegExp; isDir?: boolean }> = [
    // Node fs write/append/mkdir/copy/rename
    { re: /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream)\s*\(\s*(['"`])([^'"`]+)\1/g },
    { re: /\b(?:mkdirSync|mkdir)\s*\(\s*(['"`])([^'"`]+)\1/g, isDir: true },
    { re: /\b(?:copyFileSync|copyFile|renameSync|rename)\s*\(\s*[^,]+,\s*(['"`])([^'"`]+)\1/g },
    // PowerShell .NET [IO.File]::WriteAllText / WriteAllBytes / WriteAllLines
    { re: /::(?:WriteAllText|WriteAllBytes|WriteAllLines|AppendAllText|AppendAllLines|Create)\s*\(\s*(['"])([^'"]+)\1/gi },
    { re: /::CreateDirectory\s*\(\s*(['"])([^'"]+)\1/gi, isDir: true },
    // Python open(path, 'w'|'a'|'x'|'wb'|'ab'|'xb'|'w+'|...)
    { re: /\bopen\s*\(\s*[rRuU]?(['"])([^'"]+)\1\s*,\s*(['"])[wax][bt+]*\3/g },
    // Python Path('...').write_text / write_bytes / touch / mkdir
    { re: /\bPath\s*\(\s*[rRuU]?(['"])([^'"]+)\1\s*\)\s*\.(?:write_text|write_bytes|touch)\s*\(/g },
    { re: /\bPath\s*\(\s*[rRuU]?(['"])([^'"]+)\1\s*\)\s*\.mkdir\s*\(/g, isDir: true },
    // Python os.makedirs / os.mkdir
    { re: /\bos\.(?:makedirs|mkdir)\s*\(\s*[rRuU]?(['"])([^'"]+)\1/g, isDir: true },
    // Python shutil.copy / copy2 / move
    { re: /\bshutil\.(?:copy|copy2|copyfile|move)\s*\(\s*[^,]+,\s*[rRuU]?(['"])([^'"]+)\1/g },
  ];
  for (const { re, isDir } of patterns) {
    for (const m of raw.matchAll(re)) {
      const target = m[2]?.trim();
      if (target) out.push({ target, ...(isDir ? { isDir: true } : {}) });
    }
  }
  return out;
}

/**
 * Inspects a shell command (Bash, sh, cmd, PowerShell) for writes to home root, new 1st-level home folders,
 * nonexistent 1st-level home folders, filesystem roots, or OS system folders.
 */
export function checkShellWriteCommand(command: string, ctx: HomeGuardContext): HomeGuardResult {
  if (typeof command !== 'string' || !command.trim()) return { allow: true };
  const platform = ctx.platform ?? process.platform;
  const lib = pathLib(platform);
  const home = lib.resolve(ctx.home);
  const unwrapped = unwrapOuterShellCommand(command);
  const segments = parseShellSegments(unwrapped);

  let effectiveCwd = ctx.cwd;
  const check = (target: string, isDirectoryCreate = false): HomeGuardResult =>
    checkWritePath(target, { ...ctx, cwd: effectiveCwd, isDirectoryCreate });

  for (const seg of segments) {
    // 1. Check all explicit output redirections (`>`, `>>`, `1>`, `&>`, `*>`)
    for (const redir of seg.redirects) {
      const v = check(redir, false);
      if (!v.allow) return v;
    }

    const words = seg.tokens.map((t) => t.text);
    let idx = 0;
    while (idx < words.length && /^[A-Za-z_]\w*=/.test(words[idx])) idx++;
    if (idx >= words.length) continue;

    // Strip PowerShell call operator `&`
    if (words[idx] === '&' && idx + 1 < words.length) idx++;

    const cmd = shellBaseName(words[idx]);
    const args = words.slice(idx + 1);

    // Track directory changes across segments (`cd ~ && touch junk.txt`)
    if (cmd === 'cd' || cmd === 'set-location' || cmd === 'sl' || cmd === 'pushd' || cmd === 'push-location') {
      const dest = flagValue(args, ['-path', '-literalpath'])[0] ?? positionalArgs(args)[0];
      if (!dest) {
        effectiveCwd = home;
      } else if (dest !== '-') {
        const exp = expandUserPath(dest, home, platform);
        effectiveCwd = lib.isAbsolute(exp) ? lib.resolve(exp) : effectiveCwd ? lib.resolve(effectiveCwd, exp) : exp;
      }
      continue;
    }

    // Inline script write calls inside python/node/powershell
    if (cmd === 'python' || cmd === 'python3' || cmd === 'py' || cmd === 'node' || cmd === 'pwsh' || cmd === 'powershell') {
      for (const hit of extractInlineScriptWrites(seg.raw)) {
        const v = check(hit.target, hit.isDir === true);
        if (!v.allow) return v;
      }
      continue;
    }
    // Direct PowerShell .NET static calls like `[System.IO.File]::WriteAllText(...)`
    if (seg.raw.includes('::')) {
      for (const hit of extractInlineScriptWrites(seg.raw)) {
        const v = check(hit.target, hit.isDir === true);
        if (!v.allow) return v;
      }
    }

    // tee [-a] <file...>
    if (cmd === 'tee' || cmd === 'tee-object') {
      const targets = [
        ...flagValue(args, ['-filepath', '-literalpath']),
        ...positionalArgs(args, new Set(['-filepath', '-literalpath', '-encoding', '-variable'])),
      ].filter((t) => t !== '-');
      for (const t of targets) {
        const v = check(t, false);
        if (!v.allow) return v;
      }
      continue;
    }

    // mkdir / md
    if (cmd === 'mkdir' || cmd === 'md') {
      const dirs = positionalArgs(args, new Set(['-m', '--mode', '-z']));
      for (const d of dirs) {
        const v = check(d, true);
        if (!v.allow) return v;
      }
      continue;
    }

    // PowerShell New-Item / ni
    if (cmd === 'new-item' || cmd === 'ni') {
      const itemType = (flagValue(args, ['-itemtype', '-type'])[0] ?? '').toLowerCase();
      const isDir = itemType === 'directory' || itemType === 'dir' || itemType === 'd';
      const paths = flagValue(args, ['-path', '-literalpath']);
      const name = flagValue(args, ['-name'])[0];
      const pos = positionalArgs(args, new Set(['-path', '-literalpath', '-name', '-itemtype', '-type', '-value', '-credential']));
      const bases = paths.length ? paths : pos;
      if (bases.length) {
        for (const base of bases) {
          const target = name ? lib.join(base, name) : base;
          const v = check(target, isDir);
          if (!v.allow) return v;
        }
      } else if (name) {
        const v = check(name, isDir);
        if (!v.allow) return v;
      }
      continue;
    }

    // touch
    if (cmd === 'touch') {
      const files = positionalArgs(args, new Set(['-d', '--date', '-r', '--reference', '-t']));
      for (const f of files) {
        const v = check(f, false);
        if (!v.allow) return v;
      }
      continue;
    }

    // PowerShell Set-Content / Add-Content / Out-File
    if (cmd === 'set-content' || cmd === 'sc' || cmd === 'add-content' || cmd === 'ac' || cmd === 'out-file') {
      const valFlags = new Set(['-path', '-literalpath', '-filepath', '-value', '-encoding', '-delimiter', '-stream', '-width', '-inputobject']);
      const explicit = flagValue(args, ['-path', '-literalpath', '-filepath']);
      const targets = explicit.length ? explicit : positionalArgs(args, valFlags).slice(0, 1);
      for (const t of targets) {
        const v = check(t, false);
        if (!v.allow) return v;
      }
      continue;
    }

    // cp / mv / copy / move / Copy-Item / Move-Item
    if (cmd === 'cp' || cmd === 'mv' || cmd === 'copy' || cmd === 'move' || cmd === 'copy-item' || cmd === 'cpi' || cmd === 'move-item' || cmd === 'mi') {
      const valFlags = new Set(['-t', '--target-directory', '-s', '--suffix', '-destination', '-path', '-literalpath', '-filter', '-include', '-exclude']);
      const targetDir = flagValue(args, ['-t', '--target-directory', '-destination'])[0];
      const pos = positionalArgs(args, valFlags);
      const dest = targetDir ?? (pos.length >= 2 ? pos[pos.length - 1] : undefined);
      const sources = targetDir ? [...flagValue(args, ['-path', '-literalpath']), ...pos] : pos.slice(0, -1);
      if (dest) {
        const expDest = expandUserPath(dest, home, platform);
        const resolvedDest = lib.isAbsolute(expDest) ? lib.resolve(expDest) : effectiveCwd ? lib.resolve(effectiveCwd, expDest) : expDest;
        // If copying/moving into `~` directly (e.g. `mv a.txt ~`), inspect `~/basename(src)`
        if (samePath(resolvedDest, home, platform) && sources.length) {
          for (const s of sources) {
            const base = lib.basename(s.replace(/[\\/]+$/, ''));
            if (!base) continue;
            const v = check(lib.join(home, base), false);
            if (!v.allow) return v;
          }
        } else {
          const v = check(dest, false);
          if (!v.allow) return v;
        }
      }
      continue;
    }

    // Rename-Item / ren / rni
    if (cmd === 'rename-item' || cmd === 'rni' || cmd === 'ren') {
      const valFlags = new Set(['-path', '-literalpath', '-newname']);
      const src = flagValue(args, ['-path', '-literalpath'])[0] ?? positionalArgs(args, valFlags)[0];
      const newName = flagValue(args, ['-newname'])[0] ?? positionalArgs(args, valFlags)[1];
      if (src && newName) {
        const expSrc = expandUserPath(src, home, platform);
        const absSrc = lib.isAbsolute(expSrc) ? lib.resolve(expSrc) : effectiveCwd ? lib.resolve(effectiveCwd, expSrc) : expSrc;
        const target = lib.join(lib.dirname(absSrc), newName);
        const v = check(target, false);
        if (!v.allow) return v;
      }
      continue;
    }

    // curl / wget / Invoke-WebRequest / Invoke-RestMethod
    if (cmd === 'curl' || cmd === 'wget' || cmd === 'invoke-webrequest' || cmd === 'iwr' || cmd === 'invoke-restmethod' || cmd === 'irm') {
      const outs = flagValue(args, ['-o', '--output', '--output-document', '-outfile']);
      for (const o of outs) {
        const v = check(o, false);
        if (!v.allow) return v;
      }
      const dirPrefix = flagValue(args, ['-p', '--directory-prefix']);
      for (const d of dirPrefix) {
        const v = check(d, true);
        if (!v.allow) return v;
      }
      // `curl -O <url>` writes into effectiveCwd
      if (cmd === 'curl' && args.includes('-O') && effectiveCwd && samePath(effectiveCwd, home, platform)) {
        const urlArg = positionalArgs(args, new Set(['-x', '--request', '-h', '--header', '-d', '--data', '-u', '--user', '-a', '--user-agent']))[0] ?? 'download';
        const base = urlArg.split('/').pop()?.split('?')[0] || 'download';
        const v = check(lib.join(home, base), false);
        if (!v.allow) return v;
      }
      continue;
    }

    // tar / unzip / Expand-Archive / Compress-Archive
    if (cmd === 'tar') {
      const hasExtract = args.some((a) => /^-[a-z]*x/i.test(a) || a === '--extract' || a === '--get');
      const hasCreate = args.some((a) => /^-[a-z]*c/i.test(a) || a === '--create');
      if (hasExtract) {
        for (const d of flagValue(args, ['-c', '--directory'])) {
          const v = check(d, true);
          if (!v.allow) return v;
        }
      }
      if (hasCreate) {
        for (const f of flagValue(args, ['-f', '--file'])) {
          const v = check(f, false);
          if (!v.allow) return v;
        }
      }
      continue;
    }
    if (cmd === 'unzip') {
      for (const d of flagValue(args, ['-d'])) {
        const v = check(d, true);
        if (!v.allow) return v;
      }
      continue;
    }
    if (cmd === 'expand-archive' || cmd === 'compress-archive') {
      for (const d of flagValue(args, ['-destinationpath'])) {
        const v = check(d, cmd === 'expand-archive');
        if (!v.allow) return v;
      }
      continue;
    }

    // git clone <url> [dir]
    if (cmd === 'git') {
      const subIdx = args.findIndex((a) => !a.startsWith('-'));
      if (subIdx >= 0 && args[subIdx].toLowerCase() === 'clone') {
        const cloneArgs = positionalArgs(args.slice(subIdx + 1), new Set(['-b', '--branch', '--depth', '-o', '--origin', '-c', '--config', '--reference']));
        if (cloneArgs.length >= 2) {
          const v = check(cloneArgs[1], true);
          if (!v.allow) return v;
        } else if (cloneArgs.length === 1 && effectiveCwd && samePath(effectiveCwd, home, platform)) {
          const repoName = cloneArgs[0].replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') || 'repo';
          const v = check(lib.join(home, repoName), true);
          if (!v.allow) return v;
        }
      }
      continue;
    }

    // Destructive deletions: allow cleaning up home root (`rm ~/stray.txt`), block system folders / drive roots
    if (cmd === 'rm' || cmd === 'rmdir' || cmd === 'del' || cmd === 'erase' || cmd === 'rd' || cmd === 'remove-item' || cmd === 'ri') {
      const targets = [
        ...flagValue(args, ['-path', '-literalpath']),
        ...positionalArgs(args, new Set(['-path', '-literalpath', '-filter', '-include', '-exclude'])),
      ];
      for (const t of targets) {
        const v = checkSystemDeletePath(t, { ...ctx, cwd: effectiveCwd });
        if (!v.allow) return v;
      }
    }
  }

  return { allow: true };
}

// ---------- engine-specific entry points -------------------------------------------------------------------

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

const CLAUDE_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const CLAUDE_SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** Evaluates a Claude Code PreToolUse tool call against home-root/system write protection. */
export function checkClaudeToolWrite(toolName: string, toolInput: unknown, ctx: HomeGuardContext): HomeGuardResult {
  const input = asObj(toolInput);
  if (CLAUDE_FILE_TOOLS.has(toolName)) {
    const target = firstString(input, ['file_path', 'notebook_path', 'path']);
    if (!target) return { allow: true };
    return checkWritePath(target, ctx);
  }
  if (CLAUDE_SHELL_TOOLS.has(toolName)) {
    const cmd = firstString(input, ['command']);
    if (!cmd) return { allow: true };
    return checkShellWriteCommand(cmd, ctx);
  }
  return { allow: true };
}

const AGY_FILE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
]);

/** Evaluates an Antigravity PreToolUse tool call against home-root/system write protection. */
export function checkAgyToolWrite(toolName: string, toolArgs: unknown, ctx: HomeGuardContext): HomeGuardResult {
  const args = asObj(toolArgs);
  if (AGY_FILE_TOOLS.has(toolName)) {
    const target = firstString(args, ['Path', 'TargetFile', 'path', 'file_path', 'target_file', 'filename', 'FilePath']);
    if (!target) return { allow: true };
    return checkWritePath(target, ctx);
  }
  if (toolName === 'run_command') {
    const cmd = firstString(args, ['CommandLine', 'command', 'Command']);
    if (!cmd) return { allow: true };
    const cmdCwd = firstString(args, ['Cwd', 'cwd']) || ctx.cwd;
    return checkShellWriteCommand(cmd, { ...ctx, ...(cmdCwd ? { cwd: cmdCwd } : {}) });
  }
  return { allow: true };
}

function formatCodexCommand(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const argv = raw.filter((x): x is string => typeof x === 'string');
  if (!argv.length) return '';
  if (argv.length >= 3) {
    const exe = shellBaseName(argv[0]);
    if ((exe === 'powershell' || exe === 'pwsh') && /^-(?:c|command)$/i.test(argv[1])) return argv.slice(2).join(' ');
    if ((exe === 'bash' || exe === 'sh' || exe === 'zsh' || exe === 'dash') && /^-[a-z]*c[a-z]*$/.test(argv[1])) return argv.slice(2).join(' ');
    if (exe === 'cmd' && /^\/c$/i.test(argv[1])) return argv.slice(2).join(' ');
  }
  return argv.join(' ');
}

function checkCodexPermissionsWrite(permsRaw: unknown, ctx: HomeGuardContext): HomeGuardResult {
  const perms = asObj(permsRaw);
  const fsPerms = asObj(perms.fileSystem);
  const writes = Array.isArray(fsPerms.write) ? fsPerms.write.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  for (const w of writes) {
    const v = checkWritePath(w, ctx);
    if (!v.allow) return v;
  }
  const entries = Array.isArray(fsPerms.entries) ? fsPerms.entries : [];
  for (const raw of entries) {
    const e = asObj(raw);
    if (e.access !== 'write') continue;
    const po = asObj(e.path);
    if (po.type === 'path' && typeof po.path === 'string' && po.path.trim()) {
      const v = checkWritePath(po.path, ctx);
      if (!v.allow) return v;
    }
  }
  return { allow: true };
}

/** Evaluates a Codex approval request (`requestApproval` / legacy `execCommandApproval` / `applyPatchApproval`) against homeguard. */
export function checkCodexApprovalWrite(
  method: string,
  params: unknown,
  cachedFiles: readonly { path: string; kind: string; movePath?: string }[] | undefined,
  ctx: HomeGuardContext,
): HomeGuardResult {
  const p = asObj(params);
  const reqCwd = typeof p.cwd === 'string' && p.cwd.trim() ? p.cwd.trim() : ctx.cwd;
  const scopedCtx: HomeGuardContext = { ...ctx, ...(reqCwd ? { cwd: reqCwd } : {}) };

  if (method === 'item/fileChange/requestApproval') {
    for (const f of cachedFiles ?? []) {
      const target = f.movePath || f.path;
      if (!target) continue;
      const v = f.kind === 'delete' ? checkSystemDeletePath(target, scopedCtx) : checkWritePath(target, scopedCtx);
      if (!v.allow) return v;
    }
    if (typeof p.grantRoot === 'string' && p.grantRoot.trim()) {
      const v = checkWritePath(p.grantRoot, { ...scopedCtx, isDirectoryCreate: true });
      if (!v.allow) return v;
    }
    return { allow: true };
  }

  if (method === 'applyPatchApproval') {
    const fileChanges = asObj(p.fileChanges);
    for (const [filePath, raw] of Object.entries(fileChanges)) {
      const c = asObj(raw);
      const kind = typeof c.type === 'string' ? c.type : 'update';
      const movePath = (typeof c.move_path === 'string' && c.move_path) || (typeof c.movePath === 'string' && c.movePath) || '';
      const target = movePath || filePath;
      const v = kind === 'delete' ? checkSystemDeletePath(target, scopedCtx) : checkWritePath(target, scopedCtx);
      if (!v.allow) return v;
    }
    return { allow: true };
  }

  if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
    const cmd = formatCodexCommand(p.command);
    if (cmd) {
      const v = checkShellWriteCommand(cmd, scopedCtx);
      if (!v.allow) return v;
    }
    if (p.additionalPermissions) {
      const v = checkCodexPermissionsWrite(p.additionalPermissions, scopedCtx);
      if (!v.allow) return v;
    }
    return { allow: true };
  }

  if (method === 'item/permissions/requestApproval') {
    return checkCodexPermissionsWrite(p.permissions, scopedCtx);
  }

  return { allow: true };
}

/**
 * Checks completed Codex `itemChanges` (live server watchdog in `danger-full-access` mode) and returns a
 * `developerItem` instruction demanding that misplaced files be moved to `reports/` or `scratch/`.
 */
export function checkCodexFileChanges(
  changes: readonly { path: string; kind: string; move?: string | null }[],
  ctx: HomeGuardContext,
): { violations: Array<{ target: string; code: HomeGuardCode }>; message: string | null } {
  const violations: Array<{ target: string; code: HomeGuardCode }> = [];
  const seen = new Set<string>();
  const platform = ctx.platform ?? process.platform;

  for (const c of changes) {
    if (c.kind === 'delete') continue;
    const target = c.move && c.move !== c.path ? c.move : c.path;
    if (!target) continue;
    const v = checkWritePath(target, ctx);
    if (!v.allow) {
      const key = normCase(v.target, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({ target: v.target, code: v.code });
    }
  }

  if (!violations.length) return { violations: [], message: null };
  const list = violations.map((v) => `\`${v.target}\``).join(', ');
  const message = [
    `QED: обнаружена запись файла в запрещённую область (${list}) при включённой защите корня домашней папки.`,
    `Перенеси эти файлы в подходящую папку и удали копию из корня ~:`,
    `- долгоживущие отчёты, сводки, handoff: \`${ctx.reportsDir}\` (плоско \`YYYY-MM-DD_<тема>.<ext>\`)`,
    `- временные черновики, скрипты, скриншоты, файлы для вложения: \`${ctx.scratchDir}\``,
    `- новый проект: \`${ctx.projectsDir}\``,
  ].join('\n');
  return { violations, message };
}

/**
 * Compact Russian routing rule for session-start context (`hook.ts`) and Codex `developerInstructions`.
 * Contains exact resolved paths and the flat-folder rule without `claimsDone` trigger words.
 */
export function storageRoutingRule(dirs: Pick<ResolvedStorageDirs, 'reportsDir' | 'scratchDir' | 'projectsDir' | 'home'>, protectHomeRoot = true): string {
  const base =
    `Хранение файлов (без лишних подпапок — подпапка внутри reports/ или scratch/ разрешена только если один результат состоит из ≥ 3 связанных файлов): ` +
    `код и разбор задачи — в проекте (\`.qed/analysis/T-NNN.md\`); ` +
    `отчёты, handoff и сводки — в \`${dirs.reportsDir}\` (плоско \`YYYY-MM-DD_<тема>.<ext>\`); ` +
    `черновики, временные скрипты, скриншоты и файлы для \`attach_file\` / \`qed device put\` — в \`${dirs.scratchDir}\`; ` +
    `новые проекты — в \`${dirs.projectsDir}\` (<папка>/<имя>); ` +
    `по явной просьбе на этот ПК — в \`Desktop\` или \`Downloads\`.`;
  return protectHomeRoot
    ? `${base} Не пиши файлы и не создавай случайные папки в корне домашней папки (\`${dirs.home}\`) и в системных папках ОС (скрытые dot-файлы в ~ вроде \`.gitconfig\` разрешены).`
    : base;
}
