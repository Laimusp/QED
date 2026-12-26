/**
 * Safe temporary file and directory removal + strict classification of QED's temporary artifacts in `os.tmpdir()` (T-392).
 *
 * Security & platform invariants:
 * - Never follows symlinks or Windows NTFS junctions (D-2026-11-01-T159): links are unlinked/rmdired as links without
 *   entering them or calling `chmod` on them, and unknown non-symlink reparse points are skipped rather than traversed.
 * - Re-verifies every directory with `lstat` right before opening it (narrowing TOCTOU windows) and verifies `lstat`
 *   before any `chmod`. Uses owner-only permissions (`0o600` files, `0o700` dirs) to clear read-only attributes
 *   (including `.git/objects/*` on Windows and `0o555` dirs on POSIX) without making anything world-writable.
 * - Never calls `chmod` on the parent directory of the top-level target itself (e.g. `os.tmpdir()`).
 * - Avoids cascading `ENOTEMPTY` waits on ancestor directories when a child already failed to remove.
 * - Async removal streams directories with `fsp.opendir` (O(1) open handles, O(1) memory for flat large dirs),
 *   supports `AbortSignal`, cooperative `onStep` throttling, and optional root `{ dev, ino }` identity verification.
 * - Strict allowlist for orphan cleanup protects QED runtime dirs (`qed-codex`, `qed-images`, `qed-messages`,
 *   `qed-review`, `qed-merge`, `qed-status`), active tooling (`qed-mock-files-*`, `qed-chrome-*`), and unrelated
 *   `qed-*` user folders/files (e.g. `qed-backup-202612`, `qed-personal-settings.json`).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Live runtime directories QED keeps directly under `os.tmpdir()` (lowercase names).
 * Orphan temp cleanup must never delete these directories.
 */
export const RUNTIME_TEMP_NAMES: ReadonlySet<string> = new Set([
  'qed-codex',
  'qed-images',
  'qed-messages',
  'qed-review',
  'qed-merge',
  'qed-status',
]);

/**
 * Exact allowlist of QED test & one-shot scratch directory prefixes (`fs.mkdtempSync(path.join(os.tmpdir(), prefix))`).
 * Avoids broad wildcards so live tooling (`qed-mock-files-*`, `qed-chrome-*`) and arbitrary user folders
 * (`qed-backup-202612`, `qed-архив-202612`, `qed-документы-123456`, `qed-codex-backup-123456`) are never matched.
 */
const ORPHAN_DIR_PREFIXES: ReadonlySet<string> = new Set([
  'qed-agent-', 'qed-agent-roles-', 'qed-agent-undo-',
  'qed-agy-answer-', 'qed-agy-bin-', 'qed-agy-bridge-', 'qed-agy-cmd-', 'qed-agy-docs-', 'qed-agy-dump-',
  'qed-agy-effort-', 'qed-agy-env-', 'qed-agy-hang-', 'qed-agy-launch-', 'qed-agy-models-', 'qed-agy-profile-',
  'qed-agy-resume-', 'qed-agy-sess-', 'qed-agy-sub-', 'qed-agy-terminal-',
  'qed-agychat-', 'qed-agyhost-', 'qed-agylaunch-', 'qed-agylog-', 'qed-agyls-', 'qed-agyls2-',
  'qed-agyrewind-', 'qed-agysession-', 'qed-agysleep-', 'qed-agyundo-',
  'qed-answer-', 'qed-app-claude-', 'qed-app-driven-', 'qed-app-guard-', 'qed-app-leaks-', 'qed-appicon-',
  'qed-atomic-', 'qed-attach-sec-',
  'qed-autorelease-', 'qed-autorelease-test-', 'qed-autorelease-tpl-',
  'qed-batch-count-', 'qed-branches-', 'qed-bridge-', 'qed-build-', 'qed-busy-turn-',
  'qed-ca-', 'qed-calls-', 'qed-cascade-', 'qed-cat-sess-', 'qed-cat-test-', 'qed-cert-',
  'qed-chat-', 'qed-chat-close-', 'qed-chat-close-home-', 'qed-chats-', 'qed-chats-agy-home-',
  'qed-chats-agy-repo-', 'qed-chats-home-', 'qed-chats-repo-',
  'qed-check-paths-', 'qed-child-rights-', 'qed-child-stop-',
  'qed-claude-', 'qed-claude-cmds-', 'qed-claude-home-', 'qed-claude-isolated-', 'qed-claude-models-', 'qed-claude-repo-',
  'qed-cli-', 'qed-cli-reconnect-', 'qed-cli-wait-', 'qed-close-turn-', 'qed-cmd-',
  'qed-codex-', 'qed-codex-answer-', 'qed-codex-auth-', 'qed-codex-chat-', 'qed-codex-cmd-', 'qed-codex-docs-',
  'qed-codex-dump-', 'qed-codex-home-', 'qed-codex-host-', 'qed-codex-mcp-', 'qed-codex-models-', 'qed-codex-none-',
  'qed-codex-rc-', 'qed-codex-relay-', 'qed-codex-rw-', 'qed-codex-skills-', 'qed-codex-stream-', 'qed-codex-style-',
  'qed-codex-t326-dir-', 'qed-codex-t326-home-', 'qed-codex-t339-', 'qed-codex-ws-usage-',
  'qed-commands-', 'qed-core-', 'qed-csr-', 'qed-ctx-',
  'qed-deftrust-', 'qed-delivery-', 'qed-deps-', 'qed-detectable-', 'qed-dev-',
  'qed-e2e-', 'qed-e2e-claude-', 'qed-e2e-claude-home-', 'qed-e2e-claude-repo-', 'qed-e2e-home-',
  'qed-edit-', 'qed-env-', 'qed-ev-count-', 'qed-external-pid-',
  'qed-fake-ssh-', 'qed-fakebash-', 'qed-folder-', 'qed-fullscreen-',
  'qed-gap-', 'qed-git-', 'qed-git-msg-', 'qed-gitbash-', 'qed-gitconfig-', 'qed-gone-',
  'qed-head-', 'qed-head-rt-', 'qed-head-wt-', 'qed-helper-', 'qed-helper-direct-', 'qed-helper-each-', 'qed-helper-suite-',
  'qed-helpers-', 'qed-helpers-http-',
  'qed-home-', 'qed-home-claude-', 'qed-home-driven-', 'qed-homeguard-',
  'qed-hook-skills-', 'qed-hooks-', 'qed-http-img-home-', 'qed-http-img-j-', 'qed-http-img-repo-', 'qed-hub-orig-',
  'qed-idle-', 'qed-idle-home-', 'qed-images-test-', 'qed-init-', 'qed-install-', 'qed-install-src-',
  'qed-journal-test-', 'qed-journalcut-',
  'qed-keep-child-', 'qed-kill-',
  'qed-landed-', 'qed-launch-agents-', 'qed-launcher-', 'qed-launcher-test-', 'qed-leftover-', 'qed-limits-home-',
  'qed-link-', 'qed-link-agy-', 'qed-link-codex-', 'qed-links-', 'qed-load-', 'qed-localapp-', 'qed-loose-', 'qed-loose-board-',
  'qed-manual-home-', 'qed-mcp-', 'qed-mcp-agy-', 'qed-mcp-parallel-',
  'qed-merge-home-', 'qed-merge-hooks-', 'qed-merge-mark-', 'qed-mergeenv-',
  'qed-modellaunch-', 'qed-models-', 'qed-mq-handoff-',
  'qed-net-', 'qed-nogit-', 'qed-none-', 'qed-noqed-', 'qed-norepo-', 'qed-notes-', 'qed-notes-agy-', 'qed-notes-codex-', 'qed-npm-',
  'qed-one-', 'qed-open-', 'qed-opencode-go-', 'qed-order-srv-', 'qed-orig-', 'qed-orig-dp-', 'qed-origin-', 'qed-overlaps-', 'qed-overlay-', 'qed-owner-', 'qed-owner-plain-',
  'qed-parsed-', 'qed-picked-', 'qed-pinned-', 'qed-plain-', 'qed-plain2-', 'qed-planted-', 'qed-policy-', 'qed-presence-repo-', 'qed-presence-srv-',
  'qed-projects-', 'qed-provider-dump-', 'qed-providers-', 'qed-providers-ai-', 'qed-prune-msg-', 'qed-ps-', 'qed-pty-tok-', 'qed-public-', 'qed-publish-', 'qed-push-',
  'qed-qed-не-в-git-', 'qed-quota-',
  'qed-rec-', 'qed-recent-', 'qed-release-', 'qed-remote-home-', 'qed-restart-', 'qed-review-', 'qed-review-dump-', 'qed-review-hand-', 'qed-review-home-', 'qed-rewind-',
  'qed-ro-scope-', 'qed-rolelog-', 'qed-rolerules-', 'qed-roles-', 'qed-roles-home-', 'qed-roles-hook-', 'qed-roles-opus-', 'qed-route-',
  'qed-save-', 'qed-sess-order-', 'qed-session-lock-', 'qed-session-lock-async-', 'qed-session-lock-win-',
  'qed-set-', 'qed-set-prof-', 'qed-settings-', 'qed-settings-board-sub-', 'qed-settings-discord-', 'qed-settings-drafts-',
  'qed-settings-idle-', 'qed-settings-limits-', 'qed-settings-limvis-', 'qed-settings-notify-', 'qed-settings-skills-',
  'qed-settings-sleep-', 'qed-settings-style-', 'qed-settings-t376-',
  'qed-setup-', 'qed-shim-', 'qed-shortcut-', 'qed-side-', 'qed-skills-srv-',
  'qed-sl-', 'qed-sleep-', 'qed-sleep-e2e-', 'qed-sleep-load-', 'qed-slots-', 'qed-speech-', 'qed-sqlite-',
  'qed-stale-', 'qed-start-', 'qed-state-', 'qed-static-', 'qed-status-cli-', 'qed-status-test-',
  'qed-stop-child-', 'qed-stop-race-', 'qed-stray-', 'qed-stray-git-', 'qed-subagent-', 'qed-subagent-store-',
  'qed-swap-', 'qed-sync-', 'qed-sync-check-',
  'qed-t259-', 'qed-t313-log-', 'qed-t348-app-', 'qed-t350-', 'qed-t350-files-', 'qed-t350-home-',
  'qed-t367-agydata-', 'qed-t367-drivers-', 'qed-t367-drivers-home-', 'qed-t367-home-', 'qed-t367-http-',
  'qed-t367-http-home-', 'qed-t367-inherit-', 'qed-t367-proj-',
  'qed-t373-codex-', 'qed-t373-codex-home-', 'qed-t373-ctx-', 'qed-t373-ctx-home-', 'qed-t373-home-',
  'qed-t373-hooks-', 'qed-t373-inherit-', 'qed-t373-inherit-home-',
  'qed-t376-agy-', 'qed-t376-codex-', 'qed-t376-srv-', 'qed-t380-hook-',
  'qed-tc-edge-', 'qed-tc-edge-home-', 'qed-tc-ext-', 'qed-tc-home-', 'qed-tc-root-', 'qed-tc-sched-',
  'qed-tc-sched-home-', 'qed-tc-srv-home-', 'qed-tc-srv-tmp-',
  'qed-temp-age-', 'qed-temp-age-ext-', 'qed-temp-cascade-', 'qed-temp-ext-', 'qed-temp-git-', 'qed-temp-link-',
  'qed-temp-perm-async-', 'qed-temp-perm-sync-', 'qed-temp-reparse-', 'qed-temp-single-', 'qed-temp-toplink-', 'qed-temp-unit-',
  'qed-tempclean-test-',
  'qed-test-', 'qed-test-home-', 'qed-test-proxy-', 'qed-ticket-',
  'qed-tpl-', 'qed-tpl-run-', 'qed-tracker-', 'qed-transcript-', 'qed-trust-home-', 'qed-two-boards-',
  'qed-udp-', 'qed-udp-cfg-', 'qed-udp-port-', 'qed-undo-', 'qed-untrusted-git-', 'qed-untrusted-git-2-', 'qed-update-', 'qed-userimg-',
  'qed-version-', 'qed-voice-', 'qed-voice-chunk-', 'qed-voice-codex-', 'qed-voice-codex-http-', 'qed-voice-http-',
  'qed-vps-main-', 'qed-vps-nginx-',
  'qed-wait-', 'qed-wait-drop-', 'qed-wait-start-', 'qed-watch-', 'qed-watch-merge-', 'qed-wt-', 'qed-wtb-',
  'qed-агент-', 'qed-агент-доска-', 'qed-актСлА-', 'qed-база-', 'qed-без-держателя-', 'qed-безкоммитов-', 'qed-безпроекта-',
  'qed-вдалиА-', 'qed-вдалиБ-', 'qed-видА-', 'qed-видБ-', 'qed-вручную-', 'qed-второй-', 'qed-вход-',
  'qed-выход-', 'qed-выходА-', 'qed-выходБ-', 'qed-держатель-', 'qed-дом-', 'qed-доступ-', 'qed-дубль-',
  'qed-ждём-связи-', 'qed-журнал-', 'qed-запуск-', 'qed-запускА-', 'qed-запускБ-', 'qed-имяА-', 'qed-имяБ-',
  'qed-картинки-', 'qed-картинки-диск-', 'qed-картинки-отказ-', 'qed-клиентА-', 'qed-клиентБ-', 'qed-копии-',
  'qed-лимиты-', 'qed-мнениеА-', 'qed-мнениеБ-', 'qed-обратно-', 'qed-одно-состояние-', 'qed-окно-',
  'qed-открытьА-', 'qed-открытьБ-', 'qed-отложенная-', 'qed-отправка-', 'qed-очередьА-', 'qed-очередьБ-',
  'qed-очередьСлА-', 'qed-очередьСлБ-', 'qed-пачка-', 'qed-перезапуск-', 'qed-повтор-связей-', 'qed-подхват-',
  'qed-поискА-', 'qed-поискБ-', 'qed-правка-', 'qed-причина-', 'qed-продолжение-', 'qed-профили-', 'qed-разрешение-',
  'qed-репоБ-', 'qed-рестарт-', 'qed-связиА-', 'qed-связиБ-', 'qed-сервер-', 'qed-слияние-', 'qed-снимок правок-',
  'qed-список-сессий-', 'qed-ссылки-', 'qed-тела-', 'qed-туда-', 'qed-упалА-', 'qed-упалБ-', 'qed-устарела-',
  'qed-устройства-', 'qed-файлА-', 'qed-файлБ-', 'qed-файлы-', 'qed-файлы-чата-', 'qed-чат-',
  'qed-чужой-', 'qed-чужой2-', 'qed-чужой3-',
]);

const MKDTEMP_SUFFIX_RE = /^[A-Za-z0-9_]{6}$/;
/** Narrow parameterized patterns for prefixes that embed a test number/tag or Russian space prefix. */
const ORPHAN_DIR_PATTERNS: readonly RegExp[] = [
  /^qed-agyhost-dyn-\d+-[A-Za-z0-9_]{6}$/,
  /^qed-src-[A-Za-z0-9_]{1,24}-[A-Za-z0-9_]{6}$/,
  /^qed (?:дом канала|канал|сборка) [A-Za-z0-9_]{6}$/,
  /^qed-core-[A-Za-z0-9_]{6}-feature$/,
];

/** Standalone sibling state JSON files created next to an orphan test dir (`<orphan-dir>-recent.json`, etc.). */
const ORPHAN_SIBLING_JSON_RE = /^(.+)-(?:recent|projects|session-order|settings)\.json(?:\.tmp-[A-Za-z0-9-]+)?$/;
/** Short-lived git/CLI scratch files directly in `os.tmpdir()` (`qed-paths-*`, `qed-blob-*`, `qed-index-*`, `qed-merge-index-*`). */
const ORPHAN_SCRATCH_FILE_RE = /^qed-(?:paths|blob|merge-index|index)-\d+-[A-Za-z0-9]+(?:\.lock)?$/;
/** Dummy journal file names used by tests (`qed-none-<timestamp>.jsonl`). */
const ORPHAN_NONE_JSONL_RE = /^qed-none-\d+\.jsonl$/;

function isOrphanDirName(name: string): boolean {
  if (name.length > 6) {
    const prefix = name.slice(0, -6);
    const suffix = name.slice(-6);
    if (ORPHAN_DIR_PREFIXES.has(prefix) && MKDTEMP_SUFFIX_RE.test(suffix)) return true;
  }
  return ORPHAN_DIR_PATTERNS.some((re) => re.test(name));
}

/**
 * True when a top-level entry name in `os.tmpdir()` strictly matches QED's known test or one-shot scratch artifacts
 * and is NOT one of QED's protected runtime directories (`RUNTIME_TEMP_NAMES`) or live tooling folders.
 */
export function isOrphanQedTempName(name: string, isDir: boolean): boolean {
  if (!name) return false;
  if (RUNTIME_TEMP_NAMES.has(name.toLowerCase())) return false;
  if (isDir) return isOrphanDirName(name);
  const m = ORPHAN_SIBLING_JSON_RE.exec(name);
  if (m) return isOrphanDirName(m[1]);
  return ORPHAN_SCRATCH_FILE_RE.test(name) || ORPHAN_NONE_JSONL_RE.test(name);
}

const RETRY_FILE_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRY_DIR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);
const PERM_CODES = new Set(['EPERM', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const DEFAULT_RETRIES = 6;
const DEFAULT_RETRY_DELAY_MS = 25;
const DEFAULT_YIELD_EVERY = 32;
const FILE_WRITABLE_MODE = 0o600;
const DIR_WRITABLE_MODE = 0o700;

function errCode(e: unknown): string {
  return (e as NodeJS.ErrnoException | null)?.code ?? '';
}

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function yieldEventLoop(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

export interface FileIdentity {
  dev: number;
  ino: number;
}

export function sameIdentity(st: Pick<fs.Stats, 'dev' | 'ino'>, expected?: FileIdentity): boolean {
  if (!expected) return true;
  if (expected.ino === 0 || st.ino === 0) return true;
  return st.dev === expected.dev && st.ino === expected.ino;
}

export interface RemoveTempSyncOps {
  lstatSync?: typeof fs.lstatSync;
  readdirSync?: typeof fs.readdirSync;
  chmodSync?: typeof fs.chmodSync;
  unlinkSync?: typeof fs.unlinkSync;
  rmdirSync?: typeof fs.rmdirSync;
}

export interface RemoveTempSyncOptions {
  retries?: number;
  retryDelayMs?: number;
  /** Internal test hook for injecting transient/permission errors. */
  ops?: RemoveTempSyncOps;
}

export interface RemoveTempAsyncOps {
  lstat?: typeof fsp.lstat;
  opendir?: typeof fsp.opendir;
  chmod?: typeof fsp.chmod;
  unlink?: typeof fsp.unlink;
  rmdir?: typeof fsp.rmdir;
}

export interface RemoveTempAsyncOptions {
  retries?: number;
  retryDelayMs?: number;
  /** Abort signal for instant cancellation of traversal and retry sleeps. */
  signal?: AbortSignal;
  /** Cooperative cancellation predicate (combined with `signal`). */
  shouldStop?: () => boolean;
  /** Optional pacing/throttling hook invoked periodically during traversal and deletion. */
  onStep?: () => Promise<void>;
  /** Yield to the event loop every N visited entries when `onStep` is not set (default 32). */
  yieldEvery?: number;
  /** Optional root identity check to detect path replacement between classification and removal. */
  expectedIdentity?: FileIdentity;
  /** Internal test hook for injecting transient/permission errors. */
  ops?: RemoveTempAsyncOps;
}

function safeChmodNonLinkSync(p: string, mode: number, ops: Required<RemoveTempSyncOps>): void {
  try {
    const st = ops.lstatSync(p);
    if (st.isSymbolicLink()) return;
    ops.chmodSync(p, mode);
  } catch {
    /* best effort */
  }
}

async function safeChmodNonLinkAsync(p: string, mode: number, ops: Required<RemoveTempAsyncOps>): Promise<void> {
  try {
    const st = await ops.lstat(p);
    if (st.isSymbolicLink()) return;
    await ops.chmod(p, mode);
  } catch {
    /* best effort */
  }
}

function removeLinkSync(
  p: string,
  parentInside: string | null,
  ops: Required<RemoveTempSyncOps>,
  retries: number,
  retryDelayMs: number,
): boolean {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      ops.unlinkSync(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code) && parentInside) safeChmodNonLinkSync(parentInside, DIR_WRITABLE_MODE, ops);
    }
    try {
      // On Windows, RemoveDirectoryW removes a directory junction/symlink without entering it.
      ops.rmdirSync(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code) && parentInside) safeChmodNonLinkSync(parentInside, DIR_WRITABLE_MODE, ops);
      if (attempt >= retries || !RETRY_FILE_CODES.has(code)) return false;
      sleepSync(retryDelayMs * (attempt + 1));
    }
  }
  return false;
}

function removeFileSync(
  p: string,
  parentInside: string | null,
  ops: Required<RemoveTempSyncOps>,
  retries: number,
  retryDelayMs: number,
): boolean {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      ops.unlinkSync(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code)) {
        if (parentInside) safeChmodNonLinkSync(parentInside, DIR_WRITABLE_MODE, ops);
        safeChmodNonLinkSync(p, FILE_WRITABLE_MODE, ops);
        try {
          ops.unlinkSync(p);
          return true;
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT') return true;
          if (attempt >= retries || !RETRY_FILE_CODES.has(code2)) return false;
          sleepSync(retryDelayMs * (attempt + 1));
          continue;
        }
      }
      if (attempt >= retries || !RETRY_FILE_CODES.has(code)) return false;
      sleepSync(retryDelayMs * (attempt + 1));
    }
  }
  return false;
}

function removeEmptyDirSync(
  dir: string,
  parentInside: string | null,
  ops: Required<RemoveTempSyncOps>,
  retries: number,
  retryDelayMs: number,
): boolean {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      ops.rmdirSync(dir);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code)) {
        if (parentInside) safeChmodNonLinkSync(parentInside, DIR_WRITABLE_MODE, ops);
        safeChmodNonLinkSync(dir, DIR_WRITABLE_MODE, ops);
        try {
          ops.rmdirSync(dir);
          return true;
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT') return true;
          if (attempt >= retries || !RETRY_DIR_CODES.has(code2)) return false;
          sleepSync(retryDelayMs * (attempt + 1));
          continue;
        }
      }
      if (attempt >= retries || !RETRY_DIR_CODES.has(code)) return false;
      sleepSync(retryDelayMs * (attempt + 1));
    }
  }
  return false;
}

function readEntriesSync(dir: string, ops: Required<RemoveTempSyncOps>, retries: number, retryDelayMs: number): fs.Dirent[] | null {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return ops.readdirSync(dir, { withFileTypes: true }) as fs.Dirent[];
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      if (PERM_CODES.has(code)) {
        safeChmodNonLinkSync(dir, DIR_WRITABLE_MODE, ops);
        try {
          return ops.readdirSync(dir, { withFileTypes: true }) as fs.Dirent[];
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT' || code2 === 'ENOTDIR') return [];
          if (attempt >= retries || !RETRY_FILE_CODES.has(code2)) return null;
          sleepSync(retryDelayMs * (attempt + 1));
          continue;
        }
      }
      if (attempt >= retries || code !== 'EBUSY') return null;
      sleepSync(retryDelayMs * (attempt + 1));
    }
  }
  return null;
}

interface SyncFrame {
  dir: string;
  parentInside: string | null;
  parentFrame: SyncFrame | null;
  visited: boolean;
  childFailed: boolean;
}

/**
 * Synchronously removes a temporary file, link, or directory tree without following symlinks/junctions,
 * clearing read-only attributes (including `.git/objects/*` on Windows) with owner-only modes and retrying
 * transient locks. Returns `true` if `target` no longer exists, `false` otherwise. Never throws.
 */
export function removeTempPathSync(target: string, opts: RemoveTempSyncOptions = {}): boolean {
  if (!target) return true;
  const retries = Math.max(0, opts.retries ?? DEFAULT_RETRIES);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const ops: Required<RemoveTempSyncOps> = {
    lstatSync: opts.ops?.lstatSync ?? fs.lstatSync,
    readdirSync: opts.ops?.readdirSync ?? fs.readdirSync,
    chmodSync: opts.ops?.chmodSync ?? fs.chmodSync,
    unlinkSync: opts.ops?.unlinkSync ?? fs.unlinkSync,
    rmdirSync: opts.ops?.rmdirSync ?? fs.rmdirSync,
  };

  let rootStat: fs.Stats;
  try {
    rootStat = ops.lstatSync(target);
  } catch (e) {
    return errCode(e) === 'ENOENT';
  }
  if (rootStat.isSymbolicLink()) return removeLinkSync(target, null, ops, retries, retryDelayMs);
  if (!rootStat.isDirectory()) return removeFileSync(target, null, ops, retries, retryDelayMs);

  let ok = true;
  const stack: SyncFrame[] = [{ dir: target, parentInside: null, parentFrame: null, visited: false, childFailed: false }];
  const markFailed = (f: SyncFrame) => {
    ok = false;
    f.childFailed = true;
    if (f.parentFrame) f.parentFrame.childFailed = true;
  };

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.visited) {
      if (frame.childFailed) {
        if (frame.parentFrame) frame.parentFrame.childFailed = true;
        // Skip futile ENOTEMPTY retries when a descendant already failed to delete.
        continue;
      }
      if (!removeEmptyDirSync(frame.dir, frame.parentInside, ops, retries, retryDelayMs)) markFailed(frame);
      continue;
    }

    // Re-verify right before entering a directory (narrowing TOCTOU window for symlink/junction replacement).
    if (frame.parentInside !== null) {
      let st: fs.Stats;
      try {
        st = ops.lstatSync(frame.dir);
      } catch (e) {
        if (errCode(e) !== 'ENOENT') markFailed(frame);
        continue;
      }
      if (st.isSymbolicLink()) {
        if (!removeLinkSync(frame.dir, frame.parentInside, ops, retries, retryDelayMs)) markFailed(frame);
        continue;
      }
      if (!st.isDirectory()) {
        if (!removeFileSync(frame.dir, frame.parentInside, ops, retries, retryDelayMs)) markFailed(frame);
        continue;
      }
    }

    const entries = readEntriesSync(frame.dir, ops, retries, retryDelayMs);
    if (entries === null) {
      markFailed(frame);
      continue;
    }
    frame.visited = true;
    stack.push(frame);
    for (const e of entries) {
      const p = path.join(frame.dir, e.name);
      if (e.isSymbolicLink()) {
        let st: fs.Stats;
        try {
          st = ops.lstatSync(p);
        } catch (err) {
          if (errCode(err) !== 'ENOENT') markFailed(frame);
          continue;
        }
        if (st.isSymbolicLink()) {
          if (!removeLinkSync(p, frame.dir, ops, retries, retryDelayMs)) markFailed(frame);
        } else {
          // Non-symlink Windows reparse point (e.g. mount point / cloud placeholder): never traverse it.
          markFailed(frame);
        }
      } else if (e.isDirectory()) {
        stack.push({ dir: p, parentInside: frame.dir, parentFrame: frame, visited: false, childFailed: false });
      } else if (!removeFileSync(p, frame.dir, ops, retries, retryDelayMs)) {
        markFailed(frame);
      }
    }
  }
  if (!ok) {
    try {
      ops.lstatSync(target);
      return false;
    } catch (e) {
      return errCode(e) === 'ENOENT';
    }
  }
  return true;
}

async function removeLinkAsync(
  p: string,
  parentInside: string | null,
  ops: Required<RemoveTempAsyncOps>,
  retries: number,
  retryDelayMs: number,
  stopped: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (stopped()) return false;
    try {
      await ops.unlink(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code) && parentInside) await safeChmodNonLinkAsync(parentInside, DIR_WRITABLE_MODE, ops);
    }
    try {
      await ops.rmdir(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code) && parentInside) await safeChmodNonLinkAsync(parentInside, DIR_WRITABLE_MODE, ops);
      if (attempt >= retries || !RETRY_FILE_CODES.has(code)) return false;
      await sleepAbortable(retryDelayMs * (attempt + 1), signal);
    }
  }
  return false;
}

async function removeFileAsync(
  p: string,
  parentInside: string | null,
  ops: Required<RemoveTempAsyncOps>,
  retries: number,
  retryDelayMs: number,
  stopped: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (stopped()) return false;
    try {
      await ops.unlink(p);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code)) {
        if (parentInside) await safeChmodNonLinkAsync(parentInside, DIR_WRITABLE_MODE, ops);
        await safeChmodNonLinkAsync(p, FILE_WRITABLE_MODE, ops);
        try {
          await ops.unlink(p);
          return true;
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT') return true;
          if (attempt >= retries || !RETRY_FILE_CODES.has(code2)) return false;
          await sleepAbortable(retryDelayMs * (attempt + 1), signal);
          continue;
        }
      }
      if (attempt >= retries || !RETRY_FILE_CODES.has(code)) return false;
      await sleepAbortable(retryDelayMs * (attempt + 1), signal);
    }
  }
  return false;
}

async function removeEmptyDirAsync(
  dir: string,
  parentInside: string | null,
  ops: Required<RemoveTempAsyncOps>,
  retries: number,
  retryDelayMs: number,
  stopped: () => boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (stopped()) return false;
    try {
      await ops.rmdir(dir);
      return true;
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT') return true;
      if (PERM_CODES.has(code)) {
        if (parentInside) await safeChmodNonLinkAsync(parentInside, DIR_WRITABLE_MODE, ops);
        await safeChmodNonLinkAsync(dir, DIR_WRITABLE_MODE, ops);
        try {
          await ops.rmdir(dir);
          return true;
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT') return true;
          if (attempt >= retries || !RETRY_DIR_CODES.has(code2)) return false;
          await sleepAbortable(retryDelayMs * (attempt + 1), signal);
          continue;
        }
      }
      if (attempt >= retries || !RETRY_DIR_CODES.has(code)) return false;
      await sleepAbortable(retryDelayMs * (attempt + 1), signal);
    }
  }
  return false;
}

async function openDirAsync(
  dir: string,
  ops: Required<RemoveTempAsyncOps>,
  retries: number,
  retryDelayMs: number,
  stopped: () => boolean,
  signal?: AbortSignal,
): Promise<{ kind: 'dir'; handle: fs.Dir } | { kind: 'gone' } | { kind: 'error' }> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (stopped()) return { kind: 'error' };
    try {
      return { kind: 'dir', handle: await ops.opendir(dir) };
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'gone' };
      if (PERM_CODES.has(code)) {
        await safeChmodNonLinkAsync(dir, DIR_WRITABLE_MODE, ops);
        try {
          return { kind: 'dir', handle: await ops.opendir(dir) };
        } catch (e2) {
          const code2 = errCode(e2);
          if (code2 === 'ENOENT' || code2 === 'ENOTDIR') return { kind: 'gone' };
          if (attempt >= retries || !RETRY_FILE_CODES.has(code2)) return { kind: 'error' };
          await sleepAbortable(retryDelayMs * (attempt + 1), signal);
          continue;
        }
      }
      if (attempt >= retries || code !== 'EBUSY') return { kind: 'error' };
      await sleepAbortable(retryDelayMs * (attempt + 1), signal);
    }
  }
  return { kind: 'error' };
}

interface AsyncFrame {
  dir: string;
  parentInside: string | null;
  parentFrame: AsyncFrame | null;
  visited: boolean;
  childFailed: boolean;
}

/**
 * Asynchronously removes a temporary file, link, or directory tree using streaming `opendir` (O(1) open dir handles
 * and O(1) memory for flat large dirs), never following symlinks/junctions or unknown reparse points, clearing
 * read-only attributes with owner-only modes, and supporting abortable cancellation + cooperative pacing (`onStep`).
 */
export async function removeTempPath(target: string, opts: RemoveTempAsyncOptions = {}): Promise<boolean> {
  if (!target) return true;
  const signal = opts.signal;
  const stopped = () => Boolean(signal?.aborted || opts.shouldStop?.());
  if (stopped()) return false;
  const retries = Math.max(0, opts.retries ?? DEFAULT_RETRIES);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const yieldEvery = Math.max(1, opts.yieldEvery ?? DEFAULT_YIELD_EVERY);
  const ops: Required<RemoveTempAsyncOps> = {
    lstat: opts.ops?.lstat ?? fsp.lstat,
    opendir: opts.ops?.opendir ?? fsp.opendir,
    chmod: opts.ops?.chmod ?? fsp.chmod,
    unlink: opts.ops?.unlink ?? fsp.unlink,
    rmdir: opts.ops?.rmdir ?? fsp.rmdir,
  };

  let steps = 0;
  const pace = async () => {
    steps++;
    if (opts.onStep) await opts.onStep();
    else if (steps % yieldEvery === 0) await yieldEventLoop();
  };

  let rootStat: fs.Stats;
  try {
    rootStat = await ops.lstat(target);
  } catch (e) {
    return errCode(e) === 'ENOENT';
  }
  if (!sameIdentity(rootStat, opts.expectedIdentity)) return false;
  if (rootStat.isSymbolicLink()) return removeLinkAsync(target, null, ops, retries, retryDelayMs, stopped, signal);
  if (!rootStat.isDirectory()) return removeFileAsync(target, null, ops, retries, retryDelayMs, stopped, signal);

  let ok = true;
  const stack: AsyncFrame[] = [{ dir: target, parentInside: null, parentFrame: null, visited: false, childFailed: false }];
  const markFailed = (f: AsyncFrame) => {
    ok = false;
    f.childFailed = true;
    if (f.parentFrame) f.parentFrame.childFailed = true;
  };

  while (stack.length > 0) {
    if (stopped()) return false;
    const frame = stack.pop()!;
    if (frame.visited) {
      if (frame.childFailed) {
        if (frame.parentFrame) frame.parentFrame.childFailed = true;
        continue;
      }
      if (!(await removeEmptyDirAsync(frame.dir, frame.parentInside, ops, retries, retryDelayMs, stopped, signal))) {
        markFailed(frame);
      }
      await pace();
      continue;
    }

    // Re-verify right before opening any child directory (narrows TOCTOU window).
    if (frame.parentInside !== null) {
      let st: fs.Stats;
      try {
        st = await ops.lstat(frame.dir);
      } catch (e) {
        if (errCode(e) !== 'ENOENT') markFailed(frame);
        continue;
      }
      if (st.isSymbolicLink()) {
        if (!(await removeLinkAsync(frame.dir, frame.parentInside, ops, retries, retryDelayMs, stopped, signal))) {
          markFailed(frame);
        }
        await pace();
        continue;
      }
      if (!st.isDirectory()) {
        if (!(await removeFileAsync(frame.dir, frame.parentInside, ops, retries, retryDelayMs, stopped, signal))) {
          markFailed(frame);
        }
        await pace();
        continue;
      }
    }

    const opened = await openDirAsync(frame.dir, ops, retries, retryDelayMs, stopped, signal);
    if (opened.kind === 'gone') continue;
    if (opened.kind === 'error') {
      markFailed(frame);
      continue;
    }

    const subdirs: string[] = [];
    try {
      while (true) {
        if (stopped()) return false;
        let e: fs.Dirent | null;
        try {
          e = await opened.handle.read();
        } catch {
          markFailed(frame);
          break;
        }
        if (!e) break;
        const p = path.join(frame.dir, e.name);
        if (e.isSymbolicLink()) {
          let st: fs.Stats;
          try {
            st = await ops.lstat(p);
          } catch (err) {
            if (errCode(err) !== 'ENOENT') markFailed(frame);
            continue;
          }
          if (st.isSymbolicLink()) {
            if (!(await removeLinkAsync(p, frame.dir, ops, retries, retryDelayMs, stopped, signal))) markFailed(frame);
          } else {
            // Non-symlink Windows reparse point: never enter it.
            markFailed(frame);
          }
        } else if (e.isDirectory()) {
          subdirs.push(p);
        } else if (!(await removeFileAsync(p, frame.dir, ops, retries, retryDelayMs, stopped, signal))) {
          markFailed(frame);
        }
        await pace();
      }
    } finally {
      await opened.handle.close().catch(() => undefined);
    }

    if (stopped()) return false;
    frame.visited = true;
    stack.push(frame);
    for (const sub of subdirs) {
      stack.push({ dir: sub, parentInside: frame.dir, parentFrame: frame, visited: false, childFailed: false });
    }
  }

  if (stopped()) return false;
  if (!ok) {
    try {
      await ops.lstat(target);
      return false;
    } catch (e) {
      return errCode(e) === 'ENOENT';
    }
  }
  return true;
}

export type TreeAgeResult = 'old' | 'fresh' | 'uncertain' | 'stopped';

function isFreshStat(st: fs.Stats, cutoffMs: number): boolean {
  if (!Number.isFinite(st.mtimeMs) || st.mtimeMs > cutoffMs) return true;
  if (typeof st.birthtimeMs === 'number' && Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0 && st.birthtimeMs > cutoffMs) {
    return true;
  }
  return false;
}

/**
 * Checks whether a directory tree contains any file or subdirectory fresher than `cutoffMs` (by `mtimeMs` or
 * `birthtimeMs`), without following symlinks/junctions. Returns:
 * - `'old'`: all inspected entries are older than `cutoffMs`;
 * - `'fresh'`: at least one entry is newer than `cutoffMs`;
 * - `'uncertain'`: an entry or directory could not be inspected or is an unknown non-symlink reparse point;
 * - `'stopped'`: cancelled via `signal` / `shouldStop`.
 */
export async function inspectTreeAge(
  target: string,
  cutoffMs: number,
  opts: {
    signal?: AbortSignal;
    shouldStop?: () => boolean;
    onStep?: () => Promise<void>;
    expectedIdentity?: FileIdentity;
  } = {},
): Promise<TreeAgeResult> {
  const stopped = () => Boolean(opts.signal?.aborted || opts.shouldStop?.());
  if (stopped()) return 'stopped';
  let rootStat: fs.Stats;
  try {
    rootStat = await fsp.lstat(target);
  } catch (e) {
    return errCode(e) === 'ENOENT' ? 'uncertain' : 'uncertain';
  }
  if (!sameIdentity(rootStat, opts.expectedIdentity)) return 'uncertain';
  if (rootStat.isSymbolicLink()) return 'uncertain';
  if (isFreshStat(rootStat, cutoffMs)) return 'fresh';
  if (!rootStat.isDirectory()) return 'old';

  const stack: string[] = [target];
  while (stack.length > 0) {
    if (stopped()) return 'stopped';
    const current = stack.pop()!;
    if (current !== target) {
      let dirSt: fs.Stats;
      try {
        dirSt = await fsp.lstat(current);
      } catch {
        return 'uncertain';
      }
      if (dirSt.isSymbolicLink()) continue;
      if (isFreshStat(dirSt, cutoffMs)) return 'fresh';
      if (!dirSt.isDirectory()) continue;
    }

    let handle: fs.Dir;
    try {
      handle = await fsp.opendir(current);
    } catch {
      return 'uncertain';
    }
    const subdirs: string[] = [];
    try {
      while (true) {
        if (stopped()) return 'stopped';
        let e: fs.Dirent | null;
        try {
          e = await handle.read();
        } catch {
          return 'uncertain';
        }
        if (!e) break;
        const p = path.join(current, e.name);
        let st: fs.Stats;
        try {
          st = await fsp.lstat(p);
        } catch {
          return 'uncertain';
        }
        if (e.isSymbolicLink()) {
          // Real symlink/junction: check only the link's own timestamps, never traverse target.
          if (!st.isSymbolicLink()) return 'uncertain';
          if (isFreshStat(st, cutoffMs)) return 'fresh';
        } else {
          if (isFreshStat(st, cutoffMs)) return 'fresh';
          if (st.isDirectory()) subdirs.push(p);
        }
        if (opts.onStep) await opts.onStep();
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    for (const sub of subdirs) stack.push(sub);
  }
  return stopped() ? 'stopped' : 'old';
}
