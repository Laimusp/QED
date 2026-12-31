/** agy inherits the endpoint supplied by the launching environment on every OS. */
import net from 'node:net';
import { agentNetworkEnv, type AgentNetwork } from '../providers/agent-network.js';
import { isLoopbackHost } from '../voice/proxy.js';

export const AGY_NO_UPDATE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } as const;

export function cloudCodeUrl(env: NodeJS.ProcessEnv = process.env, _platform?: NodeJS.Platform): string | null {
  return env.CLOUD_CODE_URL?.trim() || null;
}

export function agyRunEnv(
  base: NodeJS.ProcessEnv = process.env,
  platform?: NodeJS.Platform,
  network?: string | AgentNetwork,
): NodeJS.ProcessEnv {
  const url = cloudCodeUrl(base, platform);
  const env: NodeJS.ProcessEnv = { ...base, ...AGY_NO_UPDATE_ENV };
  if (url) env.CLOUD_CODE_URL = url;
  else delete env.CLOUD_CODE_URL;
  return agentNetworkEnv(env, 'antigravity', network);
}

/** The host and port of a proxy on this PC in `url`; null — Google itself or another machine (no check). */
export function localProxy(url: string | null): { host: string; port: number } | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!isLoopbackHost(host)) return null;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return Number.isInteger(port) && port > 0 ? { host, port } : null;
}

/** The text of a local proxy that does not answer: what is wrong → what to do. */
export function geoDownText(url: string): string {
  const local = localProxy(url);
  return `прокси Antigravity не отвечает${local ? ` (${local.host}:${local.port})` : ''} → проверь локальный прокси (переменная CLOUD_CODE_URL) и начни сессию снова`;
}

/** The proxy agy is sent to on this PC answers a connection; null — fine (or nothing to check), else the reason. */
export async function geoProblem(url: string | null, timeoutMs = 2_000): Promise<string | null> {
  const p = localProxy(url);
  if (!p || !url) return null;
  const ok = await new Promise<boolean>((resolve) => {
    const s = net.connect({ host: p.host, port: p.port });
    const done = (v: boolean) => {
      s.removeAllListeners();
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
  return ok ? null : geoDownText(url);
}
