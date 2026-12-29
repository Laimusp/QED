/**
 * UI tests for T-418 multi-account management:
 * - Brand-colored harness SVG icons (Claude starburst, OpenAI Blossom for Codex, unique-ID Antigravity arch)
 * - Expanded limits card AccountQuickSwitcher (strictly hidden for 0–1 accounts, shown for >= 2)
 * - Settings «Аккаунты» view & 12-method 3-step Auth Wizard (PC vs remote ordering, duplicate, in-flight banner)
 * - Store WS delta updates for `accounts` and `account-login`
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccountsResponse, AccountView, AgentAccountsGroup, AgentKind } from '@shared/api';
import { AccountQuickSwitcher } from './components/AccountQuickSwitcher';
import { AccountAuthWizardBody, AccountsView, authMethodsOrder } from './components/AccountsSettings';
import { HARNESS_BRAND_COLORS, HarnessBrandIcon } from './components/HarnessBrandIcon';
import { resetAccess } from './remote/access';
import { applyServer, getState, resetStore, setAccounts } from './store';

function makeAccount(over: Partial<AccountView> & { id: string; agent: AgentKind; label: string }): AccountView {
  return {
    storage: 'isolated',
    auth_method: over.agent === 'claude' ? 'claudeai' : over.agent === 'codex' ? 'chatgpt' : 'google_code',
    auth_kind: 'subscription',
    email: `${over.id}@example.com`,
    plan: over.agent === 'claude' ? 'Max' : over.agent === 'codex' ? 'Plus' : 'Google AI Pro',
    status: 'ready',
    quota: { primary_used: 42, primary_label: over.agent === 'antigravity' ? 'Gemini' : '5 ч', windows: [], fetched_at: '2026-12-30T10:00:00Z' },
    auto_eligible: true,
    priority: 0,
    live_sessions: 0,
    created_at: '2026-12-30T09:00:00Z',
    ...over,
  };
}

function makeGroup(agent: AgentKind, over: Partial<AgentAccountsGroup> = {}): AgentAccountsGroup {
  return {
    agent,
    active_id: null,
    auto_switch: false,
    accounts: [],
    local_detected: null,
    login: null,
    installed: true,
    ...over,
  };
}

function makeSnapshot(over?: Partial<Record<AgentKind, Partial<AgentAccountsGroup>>>, remote = false): AccountsResponse {
  return {
    remote,
    agents: {
      claude: makeGroup('claude', over?.claude),
      codex: makeGroup('codex', over?.codex),
      antigravity: makeGroup('antigravity', over?.antigravity),
    },
  };
}

beforeEach(() => {
  resetAccess();
  resetStore();
});

describe('HarnessBrandIcon (T-418)', () => {
  it('renders Claude starburst, OpenAI Blossom for Codex (not cloud terminal), and unique-ID Google-colored Antigravity arch', () => {
    const claude = renderToStaticMarkup(createElement(HarnessBrandIcon, { agent: 'claude', size: 18 }));
    expect(claude).toContain(HARNESS_BRAND_COLORS.claude);
    expect(claude).toContain('M11.376 24');

    const codex = renderToStaticMarkup(createElement(HarnessBrandIcon, { agent: 'codex', size: 18 }));
    expect(codex).toContain(HARNESS_BRAND_COLORS.codex);
    // OpenAI Blossom 6-petal flower path signature (NOT cloud terminal `M11.347 9.622`)
    expect(codex).toContain('M508.749 317.399');
    expect(codex).not.toContain('M11.347 9.622');

    // Multiple Antigravity icons on the same page get distinct <clipPath> ids so SVG defs never collide
    const pair = renderToStaticMarkup(
      createElement('div', null, createElement(HarnessBrandIcon, { agent: 'antigravity', size: 18 }), createElement(HarnessBrandIcon, { agent: 'antigravity', size: 24 })),
    );
    const clipIds = [...pair.matchAll(/<clipPath id="([^"]+)"/g)].map((m) => m[1]);
    expect(clipIds).toHaveLength(2);
    expect(clipIds[0]).not.toBe(clipIds[1]);
    expect(pair).toContain(`clip-path="url(#${clipIds[0]})"`);
    expect(pair).toContain(`clip-path="url(#${clipIds[1]})"`);
  });
});

describe('AccountQuickSwitcher in expanded limits card (T-418)', () => {
  it('renders nothing when an agent has 0 or 1 accounts', () => {
    setAccounts(
      makeSnapshot({
        claude: {
          active_id: 'work',
          accounts: [makeAccount({ id: 'work', agent: 'claude', label: 'Рабочий' })],
        },
      }),
    );
    expect(renderToStaticMarkup(createElement(AccountQuickSwitcher, { agent: 'claude' }))).toBe('');
    expect(renderToStaticMarkup(createElement(AccountQuickSwitcher, { agent: 'codex' }))).toBe('');
  });

  it('renders interactive switcher when >= 2 accounts and read-only view without settings permission', () => {
    setAccounts(
      makeSnapshot({
        codex: {
          active_id: 'main',
          accounts: [
            makeAccount({ id: 'main', agent: 'codex', label: 'Основной', email: 'main@example.com' }),
            makeAccount({ id: 'team', agent: 'codex', label: 'Команда', email: 'team@example.com' }),
          ],
        },
      }),
    );
    const pcHtml = renderToStaticMarkup(createElement(AccountQuickSwitcher, { agent: 'codex' }));
    expect(pcHtml).toContain('aria-label="Сменить аккаунт Codex"');
    expect(pcHtml).toContain('Основной');

    // Paired device without settings permission gets read-only display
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
    const roHtml = renderToStaticMarkup(createElement(AccountQuickSwitcher, { agent: 'codex' }));
    expect(roHtml).toContain('lc-acct-readonly');
    expect(roHtml).toContain('Основной');
    expect(roHtml).not.toContain('Сменить аккаунт');
  });
});

describe('AccountsView & 12-method Auth Wizard (T-418)', () => {
  it('orders methods by PC vs remote context across all 3 harnesses', () => {
    expect(authMethodsOrder('claude', false)).toEqual({
      primary: ['claudeai', 'console', 'setup_token', 'anthropic_api_key'],
      secondary: [],
    });
    expect(authMethodsOrder('codex', false)).toEqual({
      primary: ['chatgpt', 'chatgpt_device', 'openai_api_key'],
      secondary: ['access_token'],
    });
    expect(authMethodsOrder('codex', true)).toEqual({
      primary: ['chatgpt_device', 'chatgpt', 'openai_api_key'],
      secondary: ['access_token'],
    });
    expect(authMethodsOrder('antigravity', false)).toEqual({
      primary: ['google_browser', 'google_code', 'gemini_api_key'],
      secondary: ['gcp_adc'],
    });
    expect(authMethodsOrder('antigravity', true)).toEqual({
      primary: ['google_code', 'google_browser', 'gemini_api_key'],
      secondary: ['gcp_adc'],
    });
  });

  it('renders all 3 harnesses, quotas, live sessions, local import button and in-flight login banner', () => {
    const data = makeSnapshot({
      claude: {
        active_id: 'studio',
        accounts: [
          makeAccount({ id: 'studio', agent: 'claude', label: 'Рабочий', email: 'studio@example.com', live_sessions: 2, quota: { primary_used: 45, primary_label: '5 ч', windows: [], fetched_at: '2026-12-30T10:00:00Z' } }),
          makeAccount({ id: 'home', agent: 'claude', label: 'Личный', email: 'home@example.com', quota: { primary_used: 92, primary_label: '5 ч', windows: [], fetched_at: '2026-12-30T10:00:00Z' } }),
        ],
        local_detected: { auth_method: 'claudeai', auth_kind: 'subscription', label: 'local@example.com', email: 'local@example.com' },
      },
      codex: {
        login: {
          agent: 'codex',
          method: 'chatgpt_device',
          phase: 'waiting_device_code',
          verification_url: 'https://auth.openai.com/codex/device',
          user_code: 'ABCD-1234',
          expires_at: '2026-12-30T10:15:00Z',
          activate: true,
          started_at: '2026-12-30T10:00:00Z',
        },
      },
    });
    const html = renderToStaticMarkup(createElement(AccountsView, { data, mainAgent: 'claude', remote: false, canEdit: true }));
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect(html).toContain('Antigravity');
    expect(html).toContain('Рабочий');
    expect(html).toContain('2 сессии');
    expect(html).toContain('Личный');
    expect(html).toContain('Подхватить текущий вход с компьютера');
    expect(html).toContain('Добавить аккаунт');
    expect(html).toContain('Ждёт код устройства');
    expect(html).toContain('Продолжить');
    expect(html).toContain('Правила и переключение');
  });

  it('renders Step 2 masked secret input, remote manual callback box, and Step 3 duplicate resolution', () => {
    const noop = async () => {};
    const baseProps = {
      now: Date.parse('2026-12-30T10:00:00Z'),
      busy: false,
      error: null,
      onLocalChange: () => {},
      onPickMethod: () => {},
      onSubmitSecret: noop,
      onCheckAdc: noop,
      onConfirmAdc: noop,
      onRecreateClaude: noop,
      onSubmitProof: noop,
      onResolveDuplicate: noop,
      onCommit: noop,
      onRetry: noop,
      onOtherWay: noop,
      onImportLocal: noop,
      onCopy: noop,
    };

    // Secret input must use type="password"
    const secretHtml = renderToStaticMarkup(
      createElement(AccountAuthWizardBody, {
        ...baseProps,
        agent: 'claude',
        group: makeGroup('claude'),
        remote: false,
        local: { agent: 'claude', localMethod: 'setup_token', label: '', email: '', sso: false, activate: true },
      }),
    );
    expect(secretHtml).toContain('type="password"');
    expect(secretHtml).toContain('claude setup-token');

    // Remote browser OAuth expands manual callback URL box directly (no collapsed <details>)
    const remoteOauth = renderToStaticMarkup(
      createElement(AccountAuthWizardBody, {
        ...baseProps,
        agent: 'claude',
        group: makeGroup('claude', {
          login: {
            agent: 'claude',
            method: 'claudeai',
            phase: 'waiting_browser',
            url: 'https://claude.ai/oauth/authorize?state=abc',
            allow_manual_url: true,
            activate: true,
            started_at: '2026-12-30T10:00:00Z',
          },
        }),
        remote: true,
        local: { agent: 'claude', localMethod: null, label: '', email: '', sso: false, activate: true },
      }),
    );
    expect(remoteOauth).toContain('Адрес страницы после входа');
    expect(remoteOauth).toContain('Скопировать для Инкогнито');
    expect(remoteOauth).not.toContain('Не перенаправило автоматически?');

    // Step 3 duplicate confirmation offers Incognito retry & update
    const dupAccount = makeAccount({ id: 'studio', agent: 'claude', label: 'Рабочий', email: 'studio@example.com' });
    const dupHtml = renderToStaticMarkup(
      createElement(AccountAuthWizardBody, {
        ...baseProps,
        agent: 'claude',
        group: makeGroup('claude', {
          accounts: [dupAccount],
          login: {
            agent: 'claude',
            method: 'claudeai',
            phase: 'duplicate_confirm',
            duplicate: dupAccount,
            activate: true,
            started_at: '2026-12-30T10:00:00Z',
          },
        }),
        remote: false,
        local: { agent: 'claude', localMethod: null, label: '', email: '', sso: false, activate: true },
      }),
    );
    expect(dupHtml).toContain('Вы снова вошли в уже добавленный аккаунт');
    expect(dupHtml).toContain('Войти в другой (Инкогнито)');
    expect(dupHtml).toContain('Обновить вход этого аккаунта');
  });

  it('applies WS accounts and account-login deltas into UI store', () => {
    const snap = makeSnapshot({
      antigravity: {
        active_id: 'work',
        accounts: [makeAccount({ id: 'work', agent: 'antigravity', label: 'Рабочий' })],
      },
    });
    applyServer({ type: 'accounts', accounts: snap });
    expect(getState().accounts?.agents.antigravity.active_id).toBe('work');

    applyServer({
      type: 'account-login',
      agent: 'antigravity',
      login: {
        agent: 'antigravity',
        method: 'google_code',
        phase: 'waiting_code_paste',
        url: 'https://accounts.google.com/o/oauth2/auth?demo=1',
        accept_code_or_url: true,
        activate: true,
        started_at: '2026-12-30T10:00:00Z',
      },
    });
    expect(getState().accounts?.agents.antigravity.login?.phase).toBe('waiting_code_paste');
    expect(getState().accounts?.agents.antigravity.busy_agy_auth).toBe(true);
  });
});
