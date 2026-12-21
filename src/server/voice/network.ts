/** One route for outbound calls made by QED. Never turn a read or validation failure into permission to go direct. */
import { readSettingsFile } from '../../shared/settings.js';
import { isNetworkMode, type NetworkMode } from '../../shared/api.js';
import { parseProxy, ProxyError, type Proxy } from './proxy.js';

/** A configured route supersedes inherited proxy variables in child processes. */
export const PROXY_ENV_VARS = ['ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy'] as const;

export interface Network {
  mode: NetworkMode;
  proxy: Proxy | null;
}

export function networkFile(file: string): Record<string, unknown> {
  try {
    return readSettingsFile(file);
  } catch {
    throw new ProxyError('настройки сети не прочитаны → проверь файл settings.json');
  }
}

export function networkFromRaw(raw: Record<string, unknown>): Network {
  const net = raw.network as { mode?: unknown; proxy?: unknown } | undefined;
  const legacy = (raw.openrouter as { proxy?: unknown } | undefined)?.proxy;
  // Only an absent network section inherits the old proxy. A new explicit direct mode always wins.
  const mode = net === undefined ? (legacy ? 'strict-proxy' : 'direct') : net?.mode;
  const line = net === undefined ? legacy : net?.proxy;
  const parsed = typeof line === 'string' && line.trim() ? parseProxy(line) : null;
  if (!isNetworkMode(mode)) return { mode: 'strict-proxy', proxy: null };
  return { mode, proxy: parsed && 'proxy' in parsed ? parsed.proxy : null };
}

export function activeProxy(network: Network): Proxy | null {
  if (network.mode === 'direct') return null;
  if (!network.proxy) {
    if (network.mode === 'strict-proxy') throw new ProxyError('прокси не задан или адрес не читается → проверь настройки «Сервер и сеть»');
    return null;
  }
  return network.mode === 'prefer-proxy' ? { ...network.proxy, allowDirect: true } : network.proxy;
}
