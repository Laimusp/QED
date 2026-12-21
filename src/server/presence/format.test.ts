import { describe, expect, it } from 'vitest';
import type { WorkPresenceSnapshot } from '../../shared/api.js';
import { formatDiscordActivity } from './format.js';

function snap(overrides: Partial<WorkPresenceSnapshot> = {}): WorkPresenceSnapshot {
  return {
    enabled: true,
    mode: 'writing',
    device: 'pc',
    active_chats: 2,
    active_agents: 1,
    project: null,
    session_started_at: 1_760_000_000_000,
    today_active_ms: 2 * 3600_000 + 15 * 60_000,
    today_committed_ms: 2 * 3600_000 + 15 * 60_000,
    game_name: null,
    discord_status: 'connected',
    discord_error: null,
    updated_at: '2026-12-18T10:00:00.000Z',
    ...overrides,
  };
}

describe('Discord Rich Presence payload formatting & privacy (T-316)', () => {
  it('returns null when disabled, idle, or in a foreground game', () => {
    expect(formatDiscordActivity(snap({ enabled: false }))).toBeNull();
    expect(formatDiscordActivity(snap({ mode: 'idle' }))).toBeNull();
    expect(formatDiscordActivity(snap({ mode: 'game', game_name: 'Hades' }))).toBeNull();
  });

  it('hides project name by default and formats mode, device badge, Russian plurals, daily duration, and startTimestamp in seconds', () => {
    const a = formatDiscordActivity(snap());
    expect(a).toEqual({
      type: 0,
      details: 'Пишет в QED · 🖥️ ПК',
      state: '2 чата · 1 агент · за день 2 ч 15 мин',
      timestamps: { start: 1_760_000_000 },
    });
  });

  it('includes project name only when explicitly provided (whitelisted) and formats remote device badges', () => {
    const mac = formatDiscordActivity(
      snap({ mode: 'waiting_agents', device: 'mac', project: 'QED', active_chats: 1, active_agents: 3, today_active_ms: 45 * 60_000 }),
    );
    expect(mac).toEqual({
      type: 0,
      details: 'Ждёт агентов · QED · 💻 Mac',
      state: '1 чат · 3 агента · за день 45 мин',
      timestamps: { start: 1_760_000_000 },
    });

    const android = formatDiscordActivity(
      snap({ mode: 'reviewing', device: 'android', project: null, active_chats: 5, active_agents: 0, today_active_ms: 30_000 }),
    );
    expect(android).toEqual({
      type: 0,
      details: 'Разбирает ответы · 📱 Android',
      state: '5 чатов · за день < 1 мин',
      timestamps: { start: 1_760_000_000 },
    });
  });

  it('clamps overly long fields to Discord 128-character limit and omits timestamps when session_started_at is null', () => {
    const a = formatDiscordActivity(snap({ project: 'Очень длинное название проекта '.repeat(10), session_started_at: null }));
    expect(a).not.toBeNull();
    expect(a!.details.length).toBeLessThanOrEqual(128);
    expect(a!.details.endsWith('…')).toBe(true);
    expect(a!.timestamps).toBeUndefined();
    expect(a!.assets).toBeUndefined();
  });

  it('includes assets.large_image and privacy-safe large_text when an icon key or CDN URL is provided (T-317)', () => {
    const withKey = formatDiscordActivity(snap(), 'qed_logo');
    expect(withKey?.assets).toEqual({ large_image: 'qed_logo', large_text: 'QED' });

    const cdnUrl = 'https://cdn.discordapp.com/app-icons/123456789012345678/abc123def456.png?size=512';
    const withUrl = formatDiscordActivity(snap(), `  ${cdnUrl}  `);
    expect(withUrl?.assets).toEqual({ large_image: cdnUrl, large_text: 'QED' });

    expect(formatDiscordActivity(snap(), '   ')?.assets).toBeUndefined();
  });
});
