/** One network selection per CLI launch. The probe and the child's environment use the same snapshot. */
import net from 'node:net';
import tls from 'node:tls';
import { settingsPath } from '../../shared/settings.js';
import { PROXY_ENV_VARS } from '../voice/network.js';
import { ProxyError, proxyLine } from '../voice/proxy.js';
import { proxyUrl, savedAgentNetwork } from './net.js';

export type AgentNetwork = ReturnType<typeof savedAgentNetwork>;
type Agent = 'claude' | 'codex' | 'antigravity';
const LOCAL = '127.0.0.1,localhost,::1';
const PROXY_NAMES = new Set<string>(PROXY_ENV_VARS);

/** A mandatory route must be expressible in the client's environment. Never pass an unsupported scheme by guesswork. */
function clientProxy(agent: Agent, proxy: NonNullable<AgentNetwork['proxy']>): string | null {
  if (agent === 'antigravity') return proxyLine(proxy);
  const url = proxyUrl(proxy);
  if (!url && !proxy.allowDirect) {
    const name = agent === 'claude' ? 'Claude Code' : 'Codex';
    throw new ProxyError(`Для запуска ${name} с обязательным прокси укажи HTTP или HTTPS в настройках «Сервер и сеть»`);
  }
  return url;
}

/** Preserve system settings only if QED has no explicit route. Mixed-case names matter on Windows. */
export function agentNetworkEnv(
  base: NodeJS.ProcessEnv,
  agent: Agent,
  // A sanitized child environment can omit QED_HOME. The launching process still owns its settings.
  source: string | AgentNetwork = settingsPath(base.QED_HOME ? base : process.env),
): NodeJS.ProcessEnv {
  const network = typeof source === 'string' ? savedAgentNetwork(source, agent) : source;
  const env = { ...base };
  if (network.configured) {
    for (const key of Object.keys(env)) if (PROXY_NAMES.has(key.toUpperCase())) delete env[key];
    const url = network.proxy && clientProxy(agent, network.proxy);
    if (url) {
      env.HTTP_PROXY = env.HTTPS_PROXY = env.http_proxy = env.https_proxy = url;
      env.NO_PROXY = env.no_proxy = LOCAL;
    }
  }
  if (agent === 'codex' && (!network.configured || !env.HTTPS_PROXY)) {
    // The local provider relay and MCP bridge must work even with inherited proxy variables.
    env.NO_PROXY = env.no_proxy = [env.NO_PROXY ?? env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  }
  return env;
}

/** Probe the configured proxy itself, never a service or a direct route. No credentials or application data are sent. */
function reachable(proxy: NonNullable<AgentNetwork['proxy']>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const { host, port } = proxy;
    const secure = proxy.kind === 'https';
    const socket = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: true })
      : net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 3_000);
    socket.once(secure ? 'secureConnect' : 'connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

/** Run immediately before spawning an ordinary client, including resume and command-line launches. */
export async function networkForLaunch(file: string, agent: Agent): Promise<AgentNetwork> {
  const network = savedAgentNetwork(file, agent);
  const proxy = network.proxy;
  if (!proxy) return network;
  if (clientProxy(agent, proxy) && (await reachable(proxy).catch(() => false))) return network;
  if (proxy.allowDirect) return { configured: true, proxy: null };
  throw new ProxyError('Обязательный прокси недоступен → проверь подключение в настройках «Сервер и сеть»');
}
