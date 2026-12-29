/**
 * T-395 UI checks for Settings → «Ревью» (`HelperRows`) and Task panel split button + popover (`ReviewButton`).
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { HelperInfo } from '@shared/api';
import { HelperRows } from './Helpers';
import { ReviewButton, reviewStatusText } from './ReviewButton';
import { resetStore, setState } from '../store';

const noop = () => {};
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

const h = (id: HelperInfo['id'], state: HelperInfo['state'], extra: Partial<HelperInfo> = {}): HelperInfo => ({
  id,
  state,
  enabled: state === 'ready' || state === 'api-key',
  version: state === 'missing' ? '' : '1.0.0',
  plan: '',
  account: '',
  checked_at: null,
  model: null,
  effort: null,
  ...extra,
});

describe('Settings → «Ревью» (HelperRows, T-395)', () => {
  it('renders one recessed list with 3 expandable rows (Codex, Antigravity, Claude Code), neutral switches and desktop/phone hint', () => {
    const helpers = [
      h('codex', 'ready', { enabled: true, model: 'gpt-5.4', effort: 'high' }),
      h('antigravity', 'off', { enabled: false, auth_state: 'no-login' }),
      h('claude', 'missing', { enabled: false }),
    ];
    const pc = html(
      createElement(HelperRows, {
        helpers,
        limits: null,
        now: 0,
        phone: false,
        onToggle: noop,
        onAction: noop,
        onModel: noop,
        onEffort: noop,
      }),
    );

    expect(pc).toContain('class="set-list rv-list"');
    expect((pc.match(/<article class="rv-agent"/g) ?? []).length).toBe(3);
    expect((pc.match(/role="switch"/g) ?? []).length).toBe(3);
    // Order: Codex → Antigravity → Claude Code
    expect(pc.indexOf('>Codex<')).toBeLessThan(pc.indexOf('>Antigravity<'));
    expect(pc.indexOf('>Antigravity<')).toBeLessThan(pc.indexOf('>Claude Code<'));
    // T-416: colored harness icons in Settings → «Ревью» rows
    expect(pc).toContain('ic-harness-codex');
    expect(pc).toContain('ic-harness-antigravity');
    expect(pc).toContain('ic-harness-claude');
    // Codex enabled switch is on; Antigravity (off + no-login) & Claude (missing) switches are disabled
    expect(pc).toMatch(/aria-checked="true" aria-label="Codex по умолчанию для ревью"/);
    expect(pc).toMatch(/aria-checked="false" aria-label="Antigravity по умолчанию для ревью"[^>]*disabled=""/);
    expect(pc).toMatch(/aria-checked="false" aria-label="Claude Code по умолчанию для ревью"[^>]*disabled=""/);
    // Issues show amber warnings in summary & login/recheck actions in fold
    expect(pc).toContain('Нужен вход');
    expect(pc).toContain('Не установлен');
    expect(pc).toContain('Проверить снова');
    // No legacy Codex full-access row
    expect(pc).not.toContain('Доступ Codex');
    expect(pc).not.toContain('Второе мнение');
    // Desktop vs phone hint
    expect(pc).toContain('правой кнопкой мыши');

    const phone = html(
      createElement(HelperRows, {
        helpers,
        limits: null,
        now: 0,
        phone: true,
        onToggle: noop,
        onAction: noop,
        onModel: noop,
        onEffort: noop,
      }),
    );
    expect(phone).toContain('удерживай «Ревью» в задаче');
  });

  it('allows turning off an enabled agent even if its login broke later', () => {
    const brokenOn = [h('codex', 'no-login', { enabled: true })];
    const markup = html(
      createElement(HelperRows, {
        helpers: brokenOn,
        limits: null,
        now: 0,
        onToggle: noop,
        onAction: noop,
        onModel: noop,
        onEffort: noop,
      }),
    );
    // Switch must remain enabled so the user can turn it off!
    expect(markup).toMatch(/aria-checked="true" aria-label="Codex по умолчанию для ревью" data-state="on" class="switch on"/);
    expect(markup).not.toMatch(/aria-label="Codex по умолчанию для ревью"[^>]*disabled=""/);
    // Codex gets both «Войти» and «Проверить снова»
    expect(markup).toContain('>Войти<');
    expect(markup).toContain('>Проверить снова<');
  });
});

describe('Task panel «Ревью» split button & popover (ReviewButton, T-395)', () => {
  afterEach(() => resetStore());

  it('renders split button [ Ревью | ⌄ ] and chooser popover WITHOUT «Настройки» link and WITHOUT «После работы» toggle', () => {
    setState({
      helpers: [
        h('codex', 'ready', { enabled: true, model: 'gpt-5.4', effort: 'high' }),
        h('antigravity', 'off', { enabled: false, auth_state: 'ready' }),
        h('claude', 'off', { enabled: false, auth_state: 'no-login' }),
      ],
    });
    const out = html(
      createElement(ReviewButton, {
        taskId: 'T-007',
        analysis: false,
        who: 'Claude',
        live: true,
        onStart: noop,
        onStop: noop,
      }),
    );

    // Split button present
    expect(out).toContain('class="rv-launch"');
    expect(out).toContain('class="rv-quick"');
    expect(out).toContain('class="rv-choose"');
    expect(out).toContain('Ревью');
    expect(out).toContain('aria-label="Выбрать модели для ревью"');
    // Popover dialog with 3 checkboxes, harness icons and «Начать ревью»
    expect(out).toContain('class="rv-pop"');
    expect((out.match(/type="checkbox"/g) ?? []).length).toBe(3);
    expect(out).toContain('ic-harness-codex');
    expect(out).toContain('ic-harness-antigravity');
    expect(out).toContain('ic-harness-claude');
    expect(out).toContain('Начать ревью');
    // Unavailable claude checkbox is disabled and shows reason
    expect(out).toContain('Нужен вход');
    // Mandatory removals vs HTML mockup: NO «Настройки» link and NO «После работы» toggle!
    expect(out).not.toContain('Настройки');
    expect(out).not.toContain('После работы');
    expect(out).not.toContain('Второе мнение');
  });

  it('swaps to «Отменить» when queued and red «Остановить» (.rv-stop) when running, with compact status text', () => {
    setState({ helpers: [h('codex', 'ready', { enabled: true })] });

    const queued = html(
      createElement(ReviewButton, {
        taskId: 'T-007',
        analysis: false,
        who: 'Codex',
        live: true,
        review: { state: 'queued', agents: ['codex', 'claude'] },
        onStart: noop,
        onStop: noop,
      }),
    );
    expect(queued).toContain('Отменить');
    expect(queued).not.toContain('rv-launch');
    expect(reviewStatusText({ state: 'queued', agents: ['codex', 'claude'] }, 'Codex')).toBe('После работы Codex · Codex и Claude');

    const running = html(
      createElement(ReviewButton, {
        taskId: 'T-007',
        analysis: false,
        who: 'Codex',
        live: true,
        review: { state: 'running', agents: ['codex', 'antigravity'] },
        onStart: noop,
        onStop: noop,
      }),
    );
    expect(running).toContain('rv-stop');
    expect(running).toContain('Остановить');
    expect(running).not.toContain('rv-launch');
    expect(reviewStatusText({ state: 'running', agents: ['codex', 'antigravity'] }, 'Codex')).toBe('Ревью идёт · Codex и Antigravity');
  });
});
