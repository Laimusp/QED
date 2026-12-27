/**
 * Explicit chat file attachments and path security (T-350):
 * - Validates files requested via the built-in MCP tool `attach_file` (works in Codex, Antigravity and Claude Code)
 *   and re-verifies every served chat file against symlinks, TOCTOU swaps, service/credential paths and foreign worktrees.
 * - Persists server-verified attachment grants per session under `<settingsDir>/attachments/<sessionId>.json` so buttons
 *   and authorization survive page reloads, history reopens and server restarts, while forged tool output, failed calls,
 *   casual text mentions and rewound items never gain access.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAT_FILES_MAX, type ChatFile, type ChatItem, type ChatToolItem } from '../../shared/api.js';
import { writeFileAtomic } from '../../shared/store.js';
import { fileType } from './files.js';

export const MCP_ATTACH_FILE_TOOL = 'mcp__qed__attach_file';
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const GRANT_ID_RE = /^att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRANT_MARKER_RE = /\[qed-attachment:(att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/i;
const MAX_GRANTS_PER_SESSION = 500;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]+:\/\//i;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const PRIVATE_KEY_NAMES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'authorized_keys']);
const QED_SERVICE_SUBDIRS = new Set(['sessions', 'review', 'release', 'plans', 'locks']);
const QED_SERVICE_FILES = new Set(['config.yaml', 'config.local.yaml']);
const SETTINGS_SERVICE_FILES = new Set(['settings.json', 'devices.json', 'providers.json', 'recent.json', 'voice.json', 'roles-log.jsonl']);
const SETTINGS_SERVICE_DIRS = new Set(['subagents', 'attachments', 'chat-originals', 'agy-main']);
/** Raster image extensions allowed for Codex `imageGeneration` output (excludes scriptable `.svg` and all non-images, T-407). */
const CODEX_GENERATED_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp']);

export interface StoredAttachmentFile extends ChatFile {
  /** Canonical realpath recorded when `attach_file` validated the file; re-checked on serve to defeat TOCTOU swaps. */
  realPath: string;
}

export interface AttachmentGrant {
  id: string;
  sessionId: string;
  /** Exact tool_use_id passed in MCP `_meta` (Claude Code / Codex), if available. */
  mcpToolUseId?: string;
  /** Exact `ChatToolItem.id` in `ChatHub` once matched and locked to that item. */
  boundItemId?: string;
  at: string;
  caption?: string;
  files: StoredAttachmentFile[];
}

interface SessionAttachmentsFile {
  v: 1;
  sessionId: string;
  grants: AttachmentGrant[];
}

export interface AttachSecurityContext {
  /** Session working directory (for relative path resolution and foreign-worktree checks). */
  cwd: string;
  /** User home directory (default `os.homedir()`). */
  home?: string;
  /** Target platform (default `process.platform`). */
  platform?: NodeJS.Platform;
  /** Process environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Board `settings.json` path (blocks QED settings/state dir or sibling service files). */
  settingsFile?: string;
  /** QED global home (`~/.qed` / `QED_HOME`). */
  qedHomeDir?: string;
  /** Extra internal service directories (uploaded chat images, temp message files, codex/agy host dirs). */
  extraBlockedDirs?: readonly string[];
  /** Explicit per-session scratch directories allowed under an otherwise blocked agent home (e.g. own Antigravity scratchpad). */
  allowedScratchDirs?: readonly string[];
  /** Explicit per-session upload/paste directories allowed ONLY when serving a user's own attached chat files (T-405, T-406). */
  allowedUserUploadDirs?: readonly string[];
  /** Explicit `<codexHome>/generated_images` directories allowed ONLY when serving a confirmed Codex `ImageGeneration` step (T-407). */
  allowedCodexGeneratedImageDirs?: readonly string[];
}

export type PathValidationResult =
  | { ok: true; file: StoredAttachmentFile }
  | { ok: false; code: 'invalid' | 'missing' | 'not-file' | 'symlink' | 'forbidden'; reason: string };

export type ServeCheckResult =
  | { ok: true; realPath: string }
  | { ok: false; kind: 'missing' | 'denied'; reason: string };

export function formatAttachmentMarker(grantId: string): string {
  return `[qed-attachment:${grantId}]`;
}

export function extractAttachmentGrantId(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const m = GRANT_MARKER_RE.exec(text);
  return m ? m[1].toLowerCase() : undefined;
}

export function newGrantId(): string {
  return `att_${randomUUID()}`;
}

function pathLib(platform: NodeJS.Platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normCase(p: string, platform: NodeJS.Platform): string {
  const cleaned = p.replace(/[\\/]+$/, '') || p;
  return platform === 'win32' || platform === 'darwin' ? cleaned.toLowerCase() : cleaned;
}

function isSameOrInside(candidate: string, parent: string, platform: NodeJS.Platform): boolean {
  const lib = pathLib(platform);
  const a = normCase(lib.resolve(candidate), platform);
  const b = normCase(lib.resolve(parent), platform);
  if (a === b) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  const prefix = b.endsWith(sep) ? b : b + sep;
  return a.startsWith(prefix);
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Splits a normalized path into non-empty components without drive/root prefix. */
function pathSegments(p: string, platform: NodeJS.Platform): string[] {
  const lib = pathLib(platform);
  const parsed = lib.parse(p);
  const rest = p.slice(parsed.root.length);
  return rest.split(/[\\/]+/).filter(Boolean);
}

/** Strict ancestor directories of `dir` (not including `dir` itself) so OS mount symlinks like macOS `/var -> /private/var` stay transparent. */
function strictAncestors(dir: string, platform: NodeJS.Platform): Set<string> {
  const lib = pathLib(platform);
  const out = new Set<string>();
  if (!dir) return out;
  let cur = lib.dirname(lib.resolve(dir));
  for (;;) {
    const key = normCase(cur, platform);
    if (out.has(key)) break;
    out.add(key);
    const up = lib.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return out;
}

/**
 * Resolves a raw user/model path string to an absolute path, rejecting URLs, UNC/network shares, Windows device paths,
 * Alternate Data Streams, control characters, and reserved Windows device names.
 */
export function resolveAttachPath(
  raw: string,
  cwd: string,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): { ok: true; abs: string } | { ok: false; reason: string } {
  if (typeof raw !== 'string') return { ok: false, reason: 'путь должен быть строкой' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'пустой путь к файлу' };
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, reason: 'путь содержит недопустимые управляющие символы' };

  let p = trimmed;
  if (/^file:\/\//i.test(p)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(p);
    } catch {
      return { ok: false, reason: 'некорректная ссылка file://' };
    }
    if (parsedUrl.hostname && parsedUrl.hostname.toLowerCase() !== 'localhost') {
      return { ok: false, reason: 'сетевые пути не поддерживаются' };
    }
    try {
      p = fileURLToPath(parsedUrl);
    } catch {
      return { ok: false, reason: 'некорректная ссылка file://' };
    }
    if (CONTROL_CHAR_RE.test(p)) return { ok: false, reason: 'путь содержит недопустимые управляющие символы' };
  } else if (URL_SCHEME_RE.test(p)) {
    return { ok: false, reason: 'веб-адреса и внешние схемы не прикрепляются' };
  }

  // Reject UNC network shares (`\\host\share`, `//host/share`) and Windows device namespaces (`\\.\`, `\\?\`, `\??\`)
  if (/^(?:\\\\|\/\/|\\\?\?\\)/.test(p)) {
    return { ok: false, reason: 'сетевые пути и пути устройств не допускаются' };
  }

  const lib = pathLib(platform);
  if (platform === 'win32') {
    const afterDrive = /^[A-Za-z]:/.test(p) ? p.slice(2) : p;
    if (afterDrive.includes(':')) {
      return { ok: false, reason: 'альтернативные потоки NTFS и лишние двоеточия в пути не допускаются' };
    }
    const bash = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
    if (bash) p = lib.resolve(`${bash[1].toUpperCase()}:\\`, bash[2] ?? '');
  }

  let abs: string;
  if (/^~[\\/]/.test(p)) {
    abs = lib.resolve(home, p.slice(2));
  } else if (p === '~') {
    return { ok: false, reason: 'укажи путь к файлу, а не к домашней папке' };
  } else if (lib.isAbsolute(p)) {
    abs = lib.resolve(p);
  } else {
    if (!cwd || !cwd.trim()) return { ok: false, reason: 'относительный путь без рабочей папки сессии' };
    abs = lib.resolve(cwd, p);
  }

  if (platform === 'win32') {
    const base = lib.basename(abs);
    if (WIN_RESERVED_RE.test(base)) {
      return { ok: false, reason: 'зарезервированные имена устройств Windows не допускаются' };
    }
    const afterDrive = /^[A-Za-z]:/.test(abs) ? abs.slice(2) : abs;
    if (afterDrive.includes(':')) {
      return { ok: false, reason: 'альтернативные потоки NTFS не допускаются' };
    }
  }

  return { ok: true, abs };
}

/** Extracts `<repo>/.qed/wt/<taskId>` if `p` lies inside a QED task worktree. */
function worktreePrefixOf(p: string, platform: NodeJS.Platform): string | null {
  const lib = pathLib(platform);
  const resolved = lib.resolve(p);
  const parsed = lib.parse(resolved);
  const segs = pathSegments(resolved, platform);
  const cmp = (s: string) => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s);
  for (let i = 0; i + 2 < segs.length; i++) {
    if (cmp(segs[i]) === '.qed' && cmp(segs[i + 1]) === 'wt' && segs[i + 2]) {
      return lib.join(parsed.root, ...segs.slice(0, i + 3));
    }
  }
  return null;
}

/** True when `p` falls inside one of the explicitly allowed per-session scratch folders (and never inside `.system_generated`). */
function isAllowedScratchPath(p: string, ctx: AttachSecurityContext, platform: NodeJS.Platform): boolean {
  const allowed = ctx.allowedScratchDirs;
  if (!allowed?.length) return false;
  const segs = pathSegments(p, platform).map((s) => (platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s));
  if (segs.includes('.system_generated')) return false;
  for (const dir of allowed) {
    if (!dir) continue;
    if (isSameOrInside(p, dir, platform)) return true;
    const realDir = safeRealpath(dir);
    if (realDir && isSameOrInside(p, realDir, platform)) return true;
  }
  return false;
}

/** True when `p` falls inside one of this session's own user-upload/paste directories (strictly inside, never the root dir itself, T-405, T-406). */
export function isAllowedUserUploadPath(p: string, dirs: readonly string[] | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (!dirs?.length) return false;
  const lib = pathLib(platform);
  const resolved = normCase(lib.resolve(p), platform);
  const sep = platform === 'win32' ? '\\' : '/';
  const inside = (dir: string): boolean => {
    const base = normCase(lib.resolve(dir), platform);
    const prefix = base.endsWith(sep) ? base : base + sep;
    return resolved.startsWith(prefix);
  };
  for (const dir of dirs) {
    if (!dir) continue;
    if (inside(dir)) return true;
    const realDir = safeRealpath(dir);
    if (realDir && inside(realDir)) return true;
  }
  return false;
}

/** True when `p` has a raster image extension that Codex `imageGeneration` can save (excludes `.svg` and non-images, T-407). */
export function isCodexGeneratedImageExt(p: string): boolean {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(p);
  return !!m && CODEX_GENERATED_IMAGE_EXTS.has(m[1].toLowerCase());
}

/**
 * Returns the `generated_images` directories under `~/.codex` and (when set) `$CODEX_HOME` (T-407).
 * Passed to `AttachSecurityContext.allowedCodexGeneratedImageDirs` ONLY for confirmed Codex `ImageGeneration` steps.
 */
export function codexGeneratedImageDirs(
  home: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const lib = pathLib(platform);
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (base: string | undefined) => {
    const trimmed = base?.trim();
    if (!trimmed) return;
    const dir = lib.join(lib.resolve(trimmed), 'generated_images');
    const key = normCase(dir, platform);
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(dir);
  };
  add(lib.join(home, '.codex'));
  add(env.CODEX_HOME);
  return dirs;
}

/**
 * True when `p` is a raster image strictly inside one of the explicitly allowed `<codexHome>/generated_images`
 * directories (never the directory itself, never a sibling prefix, never a non-image, and never via a symlinked
 * `generated_images` root, T-407).
 */
export function isAllowedCodexGeneratedImagePath(
  p: string,
  dirs: readonly string[] | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!dirs?.length) return false;
  const lib = pathLib(platform);
  const resolved = lib.resolve(p);
  if (!isCodexGeneratedImageExt(resolved)) return false;
  const normP = normCase(resolved, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  const strictlyInside = (dir: string): boolean => {
    const base = normCase(lib.resolve(dir), platform);
    const prefix = base.endsWith(sep) ? base : base + sep;
    return normP.startsWith(prefix);
  };
  for (const dir of dirs) {
    if (!dir) continue;
    if (strictlyInside(dir)) return true;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
    } catch {
      continue;
    }
    const realDir = safeRealpath(dir);
    if (realDir && normCase(lib.basename(realDir), platform) === 'generated_images' && strictlyInside(realDir)) {
      return true;
    }
  }
  return false;
}

/** True when `dir` is a shared root (tmpdir, home, or filesystem root) where we must block only QED's specific files/dirs rather than the entire folder. */
function isSharedContainerDir(dir: string, home: string, platform: NodeJS.Platform): boolean {
  const lib = pathLib(platform);
  const resolved = lib.resolve(dir);
  if (lib.dirname(resolved) === resolved) return true;
  const containers = [os.tmpdir(), home];
  for (const c of containers) {
    if (!c) continue;
    if (normCase(resolved, platform) === normCase(lib.resolve(c), platform)) return true;
    const rc = safeRealpath(c);
    if (rc && normCase(resolved, platform) === normCase(lib.resolve(rc), platform)) return true;
  }
  return false;
}

/**
 * Checks whether an absolute path (lexical or realpath) points to a QED internal file, agent state/config, VCS
 * internals, foreign task worktree, user credentials, or sensitive OS secrets.
 */
export function isForbiddenFilePath(candidate: string, ctx: AttachSecurityContext): string | null {
  const platform = ctx.platform ?? process.platform;
  const home = ctx.home ?? os.homedir();
  const env = ctx.env ?? process.env;
  const lib = pathLib(platform);
  const abs = lib.resolve(candidate);
  const segs = pathSegments(abs, platform);
  const lowSegs = segs.map((s) => s.toLowerCase());
  const baseLow = (segs.at(-1) ?? '').toLowerCase();

  const matchesDir = (dir: string | undefined): boolean => {
    if (!dir) return false;
    if (isSameOrInside(abs, dir, platform)) return true;
    const realDir = safeRealpath(dir);
    return !!realDir && isSameOrInside(abs, realDir, platform);
  };

  // 1. VCS internals (`.git` directory or `.git` worktree pointer file)
  if (lowSegs.includes('.git')) return 'служебные файлы Git не прикрепляются';

  // 2. Private key filenames anywhere
  if (PRIVATE_KEY_NAMES.has(baseLow)) return 'приватные ключи не прикрепляются';

  const inUserUploads = isAllowedUserUploadPath(abs, ctx.allowedUserUploadDirs, platform);

  // 3. Repo-level `.qed` internal runtime directories & config, plus foreign `.qed/wt/<other>` worktrees
  if (!inUserUploads) {
    for (let i = 0; i < lowSegs.length; i++) {
      if (lowSegs[i] !== '.qed') continue;
      const next = lowSegs[i + 1];
      if (!next) return 'служебные файлы QED не прикрепляются';
      if (QED_SERVICE_SUBDIRS.has(next)) return 'служебные файлы QED не прикрепляются';
      if (i + 1 === lowSegs.length - 1 && QED_SERVICE_FILES.has(next)) return 'служебные настройки QED не прикрепляются';
    }
  }
  const targetWt = worktreePrefixOf(abs, platform);
  if (targetWt) {
    const cwdWt = ctx.cwd ? worktreePrefixOf(ctx.cwd, platform) : null;
    const cwdReal = ctx.cwd ? safeRealpath(ctx.cwd) : null;
    const cwdRealWt = cwdReal ? worktreePrefixOf(cwdReal, platform) : null;
    const matchesOwnWt =
      (cwdWt && normCase(targetWt, platform) === normCase(cwdWt, platform)) ||
      (cwdRealWt && normCase(targetWt, platform) === normCase(cwdRealWt, platform));
    if (!matchesOwnWt) return 'файлы рабочей копии другой задачи недоступны';
  }

  // 4. Extra server service dirs (uploaded images, temp outgoing messages, codex/agy host specs)
  if (!inUserUploads && ctx.extraBlockedDirs) {
    for (const dir of ctx.extraBlockedDirs) {
      if (matchesDir(dir)) return 'служебные временные файлы QED не прикрепляются';
    }
  }

  // 5. QED settings file & settings dir
  if (!inUserUploads && ctx.settingsFile) {
    const sf = lib.resolve(ctx.settingsFile);
    if (normCase(abs, platform) === normCase(sf, platform)) return 'служебные настройки QED не прикрепляются';
    const sfReal = safeRealpath(sf);
    if (sfReal && normCase(abs, platform) === normCase(sfReal, platform)) return 'служебные настройки QED не прикрепляются';
    const settingsDir = lib.dirname(sf);
    if (!isSharedContainerDir(settingsDir, home, platform)) {
      if (matchesDir(settingsDir) && !isAllowedScratchPath(abs, ctx, platform)) {
        return 'служебные файлы QED не прикрепляются';
      }
    } else {
      for (const f of SETTINGS_SERVICE_FILES) {
        if (normCase(abs, platform) === normCase(lib.join(settingsDir, f), platform)) return 'служебные файлы QED не прикрепляются';
      }
      for (const d of SETTINGS_SERVICE_DIRS) {
        if (matchesDir(lib.join(settingsDir, d)) && !isAllowedScratchPath(abs, ctx, platform)) {
          return 'служебные файлы QED не прикрепляются';
        }
      }
    }
  }

  // 6. Global QED home (`~/.qed` / `QED_HOME`)
  const qedHomeDir = ctx.qedHomeDir ?? (env.QED_HOME ? lib.resolve(env.QED_HOME) : lib.join(home, '.qed'));
  if (!inUserUploads && !isSharedContainerDir(qedHomeDir, home, platform) && matchesDir(qedHomeDir) && !isAllowedScratchPath(abs, ctx, platform)) {
    return 'служебные файлы QED не прикрепляются';
  }

  // 7. Agent configuration / session / credential directories
  const agentDirs: Array<{ dir: string; allowScratch?: boolean; allowCodexGeneratedImages?: boolean }> = [
    { dir: lib.join(home, '.claude') },
    { dir: lib.join(home, '.codex'), allowCodexGeneratedImages: true },
    { dir: lib.join(home, '.gemini'), allowScratch: true },
  ];
  if (env.CLAUDE_CONFIG_DIR?.trim()) agentDirs.push({ dir: lib.resolve(env.CLAUDE_CONFIG_DIR.trim()) });
  if (env.CODEX_HOME?.trim()) agentDirs.push({ dir: lib.resolve(env.CODEX_HOME.trim()), allowCodexGeneratedImages: true });
  if (env.QED_CLAUDE_HOME?.trim() && !isSharedContainerDir(env.QED_CLAUDE_HOME.trim(), home, platform)) {
    agentDirs.push({ dir: lib.resolve(env.QED_CLAUDE_HOME.trim()) });
  }
  for (const entry of agentDirs) {
    if (
      matchesDir(entry.dir) &&
      !(entry.allowScratch && isAllowedScratchPath(abs, ctx, platform)) &&
      !(entry.allowCodexGeneratedImages && isAllowedCodexGeneratedImagePath(abs, ctx.allowedCodexGeneratedImageDirs, platform))
    ) {
      return 'служебные файлы агента не прикрепляются';
    }
  }
  const claudeJson = lib.join(home, '.claude.json');
  if (normCase(abs, platform) === normCase(claudeJson, platform)) return 'служебные файлы агента не прикрепляются';

  // 8. User credential stores & dotfiles
  const credDirs = [
    lib.join(home, '.ssh'),
    lib.join(home, '.gnupg'),
    lib.join(home, '.aws'),
    lib.join(home, '.kube'),
    lib.join(home, '.azure'),
    lib.join(home, '.gcloud'),
    lib.join(home, '.config', 'gcloud'),
    lib.join(home, '.config', 'gh'),
    lib.join(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
    lib.join(home, 'AppData', 'Local', 'Microsoft', 'Credentials'),
    lib.join(home, 'Library', 'Keychains'),
  ];
  for (const dir of credDirs) {
    if (matchesDir(dir)) return 'служебные учётные данные не прикрепляются';
  }
  const credFiles = [
    lib.join(home, '.docker', 'config.json'),
    lib.join(home, '.npmrc'),
    lib.join(home, '.pypirc'),
    lib.join(home, '.netrc'),
    lib.join(home, '.git-credentials'),
    lib.join(home, '.pgpass'),
    lib.join(home, '.my.cnf'),
  ];
  for (const f of credFiles) {
    if (normCase(abs, platform) === normCase(f, platform)) return 'служебные учётные данные не прикрепляются';
  }

  // 9. OS system secret paths
  if (platform === 'win32') {
    const winRoot = env.SystemRoot || 'C:\\Windows';
    const winBlocked = [
      lib.join(winRoot, 'System32', 'config'),
      lib.join(winRoot, 'NTDS'),
      lib.join(winRoot, 'repair'),
    ];
    for (const dir of winBlocked) {
      if (matchesDir(dir)) return 'системные служебные файлы не прикрепляются';
    }
    if (lowSegs[0] === 'system volume information') return 'системные служебные файлы не прикрепляются';
  } else {
    const posixBlocked = ['/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d', '/etc/master.passwd', '/etc/passwd', '/proc', '/sys', '/dev'];
    for (const dir of posixBlocked) {
      if (isSameOrInside(abs, dir, platform)) return 'системные служебные файлы не прикрепляются';
    }
  }

  return null;
}

/**
 * Checks whether `abs` or any intermediate directory component of `abs` is a symlink/junction (exempting only strict OS
 * mount ancestors above `cwd`/`tmpdir`/`home`, such as macOS `/var -> /private/var`).
 */
function findSymlinkComponent(abs: string, ctx: AttachSecurityContext): boolean {
  const platform = ctx.platform ?? process.platform;
  const home = ctx.home ?? os.homedir();
  const lib = pathLib(platform);
  const resolved = lib.resolve(abs);
  const exempt = new Set<string>();
  for (const root of [os.tmpdir(), home, ctx.cwd]) {
    if (!root) continue;
    for (const anc of strictAncestors(root, platform)) exempt.add(anc);
  }
  const parsed = lib.parse(resolved);
  const segs = pathSegments(resolved, platform);
  let cur = parsed.root;
  for (let i = 0; i < segs.length; i++) {
    cur = lib.join(cur, segs[i]);
    const isLeaf = i === segs.length - 1;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      if (isLeaf) return true;
      if (!exempt.has(normCase(cur, platform))) return true;
    }
  }
  return false;
}

/** Validates a single path for explicit `attach_file` issuance against disk, symlinks and security denylist. */
export function validateAttachPath(raw: string, ctx: AttachSecurityContext): PathValidationResult {
  const platform = ctx.platform ?? process.platform;
  const home = ctx.home ?? os.homedir();
  const lib = pathLib(platform);
  const resolved = resolveAttachPath(raw, ctx.cwd, home, platform);
  if (!resolved.ok) return { ok: false, code: 'invalid', reason: resolved.reason };
  const abs = resolved.abs;

  const lexicalWhy = isForbiddenFilePath(abs, ctx);
  if (lexicalWhy) return { ok: false, code: 'forbidden', reason: lexicalWhy };

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'missing', reason: `файл не найден: ${abs}` };
    return { ok: false, code: 'invalid', reason: `файл недоступен: ${(e as Error).message}` };
  }
  if (lst.isSymbolicLink()) return { ok: false, code: 'symlink', reason: 'символические ссылки не прикрепляются' };
  if (!lst.isFile()) return { ok: false, code: 'not-file', reason: `это не обычный файл: ${abs}` };
  if (findSymlinkComponent(abs, ctx)) return { ok: false, code: 'symlink', reason: 'пути через символические ссылки не прикрепляются' };

  let realPath: string;
  try {
    realPath = fs.realpathSync(abs);
  } catch (e) {
    return { ok: false, code: 'missing', reason: `файл не найден: ${(e as Error).message}` };
  }
  const realWhy = isForbiddenFilePath(realPath, ctx);
  if (realWhy) return { ok: false, code: 'forbidden', reason: realWhy };

  return {
    ok: true,
    file: {
      path: abs,
      realPath,
      name: lib.basename(abs),
      size: lst.size,
      kind: fileType(abs)?.kind ?? 'file',
    },
  };
}

/**
 * Re-verifies a chat file on disk at serve/open/save/db/ticket time: blocks symlinks, directory symlink escapes,
 * post-attach TOCTOU symlink swaps (`expectedRealPath`), and forbidden/service paths, while reporting missing files cleanly.
 */
export function verifyServingPath(filePath: string, ctx: AttachSecurityContext, expectedRealPath?: string): ServeCheckResult {
  const platform = ctx.platform ?? process.platform;
  const lib = pathLib(platform);
  if (!filePath || CONTROL_CHAR_RE.test(filePath) || /^(?:\\\\|\/\/|\\\?\?\\)/.test(filePath)) {
    return { ok: false, kind: 'denied', reason: 'недопустимый путь' };
  }
  const abs = lib.resolve(filePath);
  const lexWhy = isForbiddenFilePath(abs, ctx);
  if (lexWhy) return { ok: false, kind: 'denied', reason: lexWhy };

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, kind: 'missing', reason: 'файла уже нет на диске' };
    return { ok: false, kind: 'denied', reason: (e as Error).message };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, kind: 'denied', reason: 'файл недоступен' };
  if (findSymlinkComponent(abs, ctx)) return { ok: false, kind: 'denied', reason: 'обход через символическую ссылку' };

  let realPath: string;
  try {
    realPath = fs.realpathSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, kind: 'missing', reason: 'файла уже нет на диске' };
    return { ok: false, kind: 'denied', reason: (e as Error).message };
  }
  const realWhy = isForbiddenFilePath(realPath, ctx);
  if (realWhy) return { ok: false, kind: 'denied', reason: realWhy };

  if (expectedRealPath && normCase(realPath, platform) !== normCase(expectedRealPath, platform)) {
    return { ok: false, kind: 'denied', reason: 'цель файла изменилась после прикрепления' };
  }
  return { ok: true, realPath };
}

function isSafeSessionId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

function readJsonSafe<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function toChatFile(f: StoredAttachmentFile): ChatFile {
  return { path: f.path, name: f.name, size: f.size, kind: f.kind };
}

/**
 * Per-session persisted store of server-verified explicit `attach_file` grants (`<settingsDir>/attachments/<sessionId>.json`).
 * Keeps explicit attachments bound to the exact session and exact `mcp__qed__attach_file` tool item across reloads and restarts.
 */
export class AttachmentStore {
  private readonly dir: string;
  private readonly sessions = new Map<string, AttachmentGrant[]>();
  private readonly log?: (line: string) => void;

  constructor(settingsFile: string, log?: (line: string) => void) {
    this.dir = path.join(path.dirname(settingsFile), 'attachments');
    this.log = log;
  }

  get rootDir(): string {
    return this.dir;
  }

  private sessionFile(sessionId: string): string {
    return path.join(this.dir, `${sessionId}.json`);
  }

  private load(sessionId: string): AttachmentGrant[] {
    const cached = this.sessions.get(sessionId);
    if (cached) return cached;
    const list: AttachmentGrant[] = [];
    if (!isSafeSessionId(sessionId)) return list;
    const raw = readJsonSafe<Partial<SessionAttachmentsFile>>(this.sessionFile(sessionId));
    if (Array.isArray(raw?.grants)) {
      for (const g of raw.grants) {
        if (!g || typeof g !== 'object') continue;
        if (typeof g.id !== 'string' || !GRANT_ID_RE.test(g.id)) continue;
        if (!Array.isArray(g.files) || !g.files.length) continue;
        const files: StoredAttachmentFile[] = [];
        for (const f of g.files.slice(0, CHAT_FILES_MAX)) {
          if (!f || typeof f !== 'object') continue;
          if (typeof f.path !== 'string' || typeof f.realPath !== 'string' || typeof f.name !== 'string' || typeof f.size !== 'number' || typeof f.kind !== 'string') {
            continue;
          }
          files.push({ path: f.path, realPath: f.realPath, name: f.name, size: f.size, kind: f.kind });
        }
        if (!files.length) continue;
        list.push({
          id: g.id.toLowerCase(),
          sessionId,
          ...(typeof g.mcpToolUseId === 'string' && g.mcpToolUseId ? { mcpToolUseId: g.mcpToolUseId } : {}),
          ...(typeof g.boundItemId === 'string' && g.boundItemId ? { boundItemId: g.boundItemId } : {}),
          at: typeof g.at === 'string' ? g.at : new Date(0).toISOString(),
          ...(typeof g.caption === 'string' && g.caption ? { caption: g.caption } : {}),
          files,
        });
      }
    }
    this.sessions.set(sessionId, list);
    return list;
  }

  private save(sessionId: string, list: AttachmentGrant[]): void {
    if (!isSafeSessionId(sessionId)) return;
    if (list.length > MAX_GRANTS_PER_SESSION) {
      list.splice(0, list.length - MAX_GRANTS_PER_SESSION);
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const body: SessionAttachmentsFile = { v: 1, sessionId, grants: list };
      writeFileAtomic(this.sessionFile(sessionId), JSON.stringify(body, null, 2));
    } catch (e) {
      this.log?.(`вложения чата: не удалось сохранить ${sessionId}: ${(e as Error).message}`);
    }
  }

  /** Persists a newly verified `attach_file` grant for `grant.sessionId`. */
  record(grant: AttachmentGrant): void {
    if (!isSafeSessionId(grant.sessionId) || !GRANT_ID_RE.test(grant.id) || !grant.files.length) return;
    const list = this.load(grant.sessionId);
    list.push({ ...grant, id: grant.id.toLowerCase(), files: grant.files.map((f) => ({ ...f })) });
    this.save(grant.sessionId, list);
  }

  /** True if `sessionId` has at least one recorded explicit attachment grant. */
  hasGrants(sessionId: string): boolean {
    return this.load(sessionId).length > 0;
  }

  /** All persisted grants for `sessionId` (shallow copies). */
  list(sessionId: string): AttachmentGrant[] {
    return this.load(sessionId).map((g) => ({ ...g, files: g.files.map((f) => ({ ...f })) }));
  }

  /**
   * Resolves verified files for a `ChatToolItem` in `sessionId`: ONLY succeeds for `mcp__qed__attach_file` with
   * `status === 'ok'` matching a server-recorded grant of THIS session. Locks `boundItemId` on first match so no other
   * item can steal or forge the grant.
   */
  resolveForToolItem(sessionId: string, item: ChatToolItem): ChatFile[] | undefined {
    if (item.name !== MCP_ATTACH_FILE_TOOL || item.status !== 'ok') return undefined;
    const list = this.load(sessionId);
    if (!list.length) return undefined;

    // 1. Already bound to this exact journal item
    const bound = list.find((g) => g.boundItemId === item.id);
    if (bound) return bound.files.map(toChatFile);

    // 2. Exact MCP `_meta` toolUseId match (not yet bound to another item)
    const byMeta = list.find((g) => !g.boundItemId && g.mcpToolUseId === item.id);
    if (byMeta) {
      byMeta.boundItemId = item.id;
      this.save(sessionId, list);
      return byMeta.files.map(toChatFile);
    }

    // 3. Unique server-minted grant marker `[qed-attachment:att_<uuid>]` in tool result (Codex / Antigravity)
    const markerId = extractAttachmentGrantId(item.result);
    if (markerId) {
      const byMarker = list.find((g) => g.id === markerId && !g.boundItemId);
      if (byMarker) {
        byMarker.boundItemId = item.id;
        this.save(sessionId, list);
        return byMarker.files.map(toChatFile);
      }
    }

    return undefined;
  }

  /** Looks up the grant & canonical `realPath` backing `(sessionId, filePath, itemId?)` for serve-time TOCTOU checks. */
  findGrantForFile(
    sessionId: string,
    filePath: string,
    itemId?: string,
  ): { grant: AttachmentGrant; file: StoredAttachmentFile } | undefined {
    const list = this.load(sessionId);
    for (let i = list.length - 1; i >= 0; i--) {
      const g = list[i];
      if (itemId && g.boundItemId !== itemId && g.mcpToolUseId !== itemId) continue;
      const f = g.files.find((x) => x.path === filePath);
      if (f) return { grant: g, file: f };
    }
    return undefined;
  }

  /**
   * Collects confirmed explicit attachment files from a finished session's composed items (`mcp__qed__attach_file` and
   * `SendUserFile` with `status === 'ok'`), deduplicated and capped at `CHAT_FILES_MAX`.
   */
  collectConfirmedFiles(sessionId: string, items: readonly ChatItem[], ctx: AttachSecurityContext): ChatFile[] {
    const platform = ctx.platform ?? process.platform;
    const out: ChatFile[] = [];
    const seen = new Set<string>();
    for (const it of items) {
      if (it.kind !== 'tool' || it.status !== 'ok' || !it.files?.length) continue;
      if (it.name !== MCP_ATTACH_FILE_TOOL && it.name !== 'SendUserFile') continue;
      for (const f of it.files) {
        const key = normCase(f.path, platform);
        if (seen.has(key)) continue;
        let expectedReal: string | undefined;
        if (it.name === MCP_ATTACH_FILE_TOOL) {
          const hit = this.findGrantForFile(sessionId, f.path, it.id);
          if (!hit) continue;
          expectedReal = hit.file.realPath;
        }
        const check = verifyServingPath(f.path, ctx, expectedReal);
        if (!check.ok) continue;
        seen.add(key);
        out.push({ path: f.path, name: f.name, size: f.size, kind: f.kind });
        if (out.length >= CHAT_FILES_MAX) return out;
      }
    }
    return out;
  }
}
