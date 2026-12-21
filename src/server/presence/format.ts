/**
 * Pure Discord Rich Presence payload formatter with privacy-by-default guarantees (T-316).
 *
 * Publishes ONLY:
 * - work mode («Пишет в QED» / «Ждёт агентов» / «Разбирает ответы»);
 * - optional whitelisted project name (strictly null unless explicitly allowed by user);
 * - coarse device badge (ПК / Mac / Android / iPhone / Устройство);
 * - active chat & agent counters;
 * - session startTimestamp (seconds) and clean daily duration.
 *
 * NEVER publishes non-whitelisted project names, task IDs, task titles, chat titles or text.
 */
import type { PresenceClientKind, WorkPresenceSnapshot } from '../../shared/api.js';
import { PRESENCE_CLIENT_LABEL, WORK_MODE_LABEL, formatWorkDuration, plural } from '../../shared/labels.js';

export interface DiscordActivityAssets {
  large_image: string;
  large_text?: string;
}

export interface DiscordActivityPayload {
  type: 0;
  details: string;
  state: string;
  timestamps?: {
    start: number;
  };
  assets?: DiscordActivityAssets;
}

/** Discord Rich Presence string length cap per field (API requires 2..128 characters). */
const DISCORD_FIELD_MAX = 128;

const DEVICE_BADGE: Record<PresenceClientKind, string> = {
  pc: '🖥️ ПК',
  mac: '💻 Mac',
  android: '📱 Android',
  ios: '📱 iPhone',
  device: '📱 Устройство',
};

function clampDiscordField(text: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= DISCORD_FIELD_MAX) return clean.length >= 2 ? clean : `${clean} · QED`.slice(0, DISCORD_FIELD_MAX);
  return `${clean.slice(0, DISCORD_FIELD_MAX - 1).trimEnd()}…`;
}

/**
 * Formats a `WorkPresenceSnapshot` into a Discord Rich Presence activity, or `null` when activity must be cleared
 * (`!enabled`, `idle`, or `game`).
 */
export function formatDiscordActivity(
  snapshot: WorkPresenceSnapshot,
  largeImage?: string | null,
): DiscordActivityPayload | null {
  if (!snapshot.enabled || snapshot.mode === 'idle' || snapshot.mode === 'game') return null;

  const modeText = WORK_MODE_LABEL[snapshot.mode];
  const deviceText = snapshot.device ? (DEVICE_BADGE[snapshot.device] ?? PRESENCE_CLIENT_LABEL[snapshot.device]) : DEVICE_BADGE.pc;

  const detailsParts: string[] = [modeText];
  if (snapshot.project) detailsParts.push(snapshot.project);
  detailsParts.push(deviceText);

  const stateParts: string[] = [];
  if (snapshot.active_chats > 0) {
    stateParts.push(`${snapshot.active_chats} ${plural(snapshot.active_chats, ['чат', 'чата', 'чатов'])}`);
  }
  if (snapshot.active_agents > 0) {
    stateParts.push(`${snapshot.active_agents} ${plural(snapshot.active_agents, ['агент', 'агента', 'агентов'])}`);
  }
  stateParts.push(`за день ${formatWorkDuration(snapshot.today_active_ms)}`);

  const activity: DiscordActivityPayload = {
    type: 0,
    details: clampDiscordField(detailsParts.join(' · ')),
    state: clampDiscordField(stateParts.join(' · ')),
  };

  if (snapshot.session_started_at !== null && Number.isFinite(snapshot.session_started_at) && snapshot.session_started_at > 0) {
    activity.timestamps = { start: Math.floor(snapshot.session_started_at / 1000) };
  }

  const img = largeImage?.trim();
  if (img) {
    activity.assets = {
      large_image: img,
      large_text: 'QED',
    };
  }

  return activity;
}
