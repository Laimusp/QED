import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_VOICE_HOTKEY, type VoiceStatus } from '@shared/api';
import { HotkeyRow, ProxyRow, VoiceSettings } from '../components/VoiceSettings';
import { resetStore, setState } from '../store';
import { rest } from '../api';
import { loadVoiceModels, notReadyWords, voiceReady } from './settings';

const status: VoiceStatus = {
  key: null, model: null, default_model: 'whisper', engine: 'openai',
  openai: { url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', has_key: false },
  codex: { login: 'none', plan: '', email: '' }, network_mode: 'strict-proxy',
  proxy: { kind: 'http', host: 'proxy.example.org', port: 8080, login: true },
  hotkey: DEFAULT_VOICE_HOTKEY,
};

describe('speech settings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetStore();
  });

  it('only fetches the OpenRouter speech catalog with the OpenRouter engine', async () => {
    const fetch = vi.spyOn(rest, 'voiceModels').mockResolvedValue({ models: [] });
    for (const engine of ['openai', 'codex'] as const) {
      setState({ voice: { ...status, engine } });
      await loadVoiceModels();
    }
    expect(fetch).not.toHaveBeenCalled();
    setState({ voice: { ...status, engine: 'openrouter' } });
    await loadVoiceModels();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('keeps an unset service disabled and allows local Whisper without an OpenRouter key', () => {
    expect(voiceReady(status)).toBe(true);
    expect(voiceReady({ ...status, openai: undefined })).toBe(false);
    for (const host of ['api.openai.com', 'api.groq.com']) {
      const openai = { ...status.openai!, url: `https://${host}/v1/audio/transcriptions` };
      expect(voiceReady({ ...status, openai, key: 'masked' })).toBe(false);
      expect(voiceReady({ ...status, openai: { ...openai, has_key: true } })).toBe(true);
    }
    expect(notReadyWords(status)).toContain('адрес');
  });

  it('offers the three routes and labels experimental ChatGPT separately from OpenAI-compatible services', () => {
    setState({ voice: status });
    const network = renderToStaticMarkup(createElement(ProxyRow));
    expect(network).toContain('Маршрут');
    expect(network).toContain('Общий');
    expect(network).toContain('Раздельный');
    expect(network).toContain('Подключение к сети');
    expect(network).toContain('Только через прокси');
    expect(network).toContain('Сначала через прокси');
    expect(network).toContain('Напрямую');
    expect(network).toContain('proxy.example.org');
    expect(network).not.toContain('Маршрут · Claude Code');
    const voice = renderToStaticMarkup(createElement(VoiceSettings));
    expect(voice).toContain('Groq');
    expect(voice).toContain('Адрес распознавания');
    expect(voice).toContain('whisper-1');
    expect(voice).toContain('ChatGPT через Codex (экспериментально)');
    expect(voice).not.toContain('Ключ OpenRouter');
    expect(voice).not.toContain('proxy.example.org');
  });

  it('renders per-agent controls in split mode, warns on SOCKS for Claude/Codex and keeps providers independent', () => {
    setState({
      voice: {
        ...status,
        network_mode: 'direct',
        network_scope: 'split',
        network_agents: { claude: 'proxy', codex: 'direct', antigravity: 'proxy' },
        proxy: { kind: 'socks5', host: 'proxy.example.org', port: 1080, login: false },
      },
    });
    const split = renderToStaticMarkup(createElement(ProxyRow));
    expect(split).toContain('Сервисы и провайдеры');
    expect(split).toContain('Требовать прокси');
    expect(split).toContain('Маршрут · Claude Code');
    expect(split).toContain('Маршрут · Codex');
    expect(split).toContain('Маршрут · Antigravity');
    expect(split).toContain('Через прокси');
    expect(split).toContain('Claude Code поддерживает только HTTP или HTTPS');
    expect(split).not.toContain('Codex поддерживает только HTTP или HTTPS');
    expect(split).not.toContain('Antigravity поддерживает только HTTP или HTTPS');

    // Without a saved proxy in split mode, «Через прокси» buttons are disabled
    setState({
      voice: {
        ...status,
        network_mode: 'direct',
        network_scope: 'split',
        network_agents: { claude: 'direct', codex: 'direct', antigravity: 'direct' },
        proxy: null,
      },
    });
    const noProxy = renderToStaticMarkup(createElement(ProxyRow));
    expect(noProxy).toContain('Маршрут · Claude Code');
    expect((noProxy.match(/disabled=""[^>]*>Через прокси/g) ?? []).length).toBe(3);
  });

  it('renders voice recording hotkey presets, disabled mode, custom combo and old-server fallback', () => {
    setState({ voice: status });
    const defHtml = renderToStaticMarkup(createElement(HotkeyRow));
    expect(defHtml).toContain('Клавиши записи');
    expect(defHtml).toContain('Выключено');
    expect(defHtml).toContain('Alt+Q');
    expect(defHtml).toContain('Alt+S');
    expect(defHtml).toContain('Ctrl+Shift+Space');
    expect(defHtml).toContain('Задать своё');
    expect(defHtml).toContain('Старт и остановка в открытом чате');

    setState({ voice: { ...status, hotkey: null } });
    const offHtml = renderToStaticMarkup(createElement(HotkeyRow));
    expect(offHtml).toContain('<option value="off" selected="">Выключено</option>');
    expect(offHtml).not.toContain('Старт и остановка в открытом чате');

    setState({ voice: { ...status, hotkey: 'Ctrl+KeyB' } });
    const customHtml = renderToStaticMarkup(createElement(HotkeyRow));
    expect(customHtml).toContain('Своё · Ctrl+B');

    const { hotkey: _omit, ...oldStatus } = status;
    setState({ voice: oldStatus });
    const oldHtml = renderToStaticMarkup(createElement(HotkeyRow));
    expect(oldHtml).toContain('Сервер старой версии');
  });
});
