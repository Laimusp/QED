/**
 * Discord application icon & Rich Presence Art Asset resolver (T-317).
 *
 * Discord Desktop's local IPC (`SET_ACTIVITY`) renders a `?` placeholder when the configured Discord application has no
 * uploaded icon or when `assets.large_image` is not supplied for uploaded Rich Presence Art Assets.
 *
 * Strictly opt-in: does ZERO disk, timer, or network I/O until `configure(true, appId)` is called.
 * Uses only Discord's public unauthenticated metadata endpoints (zero tokens, zero secrets):
 * 1. `GET /api/v10/oauth2/applications/{appId}/assets` → native Rich Presence Art Asset key (preferred).
 * 2. `GET /api/v10/applications/{appId}/rpc` → General Information App Icon hash → Discord CDN URL
 *    (`https://cdn.discordapp.com/app-icons/{appId}/{hash}.png?size=512`), accepted natively by Discord IPC.
 *
 * While no icon is uploaded (`status: 'missing'`), polls periodically so uploading an icon in Discord Developer Portal
 * applies automatically without restarting QED.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DiscordIconStatus } from '../../shared/api.js';
import { writeFileAtomic } from '../../shared/store.js';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';
export const DISCORD_CDN_BASE = 'https://cdn.discordapp.com';

/** Re-verify a resolved icon at most once per hour. */
export const APP_ICON_TTL_MS = 60 * 60_000;
/** Poll every 30 s while the app has no uploaded icon so portal uploads take effect live. */
export const APP_ICON_MISSING_POLL_MS = 30_000;
/** Retry transient network failures after 5 minutes. */
export const APP_ICON_RETRY_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;

const APP_ICON_HASH_RE = /^[a-zA-Z0-9_-]{4,128}$/;

export type AppIconSource = 'asset' | 'app-icon' | null;

export interface AppIconFetchResult {
  ok: boolean;
  status: number;
  json?: unknown;
}

export type AppIconFetcher = (url: string, signal: AbortSignal) => Promise<AppIconFetchResult>;

export interface AppIconSnapshot {
  status: DiscordIconStatus;
  largeImage: string | null;
  source: AppIconSource;
}

interface AppIconCacheFile {
  version: 1;
  app_id: string;
  fetched_at: number;
  status: DiscordIconStatus;
  large_image: string | null;
  source: AppIconSource;
}

export interface DiscordAppIconOptions {
  /** Cache file path (`~/.qed/discord-app-icon.json`). */
  file: string;
  log?: (line: string) => void;
  now?: () => number;
  apiBase?: string;
  ttlMs?: number;
  missingPollMs?: number;
  retryMs?: number;
  fetchJson?: AppIconFetcher;
  onChange?: (snap: AppIconSnapshot) => void;
}

export function appIconCachePath(settingsFile: string): string {
  return path.join(path.dirname(settingsFile), 'discord-app-icon.json');
}

/** Builds the official Discord CDN URL for an application's General Information App Icon. */
export function discordAppIconUrl(appId: string, iconHash: string): string {
  const hash = iconHash.trim();
  const ext = hash.startsWith('a_') ? 'gif' : 'png';
  return `${DISCORD_CDN_BASE}/app-icons/${encodeURIComponent(appId)}/${encodeURIComponent(hash)}.${ext}?size=512`;
}

/**
 * Picks the best Rich Presence Art Asset key from `GET /oauth2/applications/{appId}/assets`.
 * Prefers `qed`, `qed*`, `*qed*`, `logo*`/`icon*`, otherwise the first uploaded asset.
 */
export function pickRichPresenceAsset(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const names: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (obj.type !== undefined && obj.type !== 1) continue;
    if (typeof obj.name !== 'string') continue;
    const clean = obj.name.trim();
    if (!clean || clean.length > 128 || /[\u0000-\u001f\u007f]/.test(clean)) continue;
    names.push(clean);
  }
  if (!names.length) return null;

  const byLow = (pred: (low: string) => boolean): string | undefined => names.find((n) => pred(n.toLowerCase()));
  return (
    byLow((l) => l === 'qed') ??
    byLow((l) => l.startsWith('qed')) ??
    byLow((l) => l.includes('qed')) ??
    byLow((l) => l === 'logo' || l === 'icon' || l.startsWith('logo') || l.startsWith('icon')) ??
    names[0]
  );
}

/** Extracts a validated App Icon hash from `GET /applications/{appId}/rpc`; null when absent or invalid. */
export function extractAppIconHash(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const icon = (raw as Record<string, unknown>).icon;
  if (typeof icon !== 'string') return null;
  const clean = icon.trim();
  return APP_ICON_HASH_RE.test(clean) ? clean : null;
}

async function defaultFetchJson(url: string, signal: AbortSignal): Promise<AppIconFetchResult> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: res.status };
  }
  const json = await res.json();
  return { ok: true, status: res.status, json };
}

/**
 * Resolves and caches the Discord application's Rich Presence `large_image` (Art Asset key or App Icon CDN URL).
 * Completely dormant while disabled or without an Application ID.
 */
export class DiscordAppIconResolver {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly apiBase: string;
  private readonly ttlMs: number;
  private readonly missingPollMs: number;
  private readonly retryMs: number;
  private readonly fetchJson: AppIconFetcher;
  private onChange: (snap: AppIconSnapshot) => void;

  private enabled = false;
  private appId: string | null = null;
  private status: DiscordIconStatus = 'unknown';
  private largeImageValue: string | null = null;
  private source: AppIconSource = null;
  private fetchedAt = 0;

  private gen = 0;
  private inflight: { gen: number; ac: AbortController; promise: Promise<AppIconSnapshot> } | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: DiscordAppIconOptions) {
    this.file = opts.file;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.apiBase = (opts.apiBase ?? DISCORD_API_BASE).replace(/\/+$/, '');
    this.ttlMs = opts.ttlMs ?? APP_ICON_TTL_MS;
    this.missingPollMs = opts.missingPollMs ?? APP_ICON_MISSING_POLL_MS;
    this.retryMs = opts.retryMs ?? APP_ICON_RETRY_MS;
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.onChange = opts.onChange ?? (() => {});
  }

  /** Current resolved `assets.large_image` string (Art Asset key or CDN URL); null when unknown or missing. */
  largeImage(): string | null {
    return this.enabled ? this.largeImageValue : null;
  }

  /** Current icon resolution state (`unknown` / `ok` / `missing`). */
  getStatus(): DiscordIconStatus {
    return this.enabled ? this.status : 'unknown';
  }

  snapshot(): AppIconSnapshot {
    return {
      status: this.getStatus(),
      largeImage: this.largeImage(),
      source: this.enabled ? this.source : null,
    };
  }

  /** Attaches/replaces the change listener (used by PresenceService when a test injects a custom resolver). */
  setOnChange(listener: (snap: AppIconSnapshot) => void): void {
    this.onChange = listener;
  }

  /** Enables/disables resolution or switches Application ID. Zero I/O when disabled or without ID. */
  configure(enabled: boolean, appId: string | null): void {
    const cleanId = enabled ? appId?.trim() || null : null;
    const nextEnabled = enabled && cleanId !== null;
    if (this.enabled === nextEnabled && this.appId === cleanId) return;

    this.cancelPending();
    this.gen++;
    this.enabled = nextEnabled;
    this.appId = cleanId;
    this.fetchedAt = 0;

    if (!nextEnabled || !cleanId) {
      this.applyState('unknown', null, null);
      return;
    }

    // Load matching cache from disk so startup pushes the icon immediately without waiting for network
    const cached = this.readCacheFor(cleanId);
    if (cached) {
      this.fetchedAt = cached.fetched_at;
      this.applyState(cached.status, cached.large_image, cached.source);
      const age = this.now() - cached.fetched_at;
      const limit = cached.status === 'ok' ? this.ttlMs : this.missingPollMs;
      if (age >= 0 && age < limit) {
        this.scheduleNext(limit - age);
        return;
      }
    } else {
      this.applyState('unknown', null, null);
    }

    void this.refresh();
  }

  /** Forces an immediate re-check against Discord's public API (coalesces concurrent calls). */
  async refresh(): Promise<AppIconSnapshot> {
    if (!this.enabled || !this.appId) return this.snapshot();
    if (this.inflight && this.inflight.gen === this.gen) return this.inflight.promise;

    this.clearTimer();
    const targetGen = this.gen;
    const targetAppId = this.appId;
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    timeout.unref?.();

    const promise = (async (): Promise<AppIconSnapshot> => {
      try {
        const assetsUrl = `${this.apiBase}/oauth2/applications/${encodeURIComponent(targetAppId)}/assets`;
        const rpcUrl = `${this.apiBase}/applications/${encodeURIComponent(targetAppId)}/rpc`;
        const [assetsRes, rpcRes] = await Promise.allSettled([
          this.fetchJson(assetsUrl, ac.signal),
          this.fetchJson(rpcUrl, ac.signal),
        ]);

        if (!this.enabled || this.gen !== targetGen || this.appId !== targetAppId) {
          return this.snapshot();
        }

        const assetsVal = assetsRes.status === 'fulfilled' ? assetsRes.value : null;
        const rpcVal = rpcRes.status === 'fulfilled' ? rpcRes.value : null;

        const assetKey = assetsVal?.ok ? pickRichPresenceAsset(assetsVal.json) : null;
        const iconHash = rpcVal?.ok ? extractAppIconHash(rpcVal.json) : null;

        if (assetKey) {
          this.fetchedAt = this.now();
          this.writeCache(targetAppId, 'ok', assetKey, 'asset');
          this.applyState('ok', assetKey, 'asset');
          this.scheduleNext(this.ttlMs);
          return this.snapshot();
        }

        if (iconHash) {
          const url = discordAppIconUrl(targetAppId, iconHash);
          this.fetchedAt = this.now();
          this.writeCache(targetAppId, 'ok', url, 'app-icon');
          this.applyState('ok', url, 'app-icon');
          this.scheduleNext(this.ttlMs);
          return this.snapshot();
        }

        if (assetsVal?.ok && rpcVal?.ok) {
          this.fetchedAt = this.now();
          this.writeCache(targetAppId, 'missing', null, null);
          this.applyState('missing', null, null);
          this.scheduleNext(this.missingPollMs);
          return this.snapshot();
        }

        // Network error or non-200 response: preserve any already-working cached icon, otherwise keep 'unknown'
        if (this.status !== 'ok') {
          this.applyState('unknown', null, null);
        }
        this.scheduleNext(this.retryMs);
        return this.snapshot();
      } catch (e) {
        if (!ac.signal.aborted && this.enabled && this.gen === targetGen) {
          this.log(`статус Discord: не удалось проверить значок приложения — ${(e as Error).message}`);
          this.scheduleNext(this.retryMs);
        }
        return this.snapshot();
      } finally {
        clearTimeout(timeout);
        if (this.inflight?.ac === ac) this.inflight = null;
      }
    })();

    this.inflight = { gen: targetGen, ac, promise };
    return promise;
  }

  /** Stops polling timers and aborts any in-flight request. */
  stop(): void {
    this.cancelPending();
    this.gen++;
    this.enabled = false;
    this.appId = null;
    this.status = 'unknown';
    this.largeImageValue = null;
    this.source = null;
    this.fetchedAt = 0;
  }

  private applyState(status: DiscordIconStatus, largeImage: string | null, source: AppIconSource): void {
    const changed = this.status !== status || this.largeImageValue !== largeImage || this.source !== source;
    this.status = status;
    this.largeImageValue = largeImage;
    this.source = source;
    if (changed) this.onChange(this.snapshot());
  }

  private scheduleNext(delayMs: number): void {
    if (!this.enabled || !this.appId) return;
    this.clearTimer();
    const targetGen = this.gen;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.enabled || this.gen !== targetGen) return;
      void this.refresh();
    }, Math.max(50, delayMs));
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private cancelPending(): void {
    this.clearTimer();
    if (this.inflight) {
      this.inflight.ac.abort();
      this.inflight = null;
    }
  }

  private readCacheFor(appId: string): AppIconCacheFile | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<AppIconCacheFile>;
      if (!raw || raw.version !== 1 || raw.app_id !== appId) return null;
      if (raw.status !== 'ok' && raw.status !== 'missing') return null;
      const fetchedAt = typeof raw.fetched_at === 'number' && Number.isFinite(raw.fetched_at) ? raw.fetched_at : 0;
      const largeImage = typeof raw.large_image === 'string' && raw.large_image.trim() ? raw.large_image.trim() : null;
      const source: AppIconSource = raw.source === 'asset' || raw.source === 'app-icon' ? raw.source : null;
      if (raw.status === 'ok' && !largeImage) return null;
      return {
        version: 1,
        app_id: appId,
        fetched_at: fetchedAt,
        status: raw.status,
        large_image: raw.status === 'ok' ? largeImage : null,
        source: raw.status === 'ok' ? source : null,
      };
    } catch {
      return null;
    }
  }

  private writeCache(appId: string, status: DiscordIconStatus, largeImage: string | null, source: AppIconSource): void {
    const payload: AppIconCacheFile = {
      version: 1,
      app_id: appId,
      fetched_at: this.fetchedAt,
      status,
      large_image: largeImage,
      source,
    };
    try {
      writeFileAtomic(this.file, JSON.stringify(payload));
    } catch (e) {
      this.log(`статус Discord: кэш значка не записан — ${(e as Error).message}`);
    }
  }
}
