import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_VOICE_ARCHIVE,
  DEFAULT_VOICE_CHUNKING,
  DEFAULT_VOICE_HOTKEY,
  formatVoiceArchiveBytes,
  formatVoiceArchiveCount,
  parseVoiceArchiveMaxMbInput,
  parseVoiceChunkSecondsInput,
  type VoiceStatus,
} from '@shared/api';
import { ArchiveRows, ChunkingRows, HotkeyRow, ProxyRow, VoiceSettings } from '../components/VoiceSettings';
import { VoiceBar } from '../components/chat/Voice';
import { getState, resetStore, setState } from '../store';
import { rest } from '../api';
import { fetchFreshVoiceStatus, saveVoice, loadVoiceModels, notReadyWords, voiceReady } from './settings';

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

  it('does not replace a local selection with a delayed online warm-up', async () => {
    let finish!: (v: VoiceStatus) => void;
    vi.spyOn(rest, 'voice').mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.spyOn(rest, 'patchVoice').mockResolvedValueOnce({ ...status, engine: 'local' });
    const earlier = fetchFreshVoiceStatus(true);
    await saveVoice({ engine: 'local' });
    finish(status);
    expect(await earlier).toBeNull();
    expect(getState().voice?.engine).toBe('local');
  });

  it('shows local controls without exposing online settings or assuming an installed model', () => {
    const local: VoiceStatus = { ...status, engine: 'local', voice_target: 'pinned', key: 'masked' };
    setState({ voice: local });
    const markup = renderToStaticMarkup(createElement(VoiceSettings));
    for (const word of ['Локально на ПК', 'Добавить с ПК', 'Видеокарта', 'Выгрузка', 'Клавиши записи']) expect(markup).toContain(word);
    expect(markup).not.toContain('Ключ OpenRouter');
    expect(markup).not.toContain('Адрес распознавания');
    expect(voiceReady(local)).toBe(false);
    expect(voiceReady({ ...local, local: { model: 'a'.repeat(64), device: null, idle: 5, language: null } })).toBe(true);
    expect(voiceReady({ ...local, engine: 'other' as never })).toBe(false);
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
    expect(network).toContain('Подключение');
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

  it('renders chunked dictation controls for all voice engines, hides sub-rows while disabled, and validates integer seconds strictly', () => {
    // Available for every engine: OpenAI-compatible, OpenRouter, Codex, and local on PC
    for (const engine of ['openai', 'openrouter', 'codex'] as const) {
      setState({ voice: { ...status, engine, chunking: DEFAULT_VOICE_CHUNKING } });
      const offHtml = renderToStaticMarkup(createElement(VoiceSettings));
      expect(offHtml).toContain('Распознавать по частям');
      expect(offHtml).toContain('Отмена не вернёт переданные части');
      expect(offHtml).not.toContain('Длина части, с');
      expect(offHtml).not.toContain('Разделять на паузах');
    }

    // Local engine shows offline PC hint instead of cloud-upload warning
    setState({ voice: { ...status, engine: 'local', voice_target: 'pinned', chunking: DEFAULT_VOICE_CHUNKING } });
    const localOffHtml = renderToStaticMarkup(createElement(VoiceSettings));
    expect(localOffHtml).toContain('Распознавать по частям');
    expect(localOffHtml).toContain('Части распознаются на ПК с QED во время записи');
    expect(localOffHtml).not.toContain('Отмена не вернёт переданные части');
    expect(localOffHtml).not.toContain('Длина части, с');

    setState({ voice: { ...status, engine: 'local', voice_target: 'pinned', chunking: { enabled: true, seconds: 10, pause_split: true } } });
    const localOnHtml = renderToStaticMarkup(createElement(VoiceSettings));
    expect(localOnHtml).toContain('Длина части, с');
    expect(localOnHtml).toContain('Разделять на паузах');

    // Enabled shows duration and pause toggle (default ON)
    setState({ voice: { ...status, engine: 'codex', chunking: { enabled: true, seconds: 10, pause_split: true } } });
    const onHtml = renderToStaticMarkup(createElement(ChunkingRows));
    expect(onHtml).toContain('Длина части, с');
    expect(onHtml).toContain('value="10"');
    expect(onHtml).toContain('Разделять на паузах');
    expect(onHtml).toContain('После интервала ждёт паузу');

    // Pause split OFF warns about cutting mid-word
    setState({ voice: { ...status, engine: 'codex', chunking: { enabled: true, seconds: 5, pause_split: false } } });
    const strictHtml = renderToStaticMarkup(createElement(ChunkingRows));
    expect(strictHtml).toContain('value="5"');
    expect(strictHtml).toContain('может разорвать слово на стыке');

    // Older server without chunking shows warning
    const { chunking: _c, ...oldStatus } = status;
    setState({ voice: { ...oldStatus, engine: 'codex' } });
    expect(renderToStaticMarkup(createElement(ChunkingRows))).toContain('Сервер старой версии');

    // Strict input parsing rejects floats, empty string, out-of-range
    expect(parseVoiceChunkSecondsInput('5')).toEqual({ ok: true, value: 5 });
    expect(parseVoiceChunkSecondsInput('10')).toEqual({ ok: true, value: 10 });
    expect(parseVoiceChunkSecondsInput('60')).toEqual({ ok: true, value: 60 });
    expect(parseVoiceChunkSecondsInput('').ok).toBe(false);
    expect(parseVoiceChunkSecondsInput('5.5').ok).toBe(false);
    expect(parseVoiceChunkSecondsInput('4').ok).toBe(false);
    expect(parseVoiceChunkSecondsInput('61').ok).toBe(false);
    expect(parseVoiceChunkSecondsInput('10s').ok).toBe(false);

    // VoiceBar shows chunk mode before first send, active transfer after send, and accumulation after early stop
    const barIdle = renderToStaticMarkup(
      createElement(VoiceBar, {
        touch: false,
        v: {
          phase: { kind: 'recording', rec: { level: () => 0, seconds: () => 7, stop: async () => new Blob(), cancel: () => {} } },
          secs: 7,
          problem: null,
          chunked: { sent: 0, inflight: 0, done: 0, stopped: false, stoppedEarly: false },
          start: () => {},
          stop: () => {},
          cancel: () => {},
          retry: () => {},
          retryWhole: () => {},
          dismiss: () => {},
        },
      }),
    );
    expect(barIdle).toContain('по частям · 0:07');
    expect(barIdle).not.toContain('передаю');

    const barSending = renderToStaticMarkup(
      createElement(VoiceBar, {
        touch: false,
        v: {
          phase: { kind: 'recording', rec: { level: () => 0, seconds: () => 7, stop: async () => new Blob(), cancel: () => {} } },
          secs: 7,
          problem: null,
          chunked: { sent: 1, inflight: 1, done: 0, stopped: false, stoppedEarly: false },
          start: () => {},
          stop: () => {},
          cancel: () => {},
          retry: () => {},
          retryWhole: () => {},
          dismiss: () => {},
        },
      }),
    );
    expect(barSending).toContain('передаю · 0:07');

    const barStopped = renderToStaticMarkup(
      createElement(VoiceBar, {
        touch: false,
        v: {
          phase: { kind: 'recording', rec: { level: () => 0, seconds: () => 9, stop: async () => new Blob(), cancel: () => {} } },
          secs: 9,
          problem: null,
          chunked: { sent: 1, inflight: 0, done: 0, stopped: false, stoppedEarly: true },
          start: () => {},
          stop: () => {},
          cancel: () => {},
          retry: () => {},
          retryWhole: () => {},
          dismiss: () => {},
        },
      }),
    );
    expect(barStopped).toContain('накопление · 0:09');

    const barLocal = renderToStaticMarkup(
      createElement(VoiceBar, {
        touch: false,
        v: {
          phase: { kind: 'recording', rec: { level: () => 0, seconds: () => 12, stop: async () => new Blob(), cancel: () => {} } },
          secs: 12,
          problem: null,
          chunked: { sent: 1, inflight: 1, done: 0, stopped: false, stoppedEarly: false, local: true },
          start: () => {},
          stop: () => {},
          cancel: () => {},
          retry: () => {},
          retryWhole: () => {},
          dismiss: () => {},
        },
      }),
    );
    expect(barLocal).toContain('передаю · 0:12');
    expect(barLocal).toContain('без отправки в облако');
  });

  it('renders voice archive toggle, stats, clear button, MB limit and old-server fallback (T-421)', () => {
    // Off & empty: compact single switch row, no sub-rows
    setState({ voice: { ...status, archive: { ...DEFAULT_VOICE_ARCHIVE, count: 0, bytes: 0 } } });
    const offEmpty = renderToStaticMarkup(createElement(VoiceSettings));
    expect(offEmpty).toContain('Сохранять записи диктовки');
    expect(offEmpty).not.toContain('Архив записей');
    expect(offEmpty).not.toContain('Ограничение объёма, МБ');

    // Off & non-empty: stats and enabled Clear button stay visible while limit row stays hidden
    setState({ voice: { ...status, archive: { enabled: false, max_mb: 500, count: 3, bytes: 1_572_864 } } });
    const offNonEmpty = renderToStaticMarkup(createElement(ArchiveRows));
    expect(offNonEmpty).toContain('Архив записей');
    expect(offNonEmpty).toContain('3 записи · 1,5 МБ');
    expect(offNonEmpty).toContain('Очистить');
    expect(offNonEmpty).not.toContain('Ограничение объёма, МБ');

    // On & empty: shows stats («Пока нет записей», Clear disabled) and MB limit input
    setState({ voice: { ...status, archive: { enabled: true, max_mb: 750, count: 0, bytes: 0 } } });
    const onEmpty = renderToStaticMarkup(createElement(ArchiveRows));
    expect(onEmpty).toContain('Пока нет записей');
    expect(onEmpty).toContain('Ограничение объёма, МБ');
    expect(onEmpty).toContain('value="750"');
    expect(onEmpty).toMatch(/disabled=""[^>]*>Очистить/);

    // Older server without archive field shows warning
    const { archive: _a, ...oldStatus } = status;
    setState({ voice: oldStatus });
    expect(renderToStaticMarkup(createElement(ArchiveRows))).toContain('Сервер старой версии');

    // Pluralization, byte formatting and strict MB validation
    expect(formatVoiceArchiveCount(0)).toBe('0 записей');
    expect(formatVoiceArchiveCount(1)).toBe('1 запись');
    expect(formatVoiceArchiveCount(2)).toBe('2 записи');
    expect(formatVoiceArchiveCount(5)).toBe('5 записей');
    expect(formatVoiceArchiveCount(21)).toBe('21 запись');
    expect(formatVoiceArchiveBytes(512)).toBe('512 Б');
    expect(formatVoiceArchiveBytes(1536)).toBe('1,5 КБ');
    expect(formatVoiceArchiveBytes(1024 * 1024 * 2.5)).toBe('2,5 МБ');
    expect(parseVoiceArchiveMaxMbInput('50')).toEqual({ ok: true, value: 50 });
    expect(parseVoiceArchiveMaxMbInput('10240')).toEqual({ ok: true, value: 10240 });
    expect(parseVoiceArchiveMaxMbInput('49').ok).toBe(false);
    expect(parseVoiceArchiveMaxMbInput('10241').ok).toBe(false);
    expect(parseVoiceArchiveMaxMbInput('500.5').ok).toBe(false);
    expect(parseVoiceArchiveMaxMbInput('').ok).toBe(false);
  });
});
