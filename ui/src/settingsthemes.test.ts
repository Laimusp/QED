/**
 * The settings window as a column of themes (T-188, ui/design/settings.md): the column in groups of what the themes act
 * on, one theme on the right; the phone's list of themes and a theme over it with «назад»; what moved where; the open
 * theme forgotten when the window closes.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RemoteStatus, SettingsResponse, VoiceStatus } from '@shared/api';
import { resetAccess } from './remote/access';
import { DeviceRights, PcAccess } from './remote/RemoteSection';
import { SETTINGS_THEMES, SettingRow, ThemesView, type SettingsScope, type SettingsTheme, type ThemesViewProps } from './components/Settings';
import { getState, resetStore, setSettingsOpen, setSettingsTheme, setState } from './store';

const row =
  (label: string): ComponentType =>
  () =>
    createElement(SettingRow, { label });
const THEMES: SettingsTheme[] = [
  { id: 'claude', title: 'Сессии Claude', scope: 'app', sections: [{ id: 'claude', Body: row('Глубина размышлений') }] },
  {
    id: 'models',
    title: 'Модели',
    scope: 'app',
    sections: [
      { id: 'providers', title: 'Провайдеры', Body: row('OpenRouter') },
      { id: 'profiles', title: 'Модели со своими инструкциями', Body: row('Opus без ограничений') },
    ],
  },
  { id: 'view', title: 'Вид и звук', scope: 'local', sections: [{ id: 'view', Body: row('Звук, когда Claude ждёт тебя') }] },
  { id: 'project', title: 'Задачи и выкладка', scope: 'project', sections: [{ id: 'project', Body: row('Выкладка') }] },
];
const TITLES: Record<SettingsScope, string> = { app: 'Вся программа', local: 'Этот компьютер', project: 'Проект qed' };

const html = (p: Partial<ThemesViewProps> = {}) => renderToStaticMarkup(createElement(ThemesView, { themes: THEMES, scopeTitles: TITLES, current: null, narrow: false, onSelect: () => {}, ...p }));
/** The words of the markup in order, one per piece of text. */
const words = (h: string) =>
  h
    .split(/<[^>]+>/)
    .map((s) => s.trim())
    .filter(Boolean);
const count = (h: string, re: RegExp) => (h.match(re) ?? []).length;

beforeEach(() => {
  resetAccess();
  resetStore();
});

it('shows host policies on the PC and points paired devices to their location unless settings permission is granted', () => {
  const settings = {
    settings: {
      agent_permissions: 'safe',
      blocked_mcps: [],
      time_zone: null,
      agy_bridge_family: null,
      updates_enabled: true,
      update_source: 'sample/board',
      git_skip_hooks: false,
      git_trust_directories: false,
    },
  } as unknown as SettingsResponse;
  const voice: VoiceStatus = { key: 'sk-or-…7f3a', model: null, default_model: 'google/gemini-2.5-flash', proxy: null, engine: 'openrouter', codex: { login: 'none' } as VoiceStatus['codex'] };
  setState({ settings, voice });
  const networkOnly = SETTINGS_THEMES.filter((theme) => theme.id === 'network');
  const pc = html({ themes: networkOnly, current: 'network' });
  expect(pc).toContain('Проверять обновления');
  expect(pc).toContain('sample/board');
  expect(pc).toContain('Пропускать проверки git');
  expect(pc).toContain('Выключить сервер');

  // Paired device without settings permission: app themes point to PC
  resetAccess({
    phase: 'board',
    me: {
      where: 'device',
      remote_url: 'https://board.example.org',
      device: {
        id: 'phone',
        name: 'Телефон',
        added: '',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: false, commands: false, settings: false },
      },
    },
  });
  const blockedNetwork = html({ themes: networkOnly, current: 'network' });
  expect(blockedNetwork).toContain('Открой на компьютере');
  expect(blockedNetwork).not.toContain('sample/board');
  const blockedSessions = html({ themes: SETTINGS_THEMES.filter((t) => t.id === 'claude'), current: 'claude' });
  expect(blockedSessions).toContain('Открой на компьютере');
  expect(blockedSessions).not.toContain('Полный доступ агентов');

  // Check visible theme list via a wrapper component calling each theme's useShown hook
  const ShownIds = () => createElement('div', null, SETTINGS_THEMES.filter((t) => (t.useShown ?? (() => true))()).map((t) => t.id).join(','));
  expect(renderToStaticMarkup(createElement(ShownIds))).toContain(',net,view,device');
  expect(renderToStaticMarkup(createElement(ShownIds))).not.toContain(',network,');
  expect(renderToStaticMarkup(createElement(ShownIds))).not.toContain(',devices,');

  // Paired device WITH settings permission: sees all app themes (sessions policy, network, models, roles, discord…) except PC «Устройства» and «Выключить сервер»
  resetAccess({
    phase: 'board',
    me: {
      where: 'device',
      remote_url: 'https://board.example.org',
      device: {
        id: 'mac',
        name: 'MacBook',
        added: '',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: false, commands: false, settings: true },
      },
    },
  });
  const allowedIds = renderToStaticMarkup(createElement(ShownIds));
  expect(allowedIds).toContain(',network,view,device');
  expect(allowedIds).not.toContain(',net,');
  expect(allowedIds).not.toContain(',devices,');

  const allowedSessions = html({ themes: SETTINGS_THEMES.filter((t) => t.id === 'claude'), current: 'claude' });
  expect(allowedSessions).toContain('Полный доступ агентов');
  expect(allowedSessions).toContain('Отключённые серверы MCP');
  expect(allowedSessions).toContain('Часовой пояс задач');
  expect(allowedSessions).toContain('Семейство моделей Antigravity');
  expect(allowedSessions).toContain('Лимиты в шапке');

  // T-364 + T-370: limits customization collapses to a summary row with «Настроить» in «Настройки → Сессии»
  setState({
    settings: {
      ...settings,
      settings: {
        ...settings.settings,
        limits_dynamic: true,
        limits_agent: null,
        limits_hidden_agents: [],
        limits_hidden_windows: {},
        limits_header_windows: {},
      },
    } as SettingsResponse,
  });
  const withLimitsCfg = html({ themes: SETTINGS_THEMES.filter((t) => t.id === 'claude'), current: 'claude' });
  expect(withLimitsCfg).toContain('Агенты и окна в лимитах');
  expect(withLimitsCfg).toContain('Показаны все');
  expect(withLimitsCfg).toContain('Настроить');
  expect(withLimitsCfg).toContain('aria-expanded="false"');

  const allowedNetwork = html({ themes: networkOnly, current: 'network' });
  expect(allowedNetwork).toContain('Проверять обновления');
  expect(allowedNetwork).toContain('sample/board');
  expect(allowedNetwork).toContain('Пропускать проверки git');
  expect(allowedNetwork).toContain('Прокси');
  expect(allowedNetwork).not.toContain('Выключить сервер');

  // Even if PC «Устройства» theme were rendered directly on a device with settings, ThemeBody refuses it
  const blockedDevices = html({ themes: SETTINGS_THEMES.filter((t) => t.id === 'devices'), current: 'devices' });
  expect(blockedDevices).toContain('Открой на компьютере');

  // On PC, DeviceRights collapses to a summary row («Права» + granted summary + «Настроить») and expands 4 quiet switches
  resetAccess({ phase: 'board', me: { where: 'pc', remote_url: 'https://board.example.org' } });
  const remote: RemoteStatus = {
    configured: true,
    mode: 'vps-ssh',
    url: 'https://board.example.org',
    domain: 'board.example.org',
    zone: 'example.org',
    checks: [{ kind: 'path', state: 'ok', text: 'OK', hint: '' }],
    dns_key: true,
    dns_provider: 'cloudflare',
    cert: { state: 'valid', not_after: '2027-01-01T00:00:00Z', renew_at: null, step: null, problem: null },
    caa: [],
    pairing: null,
    devices: [
      {
        id: 'mac',
        name: 'MacBook',
        added: '2026-12-22T10:00:00Z',
        last_seen: null,
        online: true,
        push: false,
        permissions: { board: true, files: false, commands: false, settings: true },
      },
    ],
  };
  setState({ remote });
  const pcAccess = renderToStaticMarkup(createElement(PcAccess));
  expect(pcAccess).toContain('Доска · Настройки');
  expect(pcAccess).toContain('aria-label="Настроить права устройства «MacBook»"');
  expect(pcAccess).toContain('Отозвать');

  const openRights = renderToStaticMarkup(createElement(DeviceRights, { device: remote.devices[0]!, initialOpen: true }));
  expect(openRights).toContain('aria-label="Права устройства «MacBook»"');
  expect(count(openRights, /role="switch"/g)).toBe(4);
  expect(openRights).toMatch(/role="switch" aria-checked="true" aria-label="Доска — MacBook"/);
  expect(openRights).toMatch(/role="switch" aria-checked="false" aria-label="Приём файлов — MacBook"/);
  expect(openRights).toMatch(/role="switch" aria-checked="false" aria-label="Выполнение команд — MacBook"/);
  expect(openRights).toMatch(/role="switch" aria-checked="true" aria-label="Настройки — MacBook"/);
  expect(openRights).not.toContain('Файлы и команды — через мини-агента');
  expect(openRights).not.toContain('настройки — разделы');

  const another = { ...remote.devices[0]!, id: 'tablet', name: 'Планшет', permissions: { board: true, files: true, commands: false, settings: false } };
  setState({ remote: { ...remote, devices: [...remote.devices, another] } });
  const both = renderToStaticMarkup(createElement(PcAccess));
  expect(both).toContain('Доска · Приём файлов');
  expect(both).toContain('aria-label="Настроить права устройства «Планшет»"');
  expect(both).not.toContain('Не настроен');
  setState({ remote: { ...remote, devices: [] } });
  const empty = renderToStaticMarkup(createElement(PcAccess));
  expect(empty).toContain('Привязать устройство');
  expect(empty).not.toContain('Устройств пока нет');
  resetAccess();
});

describe('the PC: a column of themes, one theme on the right', () => {
  it('the groups head the column in order, each over its themes; nothing chosen — the first theme', () => {
    const h = html();
    const w = words(h);
    expect(w.slice(0, 1)).toEqual(['Настройки']);
    const col = w.slice(w.indexOf('Вся программа'), w.indexOf('Задачи и выкладка') + 1);
    expect(col).toEqual(['Вся программа', 'Сессии Claude', 'Модели', 'Этот компьютер', 'Вид и звук', 'Проект qed', 'Задачи и выкладка']);
    // the page: the first theme's title and rows only
    expect(w.slice(col.length + 1)).toEqual(['Сессии Claude', 'Глубина размышлений']);
    expect(h).not.toContain('OpenRouter');
  });

  it('the chosen theme is the one stop of Tab in the column and is marked current', () => {
    const h = html({ current: 'view' });
    expect(count(h, /class="set-nav-item[^"]*"/g)).toBe(4);
    expect(count(h, /tabindex="0"/g)).toBe(1);
    expect(count(h, /tabindex="-1"/g)).toBe(3);
    expect(h).toMatch(/class="set-nav-item on" aria-current="true" tabindex="0" data-id="view"/);
    expect(words(h).slice(-2)).toEqual(['Вид и звук', 'Звук, когда Claude ждёт тебя']);
  });

  it('a theme of two lists heads each; a theme gone from the column (not shown) — the first one', () => {
    const w = words(html({ current: 'models' }));
    expect(w.slice(-5)).toEqual(['Модели', 'Провайдеры', 'OpenRouter', 'Модели со своими инструкциями', 'Opus без ограничений']);
    expect(words(html({ current: 'review' })).slice(-2)).toEqual(['Сессии Claude', 'Глубина размышлений']);
  });

  it('a group with no theme is not drawn; no theme at all — one line', () => {
    expect(html({ themes: THEMES.filter((t) => t.scope !== 'project') })).not.toContain('Проект qed');
    expect(words(html({ themes: [] }))).toEqual(['Настройки', 'Настроек пока нет']);
  });
});

describe('the phone: a list of themes, a theme over it with «назад»', () => {
  it('nothing open — the themes as rows under their groups, no rows of a theme', () => {
    const h = html({ narrow: true });
    expect(h).not.toContain('set-nav');
    expect(count(h, /class="set-row set-theme"/g)).toBe(4);
    expect(words(h)).toEqual(['Настройки', 'Вся программа', 'Сессии Claude', 'Модели', 'Этот компьютер', 'Вид и звук', 'Проект qed', 'Задачи и выкладка']);
  });

  it('a theme open — «назад» and its name in the head, its rows under it', () => {
    const h = html({ narrow: true, current: 'view' });
    expect(h).toContain('aria-label="Назад к темам настроек"');
    expect(h).not.toContain('set-theme');
    expect(words(h)).toEqual(['Вид и звук', 'Звук, когда Claude ждёт тебя']);
  });
});

describe('the themes of the app (T-102 → T-188)', () => {
  it('the column in its order and groups; old names gone', () => {
    expect(SETTINGS_THEMES.map((t) => `${t.scope}:${t.title}`)).toEqual([
      'app:Сессии',
      'app:Модели',
      'app:Роли агентов',
      'app:Встроенные скиллы',
      'app:Названия и связи',
      'app:Второе мнение',
      'app:Голосовой ввод',
      'app:Статус в Discord',
      'app:Устройства',
      'app:Сервер и сеть',
      'app:Сеть',
      'local:Внешний вид',
      'local:Устройства',
      'project:Выкладка',
    ]);
    expect(SETTINGS_THEMES.find((t) => t.id === 'view')?.sections.map((s) => s.title)).toEqual([undefined, 'Панели и звук']);
    expect(SETTINGS_THEMES.find((t) => t.id === 'models')?.sections.map((s) => s.title)).toEqual(['Провайдеры', 'Профили']);
    expect(SETTINGS_THEMES.find((t) => t.id === 'roles')?.sections.map((s) => s.title)).toEqual(['Готовые', 'Свои', 'Контекст сессии', 'Журнал вызовов']);
    expect(SETTINGS_THEMES.find((t) => t.id === 'skills')?.sections.map((s) => s.title)).toEqual(['Дополнительные', 'Базовые']);
    // T-300: no line under a list's title anywhere — the titles say it
    expect(SETTINGS_THEMES.every((t) => t.sections.every((s) => !s.note))).toBe(true);
  });

  it('the proxy stands in «Сервер и сеть» with the stop of the server, not in «Голосовой ввод»', () => {
    const voice: VoiceStatus = { key: 'sk-or-…7f3a', model: null, default_model: 'google/gemini-2.5-flash', proxy: null, engine: 'openrouter', codex: { login: 'none' } as VoiceStatus['codex'] };
    setState({ voice });
    const pick = SETTINGS_THEMES.filter((t) => t.id === 'voice' || t.id === 'network');
    const network = words(html({ themes: pick, current: 'network' }));
    expect(network).toContain('Прокси');
    expect(network).toContain('Напрямую');
    expect(network).toContain('Только через прокси');
    expect(network).toContain('Добавить');
    expect(network.join(' ')).not.toMatch(/Не задан|подключается без прокси/);
    expect(network).toContain('Выключить сервер');
    const voiceRows = words(html({ themes: pick, current: 'voice' }));
    expect(voiceRows).toContain('Ключ OpenRouter');
    expect(voiceRows).not.toContain('Прокси');
  });

  it('T-351 / T-370: «Встроенные скиллы» shows quiet switches for optional skills, static badges for core skills, adapts for phone, paired devices and old server', () => {
    const skillsOnly = SETTINGS_THEMES.filter((t) => t.id === 'skills');
    const settings = {
      settings: {
        disabled_skills: ['qed-visual'],
      },
    } as unknown as SettingsResponse;
    setState({ settings });

    // PC: optional skills have quiet switches (5 switches), core skills keep static «Всегда включён» (4 badges)
    const pc = html({ themes: skillsOnly, current: 'skills' });
    expect(pc).toContain('Встроенные скиллы');
    expect(pc).toContain('Дополнительные');
    expect(pc).toContain('Базовые');
    expect(pc).toContain('/qed-visual');
    expect(pc).toContain('/qed-notify');
    expect(pc).toContain('/qed-device');
    expect(pc).toContain('/qed-later');
    expect(pc).toContain('/qed-agent');
    expect(pc).toContain('/qed-task');
    expect(pc).toContain('/qed-done');
    expect(pc).toContain('/qed-review');
    expect(pc).toContain('/qed-release');
    expect(count(pc, /role="switch"/g)).toBe(5);
    expect(count(pc, /role="radiogroup"/g)).toBe(0);
    expect(count(pc, /Всегда включён/g)).toBe(4);
    expect(pc).not.toContain('type="range"');
    // qed-visual is off, qed-notify is on
    expect(pc).toMatch(/role="switch" aria-checked="false" aria-label="Макеты и HTML-отчёты" data-state="off"/);
    expect(pc).toMatch(/role="switch" aria-checked="true" aria-label="Уведомления на телефон" data-state="on"/);

    // Phone layout: listed under «Вся программа» and opens under back-header
    const phoneList = html({ themes: skillsOnly, narrow: true });
    expect(words(phoneList)).toEqual(['Настройки', 'Вся программа', 'Встроенные скиллы']);
    const phoneOpen = html({ themes: skillsOnly, narrow: true, current: 'skills' });
    expect(phoneOpen).toContain('aria-label="Назад к темам настроек"');
    expect(phoneOpen).toContain('/qed-visual');

    // Paired device without settings right: points to PC
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: {
          id: 'phone',
          name: 'Телефон',
          added: '',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: false },
        },
      },
    });
    const denied = html({ themes: skillsOnly, current: 'skills' });
    expect(denied).toContain('Открой на компьютере «Настройки» → «Встроенные скиллы»');
    expect(denied).not.toContain('/qed-visual');

    // Paired device WITH settings right: full controls available
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: {
          id: 'mac',
          name: 'MacBook',
          added: '',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: true },
        },
      },
    });
    const allowed = html({ themes: skillsOnly, current: 'skills' });
    expect(allowed).toContain('/qed-visual');
    expect(count(allowed, /role="switch"/g)).toBe(5);

    // Old server without disabled_skills: disables optional switches in unknown state (not pretending to be Off) and shows alert
    resetAccess();
    setState({ settings: { settings: {} } as unknown as SettingsResponse });
    const oldSrv = html({ themes: skillsOnly, current: 'skills' });
    expect(oldSrv).toContain('role="alert"');
    expect(count(oldSrv, /data-state="unknown"/g)).toBe(5);
    expect(count(oldSrv, /disabled=""/g)).toBe(5);
  });

  it('T-373: «Сессии» renders «Субагенты через доску QED» quiet switch on PC and permitted device, hides it on unpermitted device and old server', () => {
    const sessionsOnly = SETTINGS_THEMES.filter((t) => t.id === 'claude');
    setState({
      settings: {
        settings: {
          agent_permissions: 'safe',
          board_subagents: true,
          blocked_mcps: [],
          time_zone: null,
          agy_bridge_family: null,
        },
      } as unknown as SettingsResponse,
    });
    const onHtml = html({ themes: sessionsOnly, current: 'claude' });
    expect(onHtml).toContain('Субагенты через доску QED');
    expect(onHtml).toMatch(/role="switch" aria-checked="true" aria-label="Субагенты через доску QED" data-state="on"/);

    setState({
      settings: {
        settings: {
          agent_permissions: 'safe',
          board_subagents: false,
          blocked_mcps: [],
          time_zone: null,
          agy_bridge_family: null,
        },
      } as unknown as SettingsResponse,
    });
    const offHtml = html({ themes: sessionsOnly, current: 'claude' });
    expect(offHtml).toMatch(/role="switch" aria-checked="false" aria-label="Субагенты через доску QED" data-state="off"/);

    // Paired device WITHOUT settings permission does not see the toggle
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: {
          id: 'phone',
          name: 'Телефон',
          added: '',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: false },
        },
      },
    });
    expect(html({ themes: sessionsOnly, current: 'claude' })).not.toContain('Субагенты через доску QED');

    // Paired device WITH settings permission sees the toggle
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: {
          id: 'mac',
          name: 'MacBook',
          added: '',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: true },
        },
      },
    });
    expect(html({ themes: sessionsOnly, current: 'claude' })).toContain('Субагенты через доску QED');

    // Old server without board_subagents omits the row cleanly
    resetAccess();
    setState({ settings: { settings: { agent_permissions: 'safe' } } as unknown as SettingsResponse });
    expect(html({ themes: sessionsOnly, current: 'claude' })).not.toContain('Субагенты через доску QED');
  });

  it('T-376: «Сессии» renders «Защита корня домашней папки», «Папка проектов» and «Папка отчётов и черновиков» with auto-detected paths', () => {
    const sessionsOnly = SETTINGS_THEMES.filter((t) => t.id === 'claude');
    setState({
      settings: {
        settings: {
          agent_permissions: 'safe',
          board_subagents: true,
          protect_home_root: true,
          projects_dir: null,
          artifacts_dir: null,
          blocked_mcps: [],
          time_zone: null,
          agy_bridge_family: null,
        },
        effective_projects_dir: 'C:\\Users\\dev\\VSCode',
        effective_artifacts_dir: 'C:\\Users\\dev\\qed-files',
      } as unknown as SettingsResponse,
    });
    const onHtml = html({ themes: sessionsOnly, current: 'claude' });
    expect(onHtml).toContain('Защита корня домашней папки');
    expect(onHtml).toMatch(/role="switch" aria-checked="true" aria-label="Защита корня домашней папки" data-state="on"/);
    expect(onHtml).toContain('Папка проектов');
    expect(onHtml).toContain('Автовыбор: C:\\Users\\dev\\VSCode');
    expect(onHtml).toContain('Папка отчётов и черновиков');
    expect(onHtml).toContain('По умолчанию: C:\\Users\\dev\\qed-files (reports/ и scratch/)');

    // Off state
    setState({
      settings: {
        settings: {
          agent_permissions: 'safe',
          protect_home_root: false,
          projects_dir: '~/MyProjects',
          artifacts_dir: '~/my-artifacts',
        },
        effective_projects_dir: 'C:\\Users\\dev\\MyProjects',
        effective_artifacts_dir: 'C:\\Users\\dev\\my-artifacts',
      } as unknown as SettingsResponse,
    });
    const offHtml = html({ themes: sessionsOnly, current: 'claude' });
    expect(offHtml).toMatch(/role="switch" aria-checked="false" aria-label="Защита корня домашней папки" data-state="off"/);
    expect(offHtml).toContain('value="~/MyProjects"');
    expect(offHtml).toContain('value="~/my-artifacts"');

    // Paired device without settings right hides all three
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: {
          id: 'phone',
          name: 'Телефон',
          added: '',
          last_seen: null,
          online: true,
          push: false,
          permissions: { board: true, files: false, commands: false, settings: false },
        },
      },
    });
    const denied = html({ themes: sessionsOnly, current: 'claude' });
    expect(denied).not.toContain('Защита корня домашней папки');
    expect(denied).not.toContain('Папка проектов');
    expect(denied).not.toContain('Папка отчётов и черновиков');

    // Old server omits rows cleanly
    resetAccess();
    setState({ settings: { settings: { agent_permissions: 'safe' } } as unknown as SettingsResponse });
    const oldHtml = html({ themes: sessionsOnly, current: 'claude' });
    expect(oldHtml).not.toContain('Защита корня домашней папки');
    expect(oldHtml).not.toContain('Папка проектов');
    expect(oldHtml).not.toContain('Папка отчётов и черновиков');
  });
});

describe('the store: the open theme', () => {
  it('chosen while the window is open, forgotten when it closes — the phone opens on its list again', () => {
    setSettingsOpen(true);
    setSettingsTheme('voice');
    expect(getState().settingsTheme).toBe('voice');
    setSettingsTheme(null);
    expect(getState().settingsTheme).toBeNull();
    setSettingsTheme('view');
    setSettingsOpen(false);
    expect(getState()).toMatchObject({ settingsOpen: false, settingsTheme: null });
  });
});
