import { sampleLoginUrl } from '../../../test/helpers/urls.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProgram, ValidationFailure } from '../../cli.js';
import { readRemoteHttps, remotePath } from '../../shared/remote.js';
import { runSelf } from '../../shared/self.js';
import { readSettings, settingsPath } from '../../shared/settings.js';
import { networkFromRaw } from '../voice/network.js';
import { Questions } from './questions.js';
import { setup } from './setup.js';

let home: string;
let log: string[];
const cli = (...args: string[]) => buildProgram().parseAsync(['setup', ...args], { from: 'user' });
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const put = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
};
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-setup-'));
  vi.stubEnv('QED_HOME', path.join(home, 'data'));
  log = [];
  vi.spyOn(console, 'log').mockImplementation((line) => { log.push(String(line)); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('qed setup', () => {
  it('handles piped answers through the CLI and aborts on EOF without writing', () => {
    const aborted = runSelf(['setup'], { cwd: home, input: '2\n', timeoutMs: 15_000 });
    expect(aborted.code).toBe(1);
    expect(aborted.stderr).toContain('Ввод прерван');
    expect(fs.readdirSync(home)).toEqual([]);
    const accepted = runSelf(['setup'], { cwd: home, input: '2\n1\n1\nUTC\n1\n1\n1\nда\n', timeoutMs: 15_000 });
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain('Настройки сохранены');
    expect(readSettings()).toMatchObject({ chat_agent: 'codex', time_zone: 'UTC', agent_permissions: 'safe' });
  });

  it('previews without a project, writes safe defaults only on demand and is idempotent', async () => {
    await cli('--dry-run', '--json');
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0])).toMatchObject({ saved: false, changed: true, agent_found: false, remote: { mode: 'local' } });
    expect(fs.readdirSync(home)).toEqual([]);
    await cli('--yes');
    expect(json(settingsPath())).toEqual({
      chat_agent: 'claude', agent_permissions: 'safe', answer_style: 'default', claude_notify: false, time_zone: null, network: { mode: 'direct' },
    });
    expect(json(remotePath('setup'))).toEqual({ mode: 'local' });
    expect(readRemoteHttps()).toBeNull();
    await cli('--yes', '--json');
    expect(JSON.parse(log.at(-1)!)).toMatchObject({ changed: false, saved: false });
  });

  it('presents the actual installation and all choices, then honours cancellation or approval', async () => {
    const fake = path.resolve('fixtures/helpers/fake-codex.mjs');
    vi.stubEnv('QED_CODEX_BIN', fake);
    const ask = (confirm: string) => {
      const answers = ['999', '', '2', '2', 'Asia/Kolkata', '2', 'https://board.example.org/', '', '', '3', 'http://127.0.0.1:8080', '2', confirm];
      return new Questions(async () => answers.shift()!, (s) => log.push(s));
    };
    await setup({}, ask(''));
    expect(log.join('\n')).toContain(fake);
    expect(log.join('\n')).toContain('без подтверждения');
    expect(fs.readdirSync(home)).toEqual([]);
    await setup({}, ask('да'));
    expect(readSettings()).toMatchObject({ chat_agent: 'codex', agent_permissions: 'full', answer_style: 'sut', time_zone: 'Asia/Kolkata', claude_notify: true });
    expect(json(settingsPath()).network).toEqual({ mode: 'strict-proxy', proxy: 'http://127.0.0.1:8080' });
    expect(readRemoteHttps()).toMatchObject({ mode: 'reverse-proxy', public_url: 'https://board.example.org', host: '127.0.0.1', listen: 42443 });
  });

  it('configures a separate TLS listener, preserves unrelated values and can disable it', async () => {
    const cert = path.join(home, 'cert.pem');
    const key = path.join(home, 'key.pem');
    put(settingsPath(), { profiles: [{ name: 'Профиль' }], custom: true, network: { mode: 'direct', other: 42 } });
    put(remotePath('setup'), { mode: 'local', other: 17 });
    await cli('--yes', '--json', '--mode', 'byo-tls', '--host', '::1', '--listen', '65535', '--public-url', 'https://board.example.org:8443',
      '--cert', cert, '--key', key, '--agent', 'antigravity', '--style', 'adhd', '--time-zone', 'UTC', '--network', 'prefer-proxy',
      '--proxy', 'socks5://[::1]:1080', '--notifications', 'off');
    expect(readRemoteHttps()).toMatchObject({ mode: 'byo-tls', host: '::1', listen: 65535, cert, key });
    expect(json(remotePath('setup')).other).toBe(17);
    expect(log.join('')).not.toContain('key.pem');
    expect(json(settingsPath())).toMatchObject({
      chat_agent: 'antigravity', answer_style: 'adhd', time_zone: 'UTC', claude_notify: false, network: { mode: 'prefer-proxy', other: 42 },
      profiles: [{ name: 'Профиль' }], custom: true,
    });
    await cli('--yes', '--mode', 'local', '--time-zone', 'system');
    expect(readRemoteHttps()).toBeNull();
    expect(readSettings().time_zone).toBeNull();
    expect(networkFromRaw(json(settingsPath()))).toMatchObject({ mode: 'prefer-proxy', proxy: { host: '::1', port: 1080 } });
  });

  it('inherits a saved proxy and legacy VPS setup without exposing secrets or silently permitting direct requests', async () => {
    const proxy = sampleLoginUrl('https://proxy.example.org:3128', 'reader', 'my-private-value');
    put(settingsPath(), { openrouter: { proxy, key: 'secret-value' }, voice: { engine: 'openai' }, chat_agent: 'codex' });
    put(remotePath('setup'), { host: '192.0.2.1', https: { domain: 'board.example.org', zone: 'example.org', listen: 45000 }, extra: 'private-value' });
    await cli('--yes', '--json', '--permissions', 'safe');
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0])).toMatchObject({ remote: { mode: 'vps-ssh' }, settings: { network: { mode: 'strict-proxy' } } });
    expect(json(settingsPath())).toMatchObject({ network: { mode: 'strict-proxy', proxy }, openrouter: { key: 'secret-value' }, chat_agent: 'codex' });
    expect(json(settingsPath()).openrouter).not.toHaveProperty('proxy');
    expect(readRemoteHttps()).toMatchObject({ mode: 'vps-ssh', domain: 'board.example.org' });
    await cli('--dry-run');
    expect(log.join('')).not.toMatch(/private-value|secret-value|reader|proxy\.example/);
  });

  it.each([
    ['--agent', 'unknown'], ['--permissions', 'always'], ['--style', ''], ['--time-zone', '../etc'],
    ['--notifications', 'allow'], ['--network', 'auto'], ['--network', 'strict-proxy'],
    ['--proxy', sampleLoginUrl('https://example.org:80', 'user', 'do-not-print')], ['--proxy', 'http://example.org:65536'],
    ['--proxy', 'http://127.0.0.1:80/?do-not-print'], ['--network', 'direct', '--proxy', 'http://127.0.0.1:8080'],
    ['--mode', 'other'], ['--mode', 'vps-ssh'], ['--host', '0.0.0.0'], ['--mode', 'byo-tls', '--public-url', 'https://board.example.org'],
    ['--mode', 'reverse-proxy', '--public-url', 'http://board.example.org'],
    ['--mode', 'reverse-proxy', '--public-url', sampleLoginUrl('https://board.example.org', 'user', 'do-not-print')],
    ['--mode', 'reverse-proxy', '--public-url', 'https://board.example.org', '--listen', '4242'],
    ['--mode', 'reverse-proxy', '--public-url', 'https://board.example.org', '--listen', '0'],
    ['--mode', 'reverse-proxy', '--public-url', 'https://board.example.org', '--host', '127.0.0.1/8'],
  ])('rejects invalid options before creating files (%s %s)', async (...args) => {
    const error = await cli('--yes', '--json', ...args).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationFailure);
    expect(String(error)).not.toContain('do-not-print');
    expect(log).toEqual([]);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it('refuses damaged files and hides JSON error excerpts', async () => {
    await expect(cli('--json')).rejects.toThrow(/--yes/);
    put(settingsPath(), { network: [] });
    await expect(cli('--yes')).rejects.toThrow(/network/);
    expect(json(settingsPath())).toEqual({ network: [] });
    put(settingsPath(), []);
    await expect(cli('--yes')).rejects.toThrow(/settings\.json/);
    expect(json(settingsPath())).toEqual([]);
    const invalid = Buffer.from([123, 34, 255, 34, 58, 49, 125]);
    fs.writeFileSync(settingsPath(), invalid);
    await expect(cli('--yes')).rejects.toThrow(/settings\.json/);
    expect(fs.readFileSync(settingsPath())).toEqual(invalid);
    put(settingsPath(), { existing: true });
    put(remotePath('setup'), null);
    fs.writeFileSync(remotePath('setup'), '{do-not-print', 'utf8');
    await expect(cli('--yes')).rejects.toThrow(/^((?!do-not-print).)*remote\.json.*JSON/);
    expect(json(settingsPath())).toEqual({ existing: true });
  });

  it('detects an edit during the wizard and a simultaneous writer', async () => {
    const ask = async (prompt: string) => {
      if (!prompt.startsWith('Сохранить')) return '';
      put(settingsPath(), { by: 'another-writer' });
      return 'да';
    };
    await expect(setup({}, new Questions(ask, () => {}))).rejects.toThrow(/изменились/);
    const lock = path.join(path.dirname(settingsPath()), 'setup.lock');
    fs.writeFileSync(lock, '1');
    await expect(cli('--yes')).rejects.toThrow(/Другое окно/);
    expect(fs.readFileSync(lock, 'utf8')).toBe('1');
    expect(json(settingsPath())).toEqual({ by: 'another-writer' });
    expect(fs.existsSync(remotePath('setup'))).toBe(false);
  });

  it('restores the original bytes if writing the device listener fails', async () => {
    put(settingsPath(), { by: 'person' });
    const before = fs.readFileSync(settingsPath());
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (dst === remotePath('setup')) throw new Error('disk');
      rename(src, dst);
    });
    await expect(cli('--yes', '--agent', 'codex')).rejects.toThrow('disk');
    expect(fs.readFileSync(settingsPath())).toEqual(before);
    expect(fs.existsSync(remotePath('setup'))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(settingsPath()), 'setup.lock'))).toBe(false);
  });
});
