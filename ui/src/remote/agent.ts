/**
 * The mini-agent of a device (T-314, ui/design/agent.md): what the rows and the window «Настроить агента»
 * show — the system of the device, the agent's state in words, the steps of the install. No React here: the tests read it.
 */
import { AGENT_OSES, type AgentOs, type DeviceAgentInfo, type DeviceInfo } from '@shared/api';
import { relTime } from '../lib/time';

/** The system of this browser: macOS (an iPad asking as a Mac too — told apart by its touch), Windows; null — another. */
export function detectOs(nav: { userAgent?: string; platform?: string; maxTouchPoints?: number; userAgentData?: { platform?: string } } | undefined): AgentOs | null {
  if (!nav) return null;
  const p = `${nav.userAgentData?.platform ?? ''} ${nav.platform ?? ''} ${nav.userAgent ?? ''}`;
  if (/android|iphone|ipad|ipod|cros|linux/i.test(p) && !/windows/i.test(p)) return null;
  // a word that starts with «win» (Windows, Win32, Win64) — not «Darwin»
  if (/\bwin/i.test(p)) return 'windows';
  if (/mac/i.test(p)) return (nav.maxTouchPoints ?? 0) > 1 ? null : 'macos';
  return null;
}

/**
 * The system the window opens with: the agent's own, then this browser's (the window is open on the device itself),
 * then the device's name («MacBook», «Рабочий Windows»).
 */
export function guessOs(device: Pick<DeviceInfo, 'name' | 'agent'> | null, browser: AgentOs | null): AgentOs {
  const own = device?.agent?.os;
  if (own && (AGENT_OSES as readonly string[]).includes(own)) return own as AgentOs;
  if (browser) return browser;
  const n = device?.name ?? '';
  if (/mac|мак|imac/i.test(n)) return 'macos';
  if (/win|винд|пк|pc/i.test(n)) return 'windows';
  return 'macos';
}

/**
 * The mini-agent fits this device: macOS or Windows by this browser (on the device itself) or by its name on the PC
 * («iPhone · Safari», «Android · Chrome» — no). An agent already there fits whatever the name.
 */
export function agentFits(device: Pick<DeviceInfo, 'name' | 'agent'>, browser: AgentOs | null, here: boolean): boolean {
  if (device.agent) return true;
  if (here) return browser !== null;
  return !/^\s*(?:android|iphone|ipad|ipod|chromeos|linux)\b/i.test(device.name);
}

/** «на связи · MacBook-Pro» (имя компьютера, где стоит агент), «был на связи 5 мин назад», «не настроен». */
export function agentLine(a: DeviceAgentInfo | null | undefined, now: number = Date.now()): string {
  if (!a) return 'не настроен';
  if (a.online) return ['на связи', a.host].filter(Boolean).join(' · ');
  if (!a.last_seen) return 'ещё не подключался — запусти установку на устройстве';
  const rel = relTime(a.last_seen, now);
  return rel === 'только что' ? 'был на связи только что' : /\d\.\d/.test(rel) ? `был на связи ${rel}` : `был на связи ${rel} назад`;
}

/** The steps under the line of the install. */
export function installSteps(os: AgentOs): string[] {
  if (os === 'macos')
    return [
      'На Mac открой Терминал (Cmd+Пробел → «Терминал»).',
      'Вставь строку и нажми Enter.',
      'Агент сам запустится и будет запускаться при входе в macOS.',
    ];
  return [
    'Нужна Windows 11: Windows 10 не умеет защищённый канал доски.',
    'На Windows нажми Win+R, вставь строку и нажми Enter (или вставь её в PowerShell).',
    'Агент сам запустится и будет запускаться при входе в Windows.',
  ];
}

/** «ещё 14:32» до конца строки установки; '' — вышла. */
export function installLeft(expiresAt: string, now: number): string {
  const ms = Date.parse(expiresAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
