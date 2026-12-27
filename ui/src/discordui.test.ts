import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardSettings, SettingsResponse } from '@shared/api';
import { DiscordIconRow, DiscordSettings } from './components/DiscordSettings';
import { SETTINGS_THEMES } from './components/Settings';
import { resetStore, setState } from './store';

const BASE_SETTINGS: BoardSettings = {
  chat_effort: null,
  link_model: null,
  link_effort: null,
  link_profile: null,
  chat_model: null,
  chat_profile: null,
  limit_sleep: false,
  idle_sleep: true,
  idle_sleep_minutes: 240,
  draft_sync: false,
  chat_loose: false,
  claude_notify: true,
  long_paste_file: true,
  long_paste_threshold: 1024,
  long_paste_mode: 'file',
  answer_style: 'sut',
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
  discord_games_extra: [],
  discord_games_ignore: [],
};

const makeResp = (over: Partial<BoardSettings> = {}): SettingsResponse => ({
  settings: { ...BASE_SETTINGS, ...over },
  inherited_effort: null,
  link_inherited: { model: 'opus', effort: 'medium' },
});

describe('DiscordSettings UI (T-316)', () => {
  beforeEach(() => {
    resetStore();
  });

  it('registers the «Статус в Discord» theme in SETTINGS_THEMES', () => {
    const theme = SETTINGS_THEMES.find((t) => t.id === 'discord');
    expect(theme).toBeDefined();
    expect(theme?.title).toBe('Статус в Discord');
    expect(theme?.scope).toBe('app');
  });

  it('renders only the opt-in toggle and dormant hint while off', () => {
    setState({ settings: makeResp({ discord_presence: false }) });
    const html = renderToStaticMarkup(createElement(DiscordSettings));
    expect(html).toContain('Показывать статус работы');
    expect(html).toContain('К Discord не подключается и окна ОС не опрашивает');
    expect(html).not.toContain('ID приложения');
    expect(html).not.toContain('Скрывать статус в играх');
  });

  it('renders Application ID, privacy project allowlist, custom games and exclusions when enabled', () => {
    setState({
      recent: ['C:\\work\\qed', 'C:\\work\\secret-proj'],
      settings: makeResp({
        discord_presence: true,
        discord_app_id: '123456789012345678',
        discord_project_whitelist: ['C:\\work\\qed'],
        discord_games_extra: ['mygame.exe'],
        discord_games_ignore: ['blender.exe'],
      }),
    });
    const html = renderToStaticMarkup(createElement(DiscordSettings));
    expect(html).toContain('ID приложения');
    expect(html).toContain('123456789012345678');
    expect(html).toContain('Значок');
    expect(html).toMatch(/href="\/icon-maskable-512\.png\?v=[a-f0-9]{12}"/);
    expect(html).toContain('download="qed-icon.png"');
    expect(html).toContain('https://discord.com/developers/applications/123456789012345678/information');
    expect(html).toContain('Показывать названия проектов');
    expect(html).toContain('Названия задач и чатов останутся скрыты');
    expect(html).toContain('qed');
    expect(html).toContain('secret-proj');
    expect(html).toContain('Скрывать статус в играх');
    expect(html).toContain('Не считать играми');
    expect(html).toContain('mygame.exe');
    expect(html).toContain('blender.exe');
  });

  it('renders missing and ready icon states in DiscordIconRow (T-317)', () => {
    const missing = renderToStaticMarkup(
      createElement(DiscordIconRow, { appId: '123456789012345678', status: 'missing', checking: false, onCheck: () => {} }),
    );
    expect(missing).toContain('В приложении Discord не загружен значок');
    expect(missing).toContain('Открыть в Discord');
    expect(missing).toContain('Скачать');

    const ok = renderToStaticMarkup(
      createElement(DiscordIconRow, { appId: '123456789012345678', status: 'ok', checking: false, onCheck: () => {} }),
    );
    expect(ok).toContain('Значок загружен и передаётся в статус');
    expect(ok).not.toContain('Открыть в Discord');
  });
});
