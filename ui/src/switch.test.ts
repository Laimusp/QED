import { describe, expect, it } from 'vitest';
import { createElement, type MouseEvent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelProfile, Provider } from '@shared/api';
import { Switch, canTriggerRowToggle } from './components/Switch';
import { ProfilesSettings } from './components/ProfilesSettings';
import { ProvidersSettings } from './components/ProvidersSettings';
import { DeviceAccess } from './remote/RemoteSection';
import { resetAccess } from './remote/access';
import { resetStore, setState } from './store';

describe('Switch & row toggle rules (T-370)', () => {
  it('renders distinct on, off and unknown states without presenting unknown as off', () => {
    const on = renderToStaticMarkup(createElement(Switch, { checked: true, label: 'Тест', onChange: () => {} }));
    expect(on).toContain('role="switch"');
    expect(on).toContain('aria-checked="true"');
    expect(on).toContain('data-state="on"');
    expect(on).toContain('class="switch on"');
    expect(on).not.toContain('disabled');

    const off = renderToStaticMarkup(createElement(Switch, { checked: false, label: 'Тест', onChange: () => {} }));
    expect(off).toContain('aria-checked="false"');
    expect(off).toContain('data-state="off"');
    expect(off).toContain('class="switch"');
    expect(off).not.toContain('disabled');

    const unknown = renderToStaticMarkup(createElement(Switch, { checked: null, label: 'Тест', onChange: () => {} }));
    expect(unknown).toContain('aria-checked="false"');
    expect(unknown).toContain('data-state="unknown"');
    expect(unknown).toContain('class="switch unknown"');
    expect(unknown).toContain('disabled=""');
  });

  it('canTriggerRowToggle ignores nested controls and active text selections so clicks toggle at most once', () => {
    const row = {} as HTMLElement;
    const mkEvent = (closestHit: unknown): MouseEvent<HTMLElement> =>
      ({
        currentTarget: row,
        target: { closest: () => closestHit },
      }) as unknown as MouseEvent<HTMLElement>;

    expect(canTriggerRowToggle(mkEvent(null))).toBe(true);
    expect(canTriggerRowToggle(mkEvent(row))).toBe(true);
    expect(canTriggerRowToggle(mkEvent({ tagName: 'BUTTON' }))).toBe(false);
    expect(canTriggerRowToggle(mkEvent({ tagName: 'A' }))).toBe(false);
  });

  it('DeviceAccess renders unknown disabled switch before browser push state resolves (never claims Off while loading)', () => {
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: { id: 'd1', name: 'iPhone', added: '2026-12-23T10:00:00Z', last_seen: null, online: true, push: false },
      },
    });
    const html = renderToStaticMarkup(createElement(DeviceAccess));
    expect(html).toContain('Уведомления, когда сессия ждёт');
    expect(html).toMatch(/role="switch"[^>]*data-state="unknown"[^>]*disabled=""/);
    expect(html).not.toContain('role="radiogroup"');
    resetAccess();
  });

  it('ProvidersSettings and ProfilesSettings keep «Удалить» out of collapsed rows and inside the open/edit view', () => {
    resetStore();
    const provider: Provider = {
      id: 'p1',
      name: 'OpenRouter',
      base_url: 'https://openrouter.ai/api',
      service: 'openrouter',
      format: 'anthropic',
      key_hint: 'sk-…1234',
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
    const profile: ModelProfile = { id: 'pr1', name: 'Аудит', model: 'opus', prompt: 'Инструкции' };
    setState({
      providers: { providers: [provider], proxy: 'socks5://127.0.0.1:1080' },
      profiles: { profiles: [profile], dir: '' },
      models: { models: [{ value: 'opus', name: 'Opus 5.5', resolved: 'claude-opus-5-5', efforts: ['low', 'high'] }], fetched_at: '' },
    });

    const provClosed = renderToStaticMarkup(createElement(ProvidersSettings));
    expect(provClosed).toContain('aria-expanded="false"');
    expect(provClosed).toContain('1 ключ');
    expect(provClosed).not.toContain('>Удалить<');

    const provOpen = renderToStaticMarkup(createElement(ProvidersSettings, { open: 'p1' }));
    expect(provOpen).toContain('aria-expanded="true"');
    expect(provOpen).toContain('Удалить провайдера');
    expect(provOpen).toContain('>Удалить<');
    expect(provOpen).toMatch(/role="switch" aria-checked="true" aria-label="Держать сессию у одного поставщика"/);
    expect(provOpen).toMatch(/role="switch" aria-checked="false" aria-label="Строгий режим"/);
    expect(provOpen).toMatch(/role="switch" aria-checked="false" aria-label="Требовать прокси"/);

    const profClosed = renderToStaticMarkup(createElement(ProfilesSettings));
    expect(profClosed).toContain('Изменить');
    expect(profClosed).not.toContain('>Удалить<');
    resetStore();
  });
});
