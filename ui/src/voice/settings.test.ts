import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { VoiceStatus } from '@shared/api';
import { ProxyRow, VoiceSettings } from '../components/VoiceSettings';
import { resetStore, setState } from '../store';
import { rest } from '../api';
import { loadVoiceModels, notReadyWords, voiceReady } from './settings';

const status: VoiceStatus = {
  key: null, model: null, default_model: 'whisper', engine: 'openai',
  openai: { url: 'http://127.0.0.1:8080/v1/audio/transcriptions', model: 'whisper-1', has_key: false },
  codex: { login: 'none', plan: '', email: '' }, network_mode: 'strict-proxy',
  proxy: { kind: 'http', host: 'proxy.example.org', port: 8080, login: true },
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
    expect(network).toContain('Только через прокси');
    expect(network).toContain('Сначала через прокси');
    expect(network).toContain('Напрямую');
    expect(network).toContain('proxy.example.org');
    const voice = renderToStaticMarkup(createElement(VoiceSettings));
    expect(voice).toContain('Groq');
    expect(voice).toContain('Адрес распознавания');
    expect(voice).toContain('whisper-1');
    expect(voice).toContain('ChatGPT через Codex (экспериментально)');
    expect(voice).not.toContain('Ключ OpenRouter');
    expect(voice).not.toContain('proxy.example.org');
  });
});
