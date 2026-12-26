import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import { rmTemp, trackTemp } from '../../../test/helpers/temp.js';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionEnv } from '../sessionenv.js';
import { hostEnv } from '../codex/launch.js';
import { agyRunEnv } from '../agy/env.js';
import { networkForLaunch, type AgentNetwork } from './agent-network.js';

const endpoint = sampleLoginUrl('http://proxy.example.invalid:3010', 'user', 'p%40ss');
const old = { Https_Proxy: 'old', ALL_PROXY: 'old', NO_PROXY: '*', no_proxy: 'example.com', HTTP_PROXY: 'old' };
const info = { session_id: 's1', task: null, cwd: process.cwd() };
let home: string;
let file: string;
const save = (network: unknown) => fs.writeFileSync(file, JSON.stringify({ network }), 'utf8');
let event: 'connect' | 'secureConnect' | 'error' | 'close' | 'hang';
const sockets: Array<EventEmitter & { destroy: () => void }> = [];
function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  sockets.push(socket);
  const reply = event;
  if (reply !== 'hang') queueMicrotask(() => socket.emit(reply, new Error('p@ss')));
  return socket;
}

beforeEach(() => {
  home = trackTemp(fs.mkdtempSync(path.join(process.cwd(), 'qed-test-proxy-')));
  file = path.join(home, 'settings.json');
  event = 'connect';
  vi.spyOn(net, 'connect').mockImplementation(() => fakeSocket() as unknown as net.Socket);
  vi.spyOn(tls, 'connect').mockImplementation(() => fakeSocket() as unknown as tls.TLSSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  sockets.length = 0;
  rmTemp(home);
});

const child = (agent: 'claude' | 'codex', base: NodeJS.ProcessEnv, network?: string | AgentNetwork) =>
  agent === 'codex' ? hostEnv(info, 1234, base, network) : sessionEnv(base, {}, {}, null, network);

describe.each(['claude', 'codex'] as const)('ordinary %s launch', (agent) => {
  it('uses the parent settings file with a clean environment and honors an explicit file instead', () => {
    vi.stubEnv('QED_HOME', home);
    save({ mode: 'strict-proxy', proxy: endpoint });
    expect(child(agent, {}).HTTPS_PROXY).toBe(endpoint);
    expect(child(agent, {}, path.join(home, 'other.json')).HTTPS_PROXY).toBeUndefined();
  });

  it('passes the checked proxy to a stand-in executable, even with no proxy in the inherited environment', async () => {
    save({ mode: 'strict-proxy', proxy: endpoint });
    const network = await networkForLaunch(file, agent);
    expect(net.connect).toHaveBeenCalledExactlyOnceWith({ host: 'proxy.example.invalid', port: 3010 });
    expect(tls.connect).not.toHaveBeenCalled();
    expect(sockets[0].destroy).toHaveBeenCalledOnce();
    // A concurrent settings change cannot substitute another route after this launch's probe.
    save({ mode: 'direct' });
    const env = child(agent, {}, network);
    expect(env.HTTP_PROXY).toBe(endpoint);
    const stub = [
      "const e = process.env;",
      "const ok = !!e.HTTP_PROXY && ['HTTPS_PROXY','http_proxy','https_proxy'].every(k => e[k] === e.HTTP_PROXY);",
      "console.log(JSON.stringify({ok, local: e.NO_PROXY, lower: e.no_proxy}));",
    ].join('\n');
    const result = spawnSync(process.execPath, ['-e', stub], { env, windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, local: '127.0.0.1,localhost,::1', lower: '127.0.0.1,localhost,::1' });
    expect(child(agent, {}, file).HTTPS_PROXY).toBeUndefined();
  });

  it('keeps simultaneous launches in separate profiles and waits for TLS certificate verification', async () => {
    const other = path.join(home, 'other.json');
    fs.writeFileSync(other, JSON.stringify({ network: { mode: 'direct' } }), 'utf8');
    save({ mode: 'strict-proxy', proxy: 'https://proxy.example.invalid:3010' });
    event = 'hang';
    let launched = false;
    const strict = networkForLaunch(file, agent).then((network) => {
      launched = true;
      return child(agent, old, network);
    });
    sockets[0].emit('connect');
    const direct = child(agent, old, await networkForLaunch(other, agent));
    expect(direct.HTTPS_PROXY).toBeUndefined();
    expect(launched).toBe(false);
    sockets[0].emit('secureConnect');
    expect((await strict).HTTPS_PROXY).toBe('https://proxy.example.invalid:3010');
    expect(sockets).toHaveLength(1);
    expect(sockets[0].destroy).toHaveBeenCalledOnce();
  });

  it('never invokes the client when a mandatory proxy is down, unreachable, or its TLS handshake fails', async () => {
    const launch = vi.fn();
    const start = async () => launch(child(agent, {}, await networkForLaunch(file, agent)));
    for (event of ['error', 'close'] as const) {
      save({ mode: 'strict-proxy', proxy: endpoint });
      await expect(start()).rejects.toThrow(/Обязательный прокси недоступен/);
    }
    event = 'error';
    save({ mode: 'strict-proxy', proxy: endpoint.replace('http:', 'https:') });
    await expect(start()).rejects.toThrow(/^Обязательный прокси недоступен → проверь подключение в настройках «Сервер и сеть»$/);
    expect(tls.connect).toHaveBeenCalledWith({ host: 'proxy.example.invalid', port: 3010, servername: 'proxy.example.invalid', rejectUnauthorized: true });
    expect(launch).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(3);
    for (const socket of sockets) expect(socket.destroy).toHaveBeenCalledOnce();
  });

  it('bounds a stalled connection, closes it and rejects without any direct retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    save({ mode: 'strict-proxy', proxy: endpoint });
    event = 'hang';
    const refused = expect(networkForLaunch(file, agent)).rejects.toThrow(/прокси недоступен/);
    await vi.advanceTimersByTimeAsync(3001);
    await refused;
    expect(net.connect).toHaveBeenCalledOnce();
    expect(sockets[0].destroy).toHaveBeenCalledOnce();
  });

  it('reads legacy settings, removes all inherited bypasses and keeps system settings only when unconfigured', async () => {
    expect(child(agent, old, file).HTTP_PROXY).toBe('old');
    fs.writeFileSync(file, JSON.stringify({ openrouter: { proxy: endpoint } }), 'utf8');
    const env = child(agent, { ...old, QED_HOME: home });
    expect(env.HTTP_PROXY).toBe(endpoint);
    expect(env.Https_Proxy).toBeUndefined();
    expect(env.ALL_PROXY).toBeUndefined();
    expect(env.NO_PROXY).toBe('127.0.0.1,localhost,::1');
    expect(old.NO_PROXY).toBe('*');
    event = 'error';
    await expect(networkForLaunch(file, agent)).rejects.toThrow(/прокси/);
    save({ mode: 'prefer-proxy', proxy: endpoint });
    const allowed = await networkForLaunch(file, agent);
    expect(child(agent, old, allowed).HTTP_PROXY).toBeUndefined();
    save({ mode: 'direct', proxy: endpoint });
    expect(child(agent, old, file).HTTP_PROXY).toBeUndefined();
    expect(net.connect).toHaveBeenCalledTimes(2);
  });

  it('rejects unusable settings and unsupported mandatory schemes before even dialing', async () => {
    for (const proxy of [undefined, 'not a proxy', 'socks5://proxy.example.invalid:8888']) {
      save({ mode: 'strict-proxy', proxy });
      expect(() => child(agent, old, file)).toThrow(/прокси/);
      await expect(networkForLaunch(file, agent)).rejects.toThrow(/прокси/);
    }
    fs.writeFileSync(file, 'invalid', 'utf8');
    expect(() => child(agent, {}, file)).toThrow(/settings.json/);
    expect(sockets).toHaveLength(0);
  });
});

it('preserves profile effort, provider-specific routes and the Antigravity endpoint', () => {
  save({ mode: 'strict-proxy', proxy: endpoint });
  const base = { ...old, QED_HOME: home, CLOUD_CODE_URL: 'https://cloud.example.invalid' };
  const env = sessionEnv(base, {}, {}, { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' }, unset: [] }, file);
  expect(env).toMatchObject({ CLAUDE_CODE_EFFORT_LEVEL: 'high', HTTPS_PROXY: endpoint });
  const viaBridge = sessionEnv({}, {}, {}, { keyHelper: 'qed provider-key id', env: { NO_PROXY: 'localhost' }, unset: [] }, file);
  expect(viaBridge.NO_PROXY).toBe('localhost');
  expect(agyRunEnv(base)).toMatchObject({ CLOUD_CODE_URL: base.CLOUD_CODE_URL, HTTPS_PROXY: endpoint });
  expect(agyRunEnv(base).Https_Proxy).toBeUndefined();
});

describe('split network routing per agent', () => {
  it('routes Claude Code directly without probing while Codex and Antigravity use the proxy', async () => {
    save({
      mode: 'strict-proxy',
      scope: 'split',
      proxy: endpoint,
      agents: { claude: 'direct', codex: 'proxy', antigravity: 'proxy' },
    });
    // Even if the proxy is completely down, Claude Code configured direct never probes or fails
    event = 'error';
    const claudeNet = await networkForLaunch(file, 'claude');
    expect(claudeNet).toEqual({ configured: true, proxy: null });
    expect(sockets).toHaveLength(0);
    const claudeEnv = child('claude', old, claudeNet);
    expect(claudeEnv.HTTP_PROXY).toBeUndefined();
    expect(claudeEnv.HTTPS_PROXY).toBeUndefined();
    expect(claudeEnv.ALL_PROXY).toBeUndefined();

    // Codex and Antigravity configured proxy still enforce strict-proxy and reject when down
    await expect(networkForLaunch(file, 'codex')).rejects.toThrow(/прокси недоступен/);
    await expect(networkForLaunch(file, 'antigravity')).rejects.toThrow(/прокси недоступен/);

    // When the proxy is up, Codex and Antigravity get the proxy while Claude stays direct
    event = 'connect';
    const codexNet = await networkForLaunch(file, 'codex');
    const agyNet = await networkForLaunch(file, 'antigravity');
    expect(child('codex', old, codexNet).HTTPS_PROXY).toBe(endpoint);
    expect(agyRunEnv({ ...old, QED_HOME: home }, undefined, agyNet).HTTPS_PROXY).toBe(endpoint);
  });

  it('allows SOCKS5 for Antigravity and providers while Claude Code and Codex stay direct', async () => {
    const socks = 'socks5://proxy.example.invalid:1080';
    save({
      mode: 'strict-proxy',
      scope: 'split',
      proxy: socks,
      agents: { claude: 'direct', codex: 'direct', antigravity: 'proxy' },
    });
    expect(await networkForLaunch(file, 'claude')).toEqual({ configured: true, proxy: null });
    expect(await networkForLaunch(file, 'codex')).toEqual({ configured: true, proxy: null });
    const agyNet = await networkForLaunch(file, 'antigravity');
    expect(agyRunEnv({ QED_HOME: home }, undefined, agyNet).HTTPS_PROXY).toBe(socks);
  });

  it('honors prefer-proxy fallback for agents set to proxy, and enforces strict proxy when mode is direct but agent is proxy', async () => {
    event = 'error';
    save({
      mode: 'prefer-proxy',
      scope: 'split',
      proxy: endpoint,
      agents: { claude: 'direct', codex: 'proxy', antigravity: 'direct' },
    });
    const fallback = await networkForLaunch(file, 'codex');
    expect(fallback).toEqual({ configured: true, proxy: null });
    expect(sockets).toHaveLength(1);

    // Explicit agent='proxy' under mode='direct' does NOT fall back to direct
    save({
      mode: 'direct',
      scope: 'split',
      proxy: endpoint,
      agents: { claude: 'direct', codex: 'proxy', antigravity: 'direct' },
    });
    await expect(networkForLaunch(file, 'codex')).rejects.toThrow(/прокси недоступен/);
    expect(await networkForLaunch(file, 'claude')).toEqual({ configured: true, proxy: null });
  });

  it('fails closed when split scope or agents table is malformed or proxy is missing for a proxied agent', async () => {
    save({ mode: 'strict-proxy', scope: 'split', agents: { claude: 'proxy', codex: 'direct', antigravity: 'direct' } });
    await expect(networkForLaunch(file, 'claude')).rejects.toThrow(/прокси/);
    // Explicit direct agent still launches when proxy is absent but mode/scope/agents are valid
    save({ mode: 'direct', scope: 'split', agents: { claude: 'proxy', codex: 'direct', antigravity: 'direct' } });
    await expect(networkForLaunch(file, 'claude')).rejects.toThrow(/прокси/);
    expect(await networkForLaunch(file, 'codex')).toEqual({ configured: true, proxy: null });

    save({ mode: 'direct', scope: 'invalid', proxy: endpoint });
    await expect(networkForLaunch(file, 'claude')).rejects.toThrow(/прокси/);
    save({ mode: 'direct', scope: 'split', agents: { claude: 'invalid' }, proxy: endpoint });
    await expect(networkForLaunch(file, 'claude')).rejects.toThrow(/прокси/);
  });
});
