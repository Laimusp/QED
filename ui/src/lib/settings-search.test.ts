import { describe, expect, it } from 'vitest';
import type { BoardSettings, DeviceInfo, HelperInfo, ModelProfile, Provider, RemoteStatus, SettingsResponse, VoiceStatus } from '@shared/api';
import { DEFAULT_WINTER_PREFS } from './winter';
import { NO_PREFS } from './projects';
import {
  buildSettingsSearchIndex,
  flipLayout,
  searchSettings,
  type SettingsSearchContext,
} from './settings-search';

const ALL_THEMES = new Set([
  'agents',
  'providers',
  'accounts',
  'chats',
  'roles',
  'review',
  'skills',
  'voice',
  'discord',
  'devices',
  'system',
  'network',
  'view',
  'device',
  'release',
]);

const BASE_SETTINGS: BoardSettings = {
  chat_effort: null,
  link_model: null,
  link_effort: null,
  link_profile: null,
  chat_model: null,
  chat_profile: null,
  limit_sleep: true,
  idle_sleep: false,
  idle_sleep_minutes: 240,
  draft_sync: true,
  chat_loose: false,
  claude_notify: true,
  long_paste_file: true,
  long_paste_threshold: 1024,
  long_paste_mode: 'file',
  answer_style: 'adhd',
  chat_agent: 'claude',
  task_agent: null,
  analysis_agent: null,
  project_chat_agent: null,
  loose_chat_agent: null,
  codex_model: null,
  codex_profile: null,
  codex_effort: null,
  codex_provider: null,
  link_agent: null,
  link_codex_model: null,
  link_codex_profile: null,
  link_codex_effort: null,
  agy_model: null,
  agy_profile: null,
  agy_effort: null,
  agy_provider: null,
  link_agy_model: null,
  link_agy_profile: null,
  link_agy_effort: null,
  limits_dynamic: true,
  limits_agent: null,
  discord_presence: false,
  discord_app_id: null,
  discord_project_whitelist: [],
  discord_games_extra: ['factorio.exe'],
  discord_games_ignore: ['blender.exe'],
  disabled_skills: [],
  agent_permissions: 'safe',
  board_subagents: true,
  subagent_delivery: 'events',
  subagent_max_per_parent: 6,
  protect_home_root: true,
  projects_dir: null,
  artifacts_dir: null,
  blocked_mcps: ['browser'],
  time_zone: 'Asia/Tokyo',
  agy_bridge_family: null,
  git_trust_directories: false,
  git_skip_hooks: false,
  updates_enabled: true,
  update_source: null,
  auto_restart: true,
};

function makeCtx(over: Partial<SettingsSearchContext> = {}): SettingsSearchContext {
  const settings: SettingsResponse = {
    settings: BASE_SETTINGS,
    inherited_effort: 'high',
    link_inherited: { model: 'opus', effort: 'medium' },
    effective_projects_dir: 'C:\\Users\\dev\\Projects',
    effective_artifacts_dir: 'C:\\Users\\dev\\qed-files',
  };
  const provider: Provider = {
    id: 'or1',
    name: 'OpenRouter',
    base_url: 'https://router.example.com',
    service: 'openrouter',
    format: 'anthropic',
    key_hint: 'sk-…0000',
    currency: 'USD',
    proxy: false,
    sticky: true,
    strict: false,
    body: {},
    headers: {},
    models: [
      {
        id: 'deepseek/deepseek-v4',
        name: 'DeepSeek V4 Flash',
        context: 128_000,
        output: 16_000,
        price: { input: 0.14, output: 0.28, cache_read: null, cache_write: null },
        levels: ['low', 'high'],
        default_level: 'high',
        sources: {},
        edited: [],
      },
    ],
    missing: [],
    notes: [],
    checked_at: null,
  };
  const profile: ModelProfile = { id: 'pr1', name: 'Строгий Opus', model: 'opus', prompt: 'Кратко.' };
  const voice: VoiceStatus = {
    key: 'sk-…1111',
    model: 'openai/gpt-4o-mini-transcribe',
    default_model: 'openai/gpt-4o-mini-transcribe',
    proxy: { kind: 'socks5', host: '127.0.0.1', port: 1080, login: false },
    engine: 'openrouter',
    network_scope: 'shared',
    network_mode: 'prefer-proxy',
    codex: { login: 'ready', plan: 'plus', email: '' },
    openai: { url: 'https://speech.example.com/v1/audio/transcriptions', model: 'whisper-1', has_key: true },
    chunking: { enabled: false, seconds: 20, pause_split: true },
    hotkey: 'Ctrl+Shift+V',
  };
  const remote: RemoteStatus = {
    configured: true,
    mode: 'vps-ssh',
    url: 'https://qed.example.com',
    domain: 'qed.example.com',
    zone: 'example.com',
    checks: [{ kind: 'path', state: 'ok', text: 'OK', hint: '' }],
    dns_key: true,
    dns_provider: 'cloudflare',
    cert: { state: 'valid', not_after: '2027-01-01T00:00:00Z', renew_at: null, step: null, problem: null },
    caa: [],
    pairing: null,
    devices: [
      {
        id: 'd-mac',
        name: 'Ноутбук Dev',
        added: '2026-12-20T10:00:00Z',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: true, commands: false, settings: true },
      },
    ],
  };
  const helpers: HelperInfo[] = [
    { id: 'codex', state: 'off', enabled: false, version: '1', plan: '', account: '', checked_at: null, model: null, effort: null },
  ];
  return {
    pc: true,
    canSettings: true,
    narrow: false,
    shownThemeIds: ALL_THEMES,
    settings,
    models: null,
    codexModels: null,
    agyModels: null,
    providers: [provider],
    profiles: [profile],
    roles: { roles: [{ id: 'designer', preset: 'designer', enabled: true, name: 'Дизайнер (UI/UX)', agent: 'codex', profile: null, model: null, provider: null, effort: 'high', trigger: 'topic', call: 'ask', access: 'edit', quota: null, when: 'интерфейс', not: '', handoff: '' }], log: '' },
    helpers,
    voice,
    remote,
    device: null,
    repoRoot: 'C:\\work\\atlas',
    release: { mode: 'command', command: 'npm run deploy', summary: 'Сборка и отправка', skip: [], timeout_sec: 120 },
    projects: NO_PREFS,
    recent: ['C:\\work\\atlas'],
    winter: DEFAULT_WINTER_PREFS,
    ...over,
  };
}

describe('settings live search (T-385)', () => {
  it('fixes EN→RU keyboard layout when direct query finds nothing', () => {
    expect(flipLayout('ghjrcb')).toBe('прокси');
    expect(flipLayout('kbvbns')).toBe('лимиты');
    const index = buildSettingsSearchIndex(makeCtx());
    const proxyHits = searchSettings(index, 'ghjrcb');
    expect(proxyHits.length).toBeGreaterThan(0);
    expect(proxyHits[0]?.themeId).toBe('network');
    expect(proxyHits.some((h) => h.themeId === 'network')).toBe(true);
    const providerProxyHits = searchSettings(index, 'openrouter прокси');
    expect(providerProxyHits[0]?.themeId).toBe('providers');

    const winterHits = searchSettings(index, 'pbvf');
    expect(winterHits.some((h) => h.key === 'winterOn')).toBe(true);
  });

  it('finds live providers, provider models, profiles, roles, devices, blocked MCPs and old names (скиллы)', () => {
    const index = buildSettingsSearchIndex(makeCtx());
    const ds = searchSettings(index, 'DeepSeek');
    expect(ds[0]).toMatchObject({ key: 'provider:or1:model:deepseek/deepseek-v4', themeId: 'providers', expand: { kind: 'provider', id: 'or1' } });

    const prof = searchSettings(index, 'Строгий Opus');
    expect(prof[0]).toMatchObject({ key: 'profile:pr1', themeId: 'providers' });

    const role = searchSettings(index, 'Дизайнер');
    expect(role[0]).toMatchObject({ key: 'role:designer', themeId: 'roles' });

    const dev = searchSettings(index, 'Ноутбук Dev');
    expect(dev.some((h) => h.key === 'device:d-mac' && h.themeId === 'devices')).toBe(true);

    const mcp = searchSettings(index, 'browser');
    expect(mcp[0]).toMatchObject({ key: 'blockedMcps', themeId: 'skills' });

    // Even without the anglicism in UI labels, searching «скиллы» still locates «Навыки и инструменты»
    const skills = searchSettings(index, 'скиллы');
    expect(skills.length).toBeGreaterThan(0);
    expect(skills.every((h) => h.themeId === 'skills')).toBe(true);

    // T-395: legacy «второе мнение» finds the renamed «Ревью» section and review rows carry expand targets
    const legacyReview = searchSettings(index, 'второе мнение');
    expect(legacyReview.length).toBeGreaterThan(0);
    expect(legacyReview[0]).toMatchObject({ themeId: 'review', where: 'Ревью' });
    const codexReview = searchSettings(index, 'Codex модель ревью');
    expect(codexReview.some((h) => h.key === 'rev:codex:model' && h.expand?.kind === 'review-agent' && h.expand.id === 'codex')).toBe(true);
    expect(index.some((h) => h.key === 'rev:codex:access')).toBe(false);

    // T-418: «Аккаунты» indexes agents, methods (setup-token, device code, ADC) and auto-switch
    const claudeAcct = searchSettings(index, 'setup-token');
    expect(claudeAcct.some((h) => h.themeId === 'accounts' && h.key === 'acct:claude' && h.expand?.kind === 'account-agent')).toBe(true);
    const codexAuto = searchSettings(index, 'автопереключение codex');
    expect(codexAuto.some((h) => h.themeId === 'accounts' && h.key === 'acct:codex:auto')).toBe(true);
    const agyAdc = searchSettings(index, 'google cloud adc');
    expect(agyAdc.some((h) => h.themeId === 'accounts' && h.key === 'acct:antigravity')).toBe(true);
  });

  it('annotates conditional settings with their governing parentKey and reason without enabling them', () => {
    const index = buildSettingsSearchIndex(makeCtx());

    const chunk = searchSettings(index, 'Длина части');
    expect(chunk[0]).toMatchObject({
      key: 'voiceChunkSec',
      parentKey: 'voiceChunking',
      reason: 'Включите распознавание по частям',
    });

    const codexLogin = searchSettings(index, 'Вход Codex');
    expect(codexLogin[0]).toMatchObject({
      key: 'voiceLogin',
      parentKey: 'voiceEngine',
      reason: 'Выберите «ChatGPT через Codex»',
    });

    const idle = searchSettings(index, 'Время бездействия');
    expect(idle[0]).toMatchObject({
      key: 'idleHoursIdx',
      parentKey: 'idleSleep',
      reason: 'Включите сон при простое',
    });

    const netAgent = searchSettings(index, 'Codex — маршрут сети');
    expect(netAgent[0]).toMatchObject({
      key: 'net:codex',
      parentKey: 'netScope',
      reason: 'Выберите раздельный маршрут',
    });

    const discordGames = searchSettings(index, 'factorio');
    expect(discordGames[0]).toMatchObject({
      key: 'discordGamesExtra',
      parentKey: 'discordOn',
      reason: 'Включите показ статуса',
    });

    const scene = searchSettings(index, 'Лунная бухта');
    expect(scene[0]).toMatchObject({
      key: 'winterScene',
      parentKey: 'winterOn',
      reason: 'Включите зимний режим',
    });
  });

  it('respects device permissions, PC-only exclusions and narrow phone viewport', () => {
    const devInfo: DeviceInfo = {
      id: 'phone',
      name: 'Мой телефон',
      added: '2026-12-20T10:00:00Z',
      last_seen: null,
      online: true,
      push: true,
      permissions: { board: true, files: false, commands: false, settings: false },
    };

    // Device WITHOUT settings permission: only local + project settings are searchable
    const restricted = buildSettingsSearchIndex(
      makeCtx({ pc: false, canSettings: false, narrow: true, device: devInfo }),
    );
    expect(restricted.some((h) => h.themeId === 'network')).toBe(false);
    expect(restricted.some((h) => h.themeId === 'providers')).toBe(false);
    expect(restricted.some((h) => h.key === 'dockPlace')).toBe(false);
    expect(searchSettings(restricted, 'уведомления')[0]).toMatchObject({ key: 'devicePush', themeId: 'device' });
    expect(searchSettings(restricted, 'звук')[0]).toMatchObject({ key: 'soundWait', themeId: 'view' });
    expect(searchSettings(restricted, 'выкладка')[0]).toMatchObject({ key: 'release', themeId: 'release' });

    // Device WITH settings permission: host settings searchable, EXCEPT PC-only «Устройства» and «Выключить сервер»
    const permitted = buildSettingsSearchIndex(
      makeCtx({ pc: false, canSettings: true, narrow: false, device: devInfo }),
    );
    expect(permitted.some((h) => h.themeId === 'network')).toBe(true);
    expect(permitted.some((h) => h.key === 'shutdown')).toBe(false);
    expect(permitted.some((h) => h.themeId === 'devices')).toBe(false);
    expect(permitted.some((h) => h.themeId === 'device')).toBe(true);
    expect(searchSettings(permitted, 'прокси').length).toBeGreaterThan(0);

    // No open project: release omitted
    const noRepo = buildSettingsSearchIndex(makeCtx({ repoRoot: null }));
    expect(noRepo.some((h) => h.themeId === 'release')).toBe(false);
  });

  it('demotes «Выключить сервер» unless the user explicitly types its start', () => {
    const index = buildSettingsSearchIndex(makeCtx());
    const generic = searchSettings(index, 'сервер');
    expect(generic[0]?.key).not.toBe('shutdown');
    const explicit = searchSettings(index, 'выключить');
    expect(explicit[0]?.key).toBe('shutdown');
  });

  it('T-406: indexes long-paste settings and marks sub-controls inactive when master switch is off', () => {
    const onIndex = buildSettingsSearchIndex(makeCtx());
    expect(searchSettings(onIndex, 'длинная вставка')[0]).toMatchObject({ key: 'longPasteFile', themeId: 'chats' });
    expect(searchSettings(onIndex, 'порог длины')[0]).toMatchObject({ key: 'longPasteThreshold', themeId: 'chats' });
    expect(searchSettings(onIndex, 'заглушка')[0]?.themeId).toBe('chats');

    const offSettings: SettingsResponse = {
      settings: { ...BASE_SETTINGS, long_paste_file: false },
      inherited_effort: 'high',
      link_inherited: { model: 'opus', effort: 'medium' },
    };
    const offIndex = buildSettingsSearchIndex(makeCtx({ settings: offSettings }));
    expect(searchSettings(offIndex, 'порог длины')[0]).toMatchObject({
      key: 'longPasteThreshold',
      parentKey: 'longPasteFile',
    });
  });

  it('T-409: indexes subagent concurrency limit under «Роли и субагенты» and omits it on older servers', () => {
    const index = buildSettingsSearchIndex(makeCtx());
    expect(searchSettings(index, 'лимит субагентов')[0]).toMatchObject({
      key: 'subagentMaxPerParent',
      themeId: 'roles',
    });
    expect(searchSettings(index, 'одновременно субагентов')[0]).toMatchObject({
      key: 'subagentMaxPerParent',
      themeId: 'roles',
    });

    const { subagent_max_per_parent: _m, ...oldSettings } = BASE_SETTINGS;
    const oldIndex = buildSettingsSearchIndex(
      makeCtx({
        settings: {
          settings: oldSettings,
          inherited_effort: 'high',
          link_inherited: { model: 'opus', effort: 'medium' },
        },
      }),
    );
    expect(oldIndex.some((h) => h.key === 'subagentMaxPerParent')).toBe(false);
  });

  it('T-417: indexes provider key pool, rotation modes, subsection expand targets, and hides sticky for OpenCode Go', () => {
    const goProv: Provider = {
      id: 'go1',
      name: 'OpenCode Go',
      base_url: 'https://opencode.ai/inference/go/anthropic',
      service: 'opencode-go',
      format: 'anthropic',
      key_hint: 'oc_sk_…1111',
      keys: [
        { id: 'k1', label: 'Рабочий Go', hint: 'oc_sk_…1111', enabled: true, added_at: '2026-12-30T00:00:00Z' },
        { id: 'k2', label: 'Резерв Go', hint: 'oc_sk_…2222', enabled: true, added_at: '2026-12-30T00:00:00Z' },
      ],
      pool: { mode: 'session', return_to_primary: false, fallback_on_error: true },
      currency: 'USD',
      proxy: false,
      sticky: true,
      strict: false,
      body: {},
      headers: {},
      models: [],
      missing: [],
      notes: [],
      checked_at: null,
    };
    const index = buildSettingsSearchIndex(makeCtx({ providers: [goProv] }));
    const rot = searchSettings(index, 'ротация по сессиям');
    expect(rot[0]).toMatchObject({ key: 'provider:go1:key', expand: { kind: 'provider', id: 'go1', part: 'keys' } });
    const strict = searchSettings(index, 'OpenCode Go строгий режим');
    expect(strict[0]).toMatchObject({ key: 'provider:go1:strict', expand: { kind: 'provider', id: 'go1', part: 'extra' } });
    // Mandatory sticky is hidden for OpenCode Go
    expect(index.some((h) => h.key === 'provider:go1:sticky')).toBe(false);
  });

  it('T-421: indexes voice dictation archive toggle, stats and MB limit with conditional parentKey', () => {
    const offIndex = buildSettingsSearchIndex(makeCtx());
    expect(searchSettings(offIndex, 'архив диктовки')[0]).toMatchObject({ key: 'voiceArchive', themeId: 'voice' });
    expect(searchSettings(offIndex, 'jsonl')[0]).toMatchObject({ key: 'voiceArchive', themeId: 'voice' });
    expect(searchSettings(offIndex, 'ограничение объёма')[0]).toMatchObject({
      key: 'voiceArchiveLimit',
      themeId: 'voice',
      parentKey: 'voiceArchive',
    });

    const onVoice: VoiceStatus = {
      ...makeCtx().voice!,
      archive: { enabled: true, max_mb: 500, count: 4, bytes: 2048 },
    };
    const onIndex = buildSettingsSearchIndex(makeCtx({ voice: onVoice }));
    expect(searchSettings(onIndex, 'ограничение объёма')[0]).toMatchObject({
      key: 'voiceArchiveLimit',
      themeId: 'voice',
    });
    expect(searchSettings(onIndex, 'ограничение объёма')[0]?.parentKey).toBeUndefined();
  });
});
