/** Network routing for QED services, providers and ordinary agents. Never turn a read or validation failure into permission to go direct. */
import { readSettingsFile } from '../../shared/settings.js';
import {
  AGENT_KINDS,
  isNetworkAgentMode,
  isNetworkMode,
  isNetworkScope,
  type AgentKind,
  type NetworkAgentMode,
  type NetworkAgents,
  type NetworkMode,
  type NetworkScope,
} from '../../shared/api.js';
import { parseProxy, ProxyError, type Proxy } from './proxy.js';

/** A configured route supersedes inherited proxy variables in child processes. */
export const PROXY_ENV_VARS = ['ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'] as const;

export interface Network {
  mode: NetworkMode;
  scope: NetworkScope;
  agents: NetworkAgents;
  proxy: Proxy | null;
}

export function defaultNetworkAgents(mode: NetworkMode): NetworkAgents {
  const route: NetworkAgentMode = mode === 'direct' ? 'direct' : 'proxy';
  return { claude: route, codex: route, antigravity: route };
}

function failClosed(): Network {
  return { mode: 'strict-proxy', scope: 'shared', agents: defaultNetworkAgents('strict-proxy'), proxy: null };
}

export function networkFile(file: string): Record<string, unknown> {
  try {
    return readSettingsFile(file);
  } catch {
    throw new ProxyError('настройки сети не прочитаны → проверь файл settings.json');
  }
}

export function networkFromRaw(raw: Record<string, unknown>): Network {
  const netRaw = raw.network;
  const legacy = (raw.openrouter as { proxy?: unknown } | undefined)?.proxy;
  if (netRaw === undefined) {
    // Only an absent network section inherits the old proxy. A new explicit direct mode always wins.
    const mode: NetworkMode = legacy ? 'strict-proxy' : 'direct';
    const parsed = typeof legacy === 'string' && legacy.trim() ? parseProxy(legacy) : null;
    return { mode, scope: 'shared', agents: defaultNetworkAgents(mode), proxy: parsed && 'proxy' in parsed ? parsed.proxy : null };
  }
  if (!netRaw || typeof netRaw !== 'object' || Array.isArray(netRaw)) return failClosed();
  const net = netRaw as { mode?: unknown; proxy?: unknown; scope?: unknown; agents?: unknown };
  if (!isNetworkMode(net.mode)) return failClosed();
  if (net.scope !== undefined && !isNetworkScope(net.scope)) return failClosed();
  const scope: NetworkScope = net.scope ?? 'shared';
  const agents = defaultNetworkAgents(net.mode);
  if (net.agents !== undefined) {
    if (!net.agents || typeof net.agents !== 'object' || Array.isArray(net.agents)) return failClosed();
    const table = net.agents as Record<string, unknown>;
    for (const agent of AGENT_KINDS) {
      const value = table[agent];
      if (value === undefined) continue;
      if (!isNetworkAgentMode(value)) return failClosed();
      agents[agent] = value;
    }
  }
  const parsed = typeof net.proxy === 'string' && net.proxy.trim() ? parseProxy(net.proxy) : null;
  return { mode: net.mode, scope, agents, proxy: parsed && 'proxy' in parsed ? parsed.proxy : null };
}

function strictProxyOf(proxy: Proxy): Proxy {
  const { allowDirect: _drop, ...strict } = proxy;
  return strict;
}

/** Route for QED services (voice, catalogs) and providers without «Требовать прокси». */
export function activeProxy(network: Network): Proxy | null {
  if (network.mode === 'direct') return null;
  if (!network.proxy) {
    if (network.mode === 'strict-proxy') throw new ProxyError('прокси не задан или адрес не читается → проверь настройки «Сервер и сеть»');
    return null;
  }
  return network.mode === 'prefer-proxy' ? { ...network.proxy, allowDirect: true } : strictProxyOf(network.proxy);
}

/** Route for a QED model provider. A provider with «Требовать прокси» always uses the configured proxy without direct fallback. */
export function providerProxy(network: Network, requireProxy: boolean): Proxy | null {
  if (!requireProxy) return activeProxy(network);
  if (!network.proxy) {
    if (network.mode === 'strict-proxy') throw new ProxyError('прокси не задан или адрес не читается → проверь настройки «Сервер и сеть»');
    return null;
  }
  return strictProxyOf(network.proxy);
}

/** Route for an ordinary agent launch (and Antigravity quota reads). In shared mode follows `activeProxy`; in split mode follows `network.agents[agent]`. */
export function agentProxy(network: Network, agent: AgentKind): Proxy | null {
  if (network.scope === 'shared') return activeProxy(network);
  if (network.agents[agent] === 'direct') return null;
  if (!network.proxy) throw new ProxyError('прокси не задан или адрес не читается → проверь настройки «Сервер и сеть»');
  return network.mode === 'prefer-proxy' ? { ...network.proxy, allowDirect: true } : strictProxyOf(network.proxy);
}
