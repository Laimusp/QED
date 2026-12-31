/** Regression tests for shared Settings form primitives (T-428). */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SettingsResponse } from '@shared/api';

let storeHookCalls = 0;

vi.mock('../../store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../store')>();
  return {
    ...actual,
    useStore: ((selector: Parameters<typeof actual.useStore>[0]) => {
      storeHookCalls++;
      return actual.useStore(selector);
    }) as typeof actual.useStore,
  };
});

import { rest } from '../../api';
import { loadSettings, resetSettingsSync } from '../../settings';
import { resetStore, setState } from '../../store';
import { PreferenceSwitch } from './primitives';

const SAMPLE_SETTINGS = {
  settings: {
    agent_permissions: 'full',
    protect_home_root: true,
    updates_enabled: true,
  },
} as unknown as SettingsResponse;

describe('PreferenceSwitch hook stability on reload error (T-428)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetSettingsSync();
    resetStore();
    storeHookCalls = 0;
  });

  it('calls the exact same number of store hooks when settings reload fails with a server error', async () => {
    const fetchSettings = vi
      .spyOn(rest, 'settings')
      .mockResolvedValueOnce(SAMPLE_SETTINGS)
      .mockRejectedValueOnce(new Error('сервер недоступен'))
      .mockResolvedValueOnce(SAMPLE_SETTINGS);

    const renderSwitch = () => {
      storeHookCalls = 0;
      const html = renderToStaticMarkup(
        createElement(PreferenceSwitch, {
          field: 'agent_permissions',
          rowKey: 'fullAccess',
          label: 'Полный доступ агентов',
          hint: 'Могут менять файлы и запускать команды без подтверждения',
        }),
      );
      return { html, hooks: storeHookCalls };
    };

    // 1. Initial load succeeds
    await loadSettings();
    const ok = renderSwitch();
    expect(ok.hooks).toBe(3);
    expect(ok.html).toContain('data-state="on"');
    expect(ok.html).not.toContain('set-err');

    // 2. Subsequent reload fails while previous settings remain in store (triggers settingsError)
    await loadSettings();
    const failed = renderSwitch();
    expect(failed.hooks).toBe(ok.hooks);
    expect(failed.html).toContain('data-state="unknown"');
    expect(failed.html).toContain('Настройки не прочитаны: сервер недоступен');

    // 3. Recovery + refused save error keeps identical hook count
    await loadSettings();
    setState({ settingsSaveError: { keys: ['agent_permissions'], message: 'отказано' } });
    const refused = renderSwitch();
    expect(refused.hooks).toBe(ok.hooks);
    expect(refused.html).toContain('data-state="on"');
    expect(refused.html).toContain('Не сохранено: отказано');

    // 4. Missing field on an older server still calls all hooks before returning null
    setState({ settings: { settings: {} } as unknown as SettingsResponse, settingsError: null, settingsSaveError: null });
    const missing = renderSwitch();
    expect(missing.hooks).toBe(ok.hooks);
    expect(missing.html).toBe('');

    expect(fetchSettings).toHaveBeenCalledTimes(3);
  });
});
