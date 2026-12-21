import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DiscordAppIconResolver,
  discordAppIconUrl,
  extractAppIconHash,
  pickRichPresenceAsset,
  type AppIconFetchResult,
  type AppIconSnapshot,
} from './appicon.js';

describe('DiscordAppIconResolver (T-317)', () => {
  let tmpDir: string;
  let cacheFile: string;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-appicon-'));
    cacheFile = path.join(tmpDir, 'discord-app-icon.json');
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prefers qed-named Art Assets, falls back to logo/icon, else first uploaded asset', () => {
    expect(pickRichPresenceAsset([])).toBeNull();
    expect(pickRichPresenceAsset([{ id: '1', type: 1, name: 'other' }, { id: '2', type: 1, name: 'QED' }])).toBe('QED');
    expect(pickRichPresenceAsset([{ id: '1', type: 1, name: 'banner' }, { id: '2', type: 1, name: 'qed_icon' }])).toBe('qed_icon');
    expect(pickRichPresenceAsset([{ id: '1', type: 1, name: 'banner' }, { id: '2', type: 1, name: 'icon-512' }])).toBe('icon-512');
    expect(pickRichPresenceAsset([{ id: '1', type: 1, name: 'custom_art' }])).toBe('custom_art');
  });

  it('builds static PNG and animated GIF Discord App Icon CDN URLs', () => {
    expect(extractAppIconHash({ icon: 'abc123def456' })).toBe('abc123def456');
    expect(extractAppIconHash({ icon: null })).toBeNull();
    expect(extractAppIconHash({ icon: '../bad' })).toBeNull();

    expect(discordAppIconUrl('123456789012345678', 'abc123def456')).toBe(
      'https://cdn.discordapp.com/app-icons/123456789012345678/abc123def456.png?size=512',
    );
    expect(discordAppIconUrl('123456789012345678', 'a_abc123def456')).toBe(
      'https://cdn.discordapp.com/app-icons/123456789012345678/a_abc123def456.gif?size=512',
    );
  });

  it('does zero disk or network I/O while disabled or without Application ID', () => {
    const fetchJson = vi.fn();
    const resolver = new DiscordAppIconResolver({ file: cacheFile, fetchJson });
    expect(resolver.snapshot()).toEqual({ status: 'unknown', largeImage: null, source: null });
    resolver.configure(false, '123456789012345678');
    resolver.configure(true, null);
    expect(fetchJson).not.toHaveBeenCalled();
    expect(fs.existsSync(cacheFile)).toBe(false);
    resolver.stop();
  });

  it('prefers uploaded Rich Presence Art Asset over General Information App Icon', async () => {
    const changes: AppIconSnapshot[] = [];
    const fetchJson = vi.fn(async (url: string): Promise<AppIconFetchResult> => {
      if (url.endsWith('/assets')) return { ok: true, status: 200, json: [{ id: '1', type: 1, name: 'qed_logo' }] };
      return { ok: true, status: 200, json: { id: '123456789012345678', icon: 'hash12345' } };
    });

    const resolver = new DiscordAppIconResolver({
      file: cacheFile,
      fetchJson,
      onChange: (s) => changes.push(s),
    });
    resolver.configure(true, '123456789012345678');
    await resolver.refresh();

    expect(resolver.snapshot()).toEqual({ status: 'ok', largeImage: 'qed_logo', source: 'asset' });
    expect(changes.at(-1)).toEqual({ status: 'ok', largeImage: 'qed_logo', source: 'asset' });
    expect(fs.existsSync(cacheFile)).toBe(true);
    resolver.stop();
  });

  it('falls back to General Information App Icon CDN URL when no Art Assets exist', async () => {
    const fetchJson = vi.fn(async (url: string): Promise<AppIconFetchResult> => {
      if (url.endsWith('/assets')) return { ok: true, status: 200, json: [] };
      return { ok: true, status: 200, json: { id: '123456789012345678', icon: 'deadbeef01' } };
    });

    const resolver = new DiscordAppIconResolver({ file: cacheFile, fetchJson });
    resolver.configure(true, '123456789012345678');
    await resolver.refresh();

    expect(resolver.snapshot()).toEqual({
      status: 'ok',
      largeImage: 'https://cdn.discordapp.com/app-icons/123456789012345678/deadbeef01.png?size=512',
      source: 'app-icon',
    });
    resolver.stop();
  });

  it('reports missing when both Art Assets and App Icon are absent, and automatically picks up an uploaded icon on poll', async () => {
    let uploaded = false;
    const changes: AppIconSnapshot[] = [];
    const fetchJson = vi.fn(async (url: string): Promise<AppIconFetchResult> => {
      if (url.endsWith('/assets')) return { ok: true, status: 200, json: [] };
      return { ok: true, status: 200, json: { id: '123456789012345678', icon: uploaded ? 'newicon999' : null } };
    });

    const resolver = new DiscordAppIconResolver({
      file: cacheFile,
      fetchJson,
      missingPollMs: 30_000,
      onChange: (s) => changes.push(s),
    });

    resolver.configure(true, '123456789012345678');
    await resolver.refresh();
    expect(resolver.snapshot()).toEqual({ status: 'missing', largeImage: null, source: null });

    // User uploads App Icon in Discord Developer Portal → next poll picks it up automatically
    uploaded = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resolver.snapshot()).toEqual({
      status: 'ok',
      largeImage: 'https://cdn.discordapp.com/app-icons/123456789012345678/newicon999.png?size=512',
      source: 'app-icon',
    });
    expect(changes.map((c) => c.status)).toEqual(['missing', 'ok']);
    resolver.stop();
  });

  it('keeps status unknown on network error (never falsely reports missing) and restores fresh disk cache on restart', async () => {
    let now = 1_000_000;
    const offline = new DiscordAppIconResolver({
      file: cacheFile,
      now: () => now,
      fetchJson: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    offline.configure(true, '123456789012345678');
    await offline.refresh();
    expect(offline.snapshot()).toEqual({ status: 'unknown', largeImage: null, source: null });
    offline.stop();

    // Populate cache via a successful resolver
    const onlineFetch = vi.fn(async (url: string): Promise<AppIconFetchResult> => {
      if (url.endsWith('/assets')) return { ok: true, status: 200, json: [{ id: '1', type: 1, name: 'qed' }] };
      return { ok: true, status: 200, json: { id: '123456789012345678', icon: null } };
    });
    const first = new DiscordAppIconResolver({ file: cacheFile, now: () => now, fetchJson: onlineFetch });
    first.configure(true, '123456789012345678');
    await first.refresh();
    first.stop();

    // Restart within TTL → loads from disk immediately with zero network fetch
    now += 60_000;
    const secondFetch = vi.fn();
    const second = new DiscordAppIconResolver({ file: cacheFile, now: () => now, fetchJson: secondFetch });
    second.configure(true, '123456789012345678');
    expect(second.snapshot()).toEqual({ status: 'ok', largeImage: 'qed', source: 'asset' });
    expect(secondFetch).not.toHaveBeenCalled();
    second.stop();
  });
});
