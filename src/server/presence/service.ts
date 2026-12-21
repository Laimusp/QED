/**
 * PresenceService (T-316): orchestrates `WorkTracker` + `Win32OsMonitor` + `DiscordDetectableCache` +
 * `DiscordIpcClient` + `formatDiscordActivity`.
 *
 * Strictly opt-in:
 * - While `BoardSettings.discord_presence` is false (the default), NO Discord IPC pipe is opened, NO OS window/idle
 *   monitor is spawned, and NO Discord detectable catalog HTTP fetch is made.
 * - Toggling `discord_presence` on/off in Settings applies live via `poke()`.
 * - Provides `snapshot()` as a unified state source for `GET /api/presence`, Settings UI, Discord Rich Presence,
 *   and future Telegram status output.
 */
import path from 'node:path';
import type { BoardSettings, HookEvent, PresenceClientKind, SessionInfo, SessionState, WorkPresenceSnapshot } from '../../shared/api.js';
import { isPresenceClientKind } from '../../shared/api.js';
import { rootKey } from '../state.js';
import { DiscordAppIconResolver, appIconCachePath } from './appicon.js';
import { DiscordDetectableCache, detectableCachePath } from './detectable.js';
import { formatDiscordActivity } from './format.js';
import { DiscordIpcClient } from './ipc.js';
import { WorkTracker, isSystemPromptPayload, presenceStatePath, type ActiveCounts, type HumanActionKind } from './tracker.js';
import { Win32OsMonitor, classifyForegroundGame, type OsMonitor, type OsSample } from './win32.js';

/** Periodic tracker re-evaluation interval (catches expirations, reading tail end, midnight rollover). */
export const PRESENCE_TICK_MS = 5_000;

export interface PresenceHost {
  settings(): Pick<
    BoardSettings,
    'discord_presence' | 'discord_app_id' | 'discord_project_whitelist' | 'discord_games_extra' | 'discord_games_ignore'
  >;
  /** Settings file path (`~/.qed/settings.json` — sibling files keep state & cache isolated in tests). */
  settingsFile: string;
  /** Resolves a project's display name for `repoRoot` (`app.projects.name(root)`). */
  projectName(root: string): string;
  /** Returns active chat/agent counts given anchored top-level session IDs. */
  counts(anchoredIds: ReadonlySet<string>): ActiveCounts;
  /** Looks up paired device metadata (name, mini-agent OS) to infer coarse device kind when client didn't send it. */
  deviceMeta?(deviceId: string): { name: string; os?: string } | null;
  log(line: string): void;
  now?: () => number;
  tickMs?: number;
  /** Injectable test doubles (tests never touch real Windows APIs, Discord pipes or network). */
  osMonitor?: (onSample: (s: OsSample) => void) => OsMonitor;
  ipc?: DiscordIpcClient;
  detectable?: DiscordDetectableCache;
  appIcon?: DiscordAppIconResolver;
}

/** Infers coarse device kind (`pc` / `mac` / `android` / `ios` / `device`) from device metadata + optional hint. */
export function inferClientKind(
  deviceId: string | null | undefined,
  explicit?: unknown,
  meta?: { name?: string; os?: string } | null,
): PresenceClientKind {
  if (!deviceId) return 'pc';
  if (isPresenceClientKind(explicit) && explicit !== 'pc') return explicit;
  if (meta?.os === 'macos') return 'mac';
  const name = (meta?.name ?? '').toLowerCase();
  if (/\b(mac|macbook|imac|macos|osx)\b/i.test(name)) return 'mac';
  if (/\b(iphone|ipad|ios)\b/i.test(name)) return 'ios';
  if (/\b(android|pixel|samsung|galaxy|xiaomi|redmi|poco|oneplus|huawei|honor|realme|nothing|phone|телефон)\b/i.test(name)) return 'android';
  return 'device';
}

export class PresenceService {
  readonly tracker: WorkTracker;
  private readonly host: PresenceHost;
  private readonly now: () => number;
  private readonly tickMs: number;
  private readonly osMonitor: OsMonitor;
  private readonly ipc: DiscordIpcClient;
  private readonly detectable: DiscordDetectableCache;
  private readonly appIcon: DiscordAppIconResolver;

  private started = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private lastKnownClientByDevice = new Map<string, PresenceClientKind>();

  constructor(host: PresenceHost) {
    this.host = host;
    this.now = host.now ?? Date.now;
    this.tickMs = host.tickMs ?? PRESENCE_TICK_MS;

    this.tracker = new WorkTracker({
      stateFile: presenceStatePath(host.settingsFile),
      now: this.now,
      log: host.log,
      resolveWhitelistedProject: (repoRoot) => this.resolveWhitelistedProject(repoRoot),
      counts: (ids) => host.counts(ids),
    });

    this.detectable =
      host.detectable ??
      new DiscordDetectableCache({
        file: detectableCachePath(host.settingsFile),
        log: host.log,
        now: this.now,
      });

    this.ipc =
      host.ipc ??
      new DiscordIpcClient({
        log: host.log,
        now: this.now,
        onStatus: (status, err) => this.tracker.setDiscordStatus(status, err),
      });

    this.appIcon =
      host.appIcon ??
      new DiscordAppIconResolver({
        file: appIconCachePath(host.settingsFile),
        log: host.log,
        now: this.now,
      });
    this.appIcon.setOnChange((snap) => {
      this.tracker.setDiscordIcon(snap.status);
      if (this.tracker.isEnabled()) this.syncDiscord(this.tracker.snapshot());
    });

    this.osMonitor = host.osMonitor
      ? host.osMonitor((sample) => this.handleOsSample(sample))
      : new Win32OsMonitor({
          onSample: (sample) => this.handleOsSample(sample),
          log: host.log,
          now: this.now,
        });
  }

  /** Starts the service (still stays completely dormant while `discord_presence` is false). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.applySettings();
  }

  /** Re-reads settings live after `PATCH /api/settings` (starts/stops OS monitor, cache and IPC immediately). */
  poke(): void {
    if (!this.started) return;
    this.applySettings();
  }

  /** Stops all monitors, clears Discord activity, closes IPC pipe and flushes daily totals to disk. */
  stop(): void {
    this.started = false;
    this.stopTick();
    this.osMonitor.stop();
    this.detectable.stop();
    this.appIcon.stop();
    this.ipc.stop();
    this.tracker.flush();
  }

  /** Unified live state snapshot (`GET /api/presence`). */
  snapshot(): WorkPresenceSnapshot {
    if (this.tracker.isEnabled()) {
      const rpc = this.ipc.getStatus();
      this.tracker.setDiscordStatus(rpc.status, rpc.error);
      this.tracker.setDiscordIcon(this.appIcon.getStatus());
      this.tracker.tick();
    }
    return this.tracker.snapshot();
  }

  /** Forces an immediate re-check of the Discord app's uploaded icon / Art Assets (`GET /api/presence?refresh=1`). */
  async refreshIcon(): Promise<void> {
    if (!this.tracker.isEnabled()) return;
    const res = await this.appIcon.refresh();
    this.tracker.setDiscordIcon(res.status);
    this.syncDiscord(this.tracker.snapshot());
  }

  // ---------- human & server event hooks --------------------------------------------------------

  /** Records a live human action from PC (`deviceId = null`) or paired device (`deviceId = string`). */
  onHumanAction(opts: {
    kind: HumanActionKind;
    deviceId: string | null | undefined;
    sessionId?: string | null;
    repoRoot?: string | null;
    anchorSession?: boolean;
  }): void {
    if (!this.tracker.isEnabled()) return;
    const device = this.deviceKind(opts.deviceId);
    const snap = this.tracker.recordHumanAction({
      kind: opts.kind,
      device,
      sessionId: opts.sessionId,
      repoRoot: opts.repoRoot,
      anchorSession: opts.anchorSession,
    });
    this.syncDiscord(snap);
  }

  /** Records WebSocket board visibility / focus / trusted-input pulse from PC or paired device. */
  onBoardPresence(opts: {
    connId: string;
    deviceId: string | null | undefined;
    visible: boolean;
    focused?: boolean;
    active?: boolean;
    client?: PresenceClientKind;
    repoRoot?: string | null;
  }): void {
    if (opts.deviceId && opts.client && opts.client !== 'pc') {
      this.lastKnownClientByDevice.set(opts.deviceId, opts.client);
    }
    if (!this.tracker.isEnabled()) return;
    const device = this.deviceKind(opts.deviceId, opts.client);
    const snap = this.tracker.recordBoardPresence({
      connId: opts.connId,
      device,
      visible: opts.visible,
      focused: opts.focused,
      active: opts.active,
      repoRoot: opts.repoRoot,
    });
    this.syncDiscord(snap);
  }

  /** Removes a closed WebSocket board connection. */
  onBoardDisconnected(connId: string): void {
    this.tracker.removeBoardConnection(connId);
    if (this.tracker.isEnabled()) this.syncDiscord(this.tracker.snapshot());
  }

  /** Marks server-injected system input (`ReviewService`, `MergeQueue`, `timer: true`) so it never activates status. */
  markSystemInput(sessionId: string): void {
    this.tracker.markSystemInput(sessionId);
  }

  /** Feeds a Claude Code hook event (never activates status; only updates already human-anchored turns). */
  onSessionHook(opts: {
    info: SessionInfo;
    event: HookEvent;
    payload: Record<string, unknown>;
    repoRoot: string | null;
    hasSessionCrons: boolean;
    isTaskNotification: boolean;
  }): void {
    if (!this.tracker.isEnabled()) return;
    const isSubagent =
      !!opts.info.parent_session ||
      opts.payload.qed_subagent === true ||
      (typeof opts.payload.agent_id === 'string' && opts.payload.agent_id !== '');
    this.tracker.onSessionHook({
      sessionId: opts.info.session_id,
      event: opts.event,
      state: opts.info.state,
      isSubagent,
      isTaskNotification: opts.isTaskNotification,
      isSystemMessage: isSystemPromptPayload(opts.payload),
      hasSessionCrons: opts.hasSessionCrons,
      backgroundKinds: opts.info.background_kinds,
      repoRoot: opts.repoRoot,
    });
    this.syncDiscord(this.tracker.snapshot());
  }

  /** Feeds a session state transition (Codex / Antigravity / server publish). Never activates status. */
  onSessionStateChanged(opts: {
    info: SessionInfo;
    repoRoot: string | null;
    hasSchedule?: boolean;
  }): void {
    if (!this.tracker.isEnabled()) return;
    this.tracker.onSessionStateChanged({
      sessionId: opts.info.session_id,
      state: opts.info.state,
      isSubagent: !!opts.info.parent_session,
      isAsleep: !!opts.info.asleep,
      hasSchedule: opts.hasSchedule,
      backgroundKinds: opts.info.background_kinds,
      repoRoot: opts.repoRoot,
    });
    this.syncDiscord(this.tracker.snapshot());
  }

  /** Cleans up tracking when a session ends or is killed. */
  onSessionEnded(sessionId: string): void {
    this.tracker.onSessionEnded(sessionId);
    if (this.tracker.isEnabled()) this.syncDiscord(this.tracker.snapshot());
  }

  /** Called on automatic LimitSleepGate wake (`why === 'reset'`). Never activates status. */
  onAutoWakeFromLimit(): void {
    this.tracker.onAutoWakeFromLimit();
    if (this.tracker.isEnabled()) this.syncDiscord(this.tracker.snapshot());
  }

  // ---------- internal wiring -------------------------------------------------------------------

  private applySettings(): void {
    const cfg = this.host.settings();
    if (!cfg.discord_presence) {
      this.stopTick();
      this.osMonitor.stop();
      this.detectable.stop();
      this.appIcon.configure(false, null);
      this.ipc.configure(false, null);
      this.tracker.setEnabled(false);
      return;
    }

    this.tracker.setEnabled(true);
    this.detectable.start();
    this.osMonitor.start();
    this.appIcon.configure(true, cfg.discord_app_id);
    this.ipc.configure(true, cfg.discord_app_id);
    const rpc = this.ipc.getStatus();
    this.tracker.setDiscordStatus(rpc.status, rpc.error);
    this.tracker.setDiscordIcon(this.appIcon.getStatus());
    this.startTick();
    this.syncDiscord(this.tracker.snapshot());
  }

  private startTick(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      if (!this.tracker.isEnabled()) return;
      const snap = this.tracker.tick();
      this.syncDiscord(snap);
    }, this.tickMs);
    this.tickTimer.unref?.();
  }

  private stopTick(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private handleOsSample(sample: OsSample): void {
    if (!this.tracker.isEnabled()) return;
    const cfg = this.host.settings();
    const game = classifyForegroundGame(
      sample,
      { extraGames: cfg.discord_games_extra, ignoreGames: cfg.discord_games_ignore },
      this.detectable,
    );
    const snap = this.tracker.onOsSample(sample, game);
    this.syncDiscord(snap);
  }

  private syncDiscord(snap: WorkPresenceSnapshot): void {
    const activity = formatDiscordActivity(snap, this.appIcon.largeImage());
    const modeKey = activity ? `${snap.mode}|${snap.device ?? ''}|${snap.project ?? ''}|${activity.assets?.large_image ?? ''}` : 'clear';
    this.ipc.setActivity(activity, modeKey);
  }

  private deviceKind(deviceId: string | null | undefined, explicit?: PresenceClientKind): PresenceClientKind {
    if (!deviceId) return 'pc';
    const remembered = explicit ?? this.lastKnownClientByDevice.get(deviceId);
    const meta = this.host.deviceMeta?.(deviceId) ?? null;
    return inferClientKind(deviceId, remembered, meta);
  }

  private resolveWhitelistedProject(repoRoot: string | null): string | null {
    if (!repoRoot) return null;
    const cfg = this.host.settings();
    if (!cfg.discord_project_whitelist.length) return null;
    const key = rootKey(repoRoot);
    const displayName = this.host.projectName(repoRoot);
    const folderName = path.basename(repoRoot);
    const displayLow = displayName.toLowerCase();
    const folderLow = folderName.toLowerCase();

    for (const entry of cfg.discord_project_whitelist) {
      const clean = entry.trim();
      if (!clean) continue;
      if (path.isAbsolute(clean) && rootKey(clean) === key) return displayName;
      const low = clean.toLowerCase();
      if (low === displayLow || low === folderLow) return displayName;
    }
    return null;
  }
}
