/**
 * «Настройки» → «Аккаунты» (T-418, ui/design/accounts.md):
 * Multi-account management for Claude Code, Codex and Antigravity in the recessed «Ревью» list style,
 * with brand-colored harness SVG icons, 1-click active switching, opt-in auto-switch for new launches,
 * local login import, and a 3-step login wizard supporting all 12 official authentication methods
 * across PC and remote paired devices (Mac Safari / phone).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AGENT_KINDS,
  type AccountAuthMethod,
  type AccountLoginView,
  type AccountsResponse,
  type AccountView,
  type AgentAccountsGroup,
  type AgentKind,
} from '@shared/api';
import {
  ACCOUNT_AUTH_KIND_LABEL,
  ACCOUNT_AUTH_METHOD_LABEL,
  ACCOUNT_LOGIN_PHASE_LABEL,
  ACCOUNT_STATUS_LABEL,
  AGENT_LABEL,
  plural,
} from '@shared/labels';
import {
  cancelAccountLogin,
  commitAccountLogin,
  importLocalAccount,
  loadAccounts,
  patchAccount,
  refreshAccount,
  removeAccount,
  resolveAccountLogin,
  setAccountAutoSwitch,
  startAccountLogin,
  submitAccountLogin,
  switchAccount,
} from '../accounts';
import {
  IcArrowLeft,
  IcCheck,
  IcChevronRight,
  IcClose,
  IcCopy,
  IcDevices,
  IcEdit,
  IcGlobe,
  IcMore,
  IcNoticeOk,
  IcPlus,
  IcRetry,
  IcShield,
  IcTerminal,
  IcTrash,
  IcWarning,
} from '../icons2';
import { mainAgentOf } from '../lib/agent';
import { isDevice, useAccess } from '../remote/access';
import { useCanSettings } from '../remote/RemoteSection';
import { useStore } from '../store';
import { HarnessBrandIcon, IcAccount } from './HarnessBrandIcon';
import { useExpandOnJump } from './settingsNav';
import { Switch } from './Switch';

// ---------- Method catalog & ordering ----------------------------------------------------------

export type AuthMethodUiKind = 'web' | 'device' | 'link' | 'secret' | 'adc';

export interface AuthMethodSpec {
  id: AccountAuthMethod;
  title: string;
  desc: string;
  kind: AuthMethodUiKind;
  placeholder: string;
  help?: string;
  inputLabel?: string;
  /** Shown inside collapsed «Другие способы» on Step 1. */
  secondary?: boolean;
}

export const AUTH_METHOD_SPECS: Record<AccountAuthMethod, AuthMethodSpec> = {
  claudeai: {
    id: 'claudeai',
    title: ACCOUNT_AUTH_METHOD_LABEL.claudeai,
    desc: 'Pro, Max, Team или Enterprise · видны лимиты',
    kind: 'web',
    placeholder: 'http://localhost:…/callback?code=…&state=…',
  },
  console: {
    id: 'console',
    title: ACCOUNT_AUTH_METHOD_LABEL.console,
    desc: 'Вход через Console с оплатой за запросы API',
    kind: 'web',
    placeholder: 'http://localhost:…/callback?code=…&state=…',
  },
  setup_token: {
    id: 'setup_token',
    title: ACCOUNT_AUTH_METHOD_LABEL.setup_token,
    desc: 'Токен на год · лимиты подписки недоступны',
    kind: 'secret',
    placeholder: 'sk-ant-oat01-…',
    inputLabel: 'Токен подписки',
    help: 'Команда claude setup-token выдаёт токен на год. Лимиты подписки по нему не читаются.',
  },
  anthropic_api_key: {
    id: 'anthropic_api_key',
    title: ACCOUNT_AUTH_METHOD_LABEL.anthropic_api_key,
    desc: 'Оплата за запросы к Anthropic API',
    kind: 'secret',
    placeholder: 'sk-ant-api03-…',
    inputLabel: 'Ключ API Anthropic',
    help: 'Хранится в защищённом хранилище ОС и подставляется только в сессии этого аккаунта.',
  },
  chatgpt: {
    id: 'chatgpt',
    title: ACCOUNT_AUTH_METHOD_LABEL.chatgpt,
    desc: 'Plus, Pro, Business или Enterprise · видны лимиты',
    kind: 'web',
    placeholder: 'http://127.0.0.1:1455/auth/callback?code=…&state=…',
  },
  chatgpt_device: {
    id: 'chatgpt_device',
    title: ACCOUNT_AUTH_METHOD_LABEL.chatgpt_device,
    desc: 'Одноразовый код на 15 минут · видны лимиты',
    kind: 'device',
    placeholder: 'https://auth.openai.com/codex/device',
  },
  openai_api_key: {
    id: 'openai_api_key',
    title: ACCOUNT_AUTH_METHOD_LABEL.openai_api_key,
    desc: 'Оплата за запросы со счёта OpenAI Platform',
    kind: 'secret',
    placeholder: 'sk-proj-…',
    inputLabel: 'Ключ API OpenAI',
    help: 'Оплата за запросы. Лимиты подписки и голос ChatGPT для этого аккаунта недоступны.',
  },
  access_token: {
    id: 'access_token',
    title: ACCOUNT_AUTH_METHOD_LABEL.access_token,
    desc: 'Из панели ChatGPT Business или Enterprise',
    kind: 'secret',
    placeholder: 'Токен доступа Codex',
    inputLabel: 'Токен доступа организации',
    help: 'Токен из панели администратора организации ChatGPT.',
    secondary: true,
  },
  google_browser: {
    id: 'google_browser',
    title: ACCOUNT_AUTH_METHOD_LABEL.google_browser,
    desc: 'Вход через Google с квотами Antigravity',
    kind: 'web',
    placeholder: 'http://localhost:…/oauth-callback?code=…',
  },
  google_code: {
    id: 'google_code',
    title: ACCOUNT_AUTH_METHOD_LABEL.google_code,
    desc: 'Скопируйте код со страницы Google',
    kind: 'link',
    placeholder: '4/… или https://antigravity.google/oauth-callback?code=…',
  },
  gemini_api_key: {
    id: 'gemini_api_key',
    title: ACCOUNT_AUTH_METHOD_LABEL.gemini_api_key,
    desc: 'Google AI Studio · без квот Antigravity',
    kind: 'secret',
    placeholder: 'AIza…',
    inputLabel: 'Ключ Gemini API',
    help: 'Ключ API Google AI Studio. Квоты подписки Antigravity по ключу недоступны.',
  },
  gcp_adc: {
    id: 'gcp_adc',
    title: ACCOUNT_AUTH_METHOD_LABEL.gcp_adc,
    desc: 'Проверка учётных данных Google Cloud на ПК',
    kind: 'adc',
    placeholder: '',
    secondary: true,
  },
};

/** Orders the 4 official login methods for `agent`, prioritizing phone/Incognito-friendly flows on remote devices. */
export function authMethodsOrder(agent: AgentKind, remote: boolean): { primary: AccountAuthMethod[]; secondary: AccountAuthMethod[] } {
  if (agent === 'claude') {
    return { primary: ['claudeai', 'console', 'setup_token', 'anthropic_api_key'], secondary: [] };
  }
  if (agent === 'codex') {
    return {
      primary: remote ? ['chatgpt_device', 'chatgpt', 'openai_api_key'] : ['chatgpt', 'chatgpt_device', 'openai_api_key'],
      secondary: ['access_token'],
    };
  }
  return {
    primary: remote ? ['google_code', 'google_browser', 'gemini_api_key'] : ['google_browser', 'google_code', 'gemini_api_key'],
    secondary: ['gcp_adc'],
  };
}

function MethodKindIcon({ kind }: { kind: AuthMethodUiKind }) {
  if (kind === 'web') return <IcGlobe size={20} />;
  if (kind === 'device') return <IcDevices size={20} />;
  if (kind === 'link') return <IcCopy size={20} />;
  if (kind === 'adc') return <IcTerminal size={20} />;
  return <IcShield size={20} />;
}

// ---------- Format helpers ---------------------------------------------------------------------

function accountCountText(n: number): string {
  return `${n} ${plural(n, ['аккаунт', 'аккаунта', 'аккаунтов'])}`;
}

function sessionsBadgeText(n: number): string {
  return `${n} ${plural(n, ['сессия', 'сессии', 'сессий'])}`;
}

function quotaTint(used: number): '' | 'warn' | 'err' {
  return used >= 90 ? 'err' : used >= 70 ? 'warn' : '';
}

function formatCountdown(expiresAt: string | undefined, now: number): string {
  if (!expiresAt) return '';
  const diff = Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000));
  if (!Number.isFinite(diff)) return '';
  const m = Math.floor(diff / 60);
  const s = diff % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function AccountQuotaCell({ account, mini = false }: { account: AccountView; mini?: boolean }) {
  const used = account.quota.primary_used;
  if (used == null) {
    if (account.status === 'expired' || account.status === 'no-login' || account.status === 'blocked' || account.status === 'stale') {
      return <span className={`acct-detail${account.status === 'blocked' || account.status === 'expired' ? ' st-err' : ' st-warn'}`}>{ACCOUNT_STATUS_LABEL[account.status]}</span>;
    }
    if (account.status === 'checking') {
      return <span className="acct-detail">{ACCOUNT_STATUS_LABEL.checking}</span>;
    }
    return <span className="acct-detail">{ACCOUNT_AUTH_KIND_LABEL[account.auth_kind]}</span>;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(used)));
  const tint = quotaTint(clamped);
  const label = account.quota.primary_label || (account.agent === 'antigravity' ? 'Gemini' : '5 ч');
  return (
    <span className={`acct-quota${mini ? ' mini' : ''}`} title={`Израсходовано ${clamped} %`}>
      <span className={`acct-detail${tint ? ` st-${tint}` : ''}`}>
        {label} · {clamped} %
      </span>
      <span className={`lim-bar${tint ? ` ${tint}` : ''}`} role="meter" aria-label="Израсходовано" aria-valuenow={clamped} aria-valuemin={0} aria-valuemax={100}>
        <span className="track">
          <span className="fill" style={{ transform: `scaleX(${clamped / 100})` }} />
        </span>
      </span>
    </span>
  );
}

// ---------- Clipboard helper with Safari fallback ---------------------------------------------

async function copyText(value: string, host: HTMLElement | null): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fall back to execCommand */
  }
  if (typeof document === 'undefined') return false;
  const tmp = document.createElement('textarea');
  tmp.value = value;
  tmp.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0';
  (host ?? document.body).append(tmp);
  tmp.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  tmp.remove();
  return ok;
}

// ---------- 3-step Auth Wizard -----------------------------------------------------------------

interface LocalWizardState {
  agent: AgentKind;
  /** Local method selection before starting secret/ADC server calls; null when on Step 1. */
  localMethod: AccountAuthMethod | null;
  label: string;
  email: string;
  sso: boolean;
  activate: boolean;
  reauthId?: string;
}

export interface AccountAuthWizardBodyProps {
  agent: AgentKind;
  group: AgentAccountsGroup;
  remote: boolean;
  local: LocalWizardState;
  now: number;
  busy: boolean;
  error: string | null;
  onLocalChange: (patch: Partial<LocalWizardState>) => void;
  onPickMethod: (method: AccountAuthMethod) => void;
  onSubmitSecret: (secret: string) => Promise<void>;
  onCheckAdc: () => Promise<void>;
  onConfirmAdc: () => Promise<void>;
  onRecreateClaude: () => Promise<void>;
  onSubmitProof: (value: string) => Promise<void>;
  onResolveDuplicate: (action: 'update' | 'retry_incognito') => Promise<void>;
  onCommit: (label: string, activate: boolean) => Promise<void>;
  onRetry: () => Promise<void>;
  onOtherWay: () => Promise<void>;
  onImportLocal: () => Promise<void>;
  onCopy: (value: string, feedback: string) => Promise<void>;
}

/** Pure body of the 3-step login wizard (exported for unit tests and SSR). */
export function AccountAuthWizardBody({
  agent,
  group,
  remote,
  local,
  now,
  busy,
  error,
  onLocalChange,
  onPickMethod,
  onSubmitSecret,
  onCheckAdc,
  onConfirmAdc,
  onRecreateClaude,
  onSubmitProof,
  onResolveDuplicate,
  onCommit,
  onRetry,
  onOtherWay,
  onImportLocal,
  onCopy,
}: AccountAuthWizardBodyProps) {
  const login = group.login;
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [proof, setProof] = useState('');
  const [commitLabel, setCommitLabel] = useState('');
  const [commitActivate, setCommitActivate] = useState(true);

  // Clear secret whenever switching method/phase/agent
  useEffect(() => {
    setSecret('');
    setShowSecret(false);
    setProof('');
  }, [agent, local.localMethod, login?.method, login?.phase]);

  // Pre-fill Step 3 label/activate when entering `done`
  useEffect(() => {
    if (login?.phase === 'done') {
      setCommitLabel(login.label || login.candidate?.label || '');
      setCommitActivate(login.activate);
    }
  }, [login?.phase, login?.label, login?.candidate?.label, login?.activate]);

  // ---- Step 3: verifying / error / duplicate_confirm / done ----
  if (login && (login.phase === 'verifying' || login.phase === 'error' || login.phase === 'duplicate_confirm' || login.phase === 'done')) {
    if (login.phase === 'verifying') {
      return (
        <div className="acct-w-status" role="status">
          <span className="acct-spin" aria-hidden="true" />
          <span>Проверяю аккаунт и квоты…</span>
        </div>
      );
    }
    if (login.phase === 'error') {
      return (
        <div className="acct-w-stack">
          <div className="acct-w-err-line" role="alert">
            <IcWarning size={20} />
            <span>{login.error || 'Не удалось завершить вход.'}</span>
          </div>
          <div className="acct-w-stack">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void onRetry()}>
              <IcRetry size={16} />
              Попробовать снова
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void onOtherWay()}>
              Выбрать другой способ
            </button>
          </div>
        </div>
      );
    }
    if (login.phase === 'duplicate_confirm') {
      const dup = login.duplicate;
      const spec = AUTH_METHOD_SPECS[login.method];
      return (
        <div className="acct-w-stack">
          <div className="set-list acct-w-found">
            <div className="acct-w-found-head st-warn">
              <IcWarning size={20} />
              <span>Вы снова вошли в уже добавленный аккаунт</span>
            </div>
            {dup && (
              <div className="acct-w-found-meta">
                <div className="acct-wrap">
                  {dup.label}
                  {dup.email ? ` · ${dup.email}` : dup.key_hint ? ` · ${dup.key_hint}` : ''}
                </div>
                <span className="acct-detail">
                  {AGENT_LABEL[agent]}
                  {dup.plan ? ` · ${dup.plan}` : ` · ${ACCOUNT_AUTH_KIND_LABEL[dup.auth_kind]}`}
                </span>
                <AccountQuotaCell account={dup} />
              </div>
            )}
          </div>
          <p className="acct-w-hint">
            {spec.kind === 'secret' || spec.kind === 'adc'
              ? 'Подтвердите обновление существующей записи.'
              : 'Браузер мог автоматически выбрать сохранённый аккаунт.'}
          </p>
          <div className="acct-w-stack">
            <button type="button" className="btn primary" disabled={busy} onClick={() => void onResolveDuplicate('retry_incognito')}>
              Войти в другой (Инкогнито)
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void onResolveDuplicate('update')}>
              Обновить вход этого аккаунта
            </button>
          </div>
        </div>
      );
    }

    // `done`
    const cand = login.candidate;
    const isAgyGoogle = agent === 'antigravity' && (login.method === 'google_code' || login.method === 'google_browser');
    return (
      <div className="acct-w-stack">
        <div className="set-list acct-w-found">
          <div className="acct-w-found-head st-ok">
            <IcNoticeOk size={20} />
            <span>Аккаунт проверен</span>
          </div>
          {cand && (
            <div className="acct-w-found-meta">
              <div className="acct-wrap">{cand.email || cand.key_hint || cand.project_id || cand.label}</div>
              <span className="acct-detail">
                {AGENT_LABEL[agent]}
                {cand.plan ? ` · ${cand.plan}` : ` · ${ACCOUNT_AUTH_KIND_LABEL[cand.auth_kind]}`}
              </span>
              <AccountQuotaCell account={cand} />
            </div>
          )}
        </div>
        <label className="acct-field">
          <span>Метка аккаунта</span>
          <input
            type="text"
            className="input"
            maxLength={48}
            autoComplete="off"
            value={commitLabel}
            placeholder="Рабочий, Личный 2"
            onChange={(e) => setCommitLabel(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) {
                e.preventDefault();
                void onCommit(commitLabel, commitActivate);
              }
            }}
          />
        </label>
        <div className="acct-w-radio" role="radiogroup" aria-label="Активация аккаунта">
          <label className="acct-radio-row">
            <input type="radio" name="acct-commit-active" checked={commitActivate} onChange={() => setCommitActivate(true)} />
            <span>Сделать активным сейчас</span>
          </label>
          <label className="acct-radio-row">
            <input type="radio" name="acct-commit-active" checked={!commitActivate} onChange={() => setCommitActivate(false)} />
            <span>Оставить в резерве</span>
          </label>
        </div>
        <p className="acct-w-hint">
          {isAgyGoogle
            ? 'Смена общего входа на ПК затронет только новые запуски.'
            : 'Открытые чаты сохранят свой аккаунт.'}
        </p>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void onCommit(commitLabel, commitActivate)}>
          <IcCheck size={16} />
          Готово
        </button>
      </div>
    );
  }

  // ---- Step 2 (server in-flight): starting / waiting_browser / waiting_device_code / waiting_code_paste ----
  if (login) {
    const spec = AUTH_METHOD_SPECS[login.method];
    const remaining = formatCountdown(login.expires_at, now);
    const isAgyGoogle = agent === 'antigravity' && (login.method === 'google_code' || login.method === 'google_browser');

    if (login.method === 'gcp_adc') {
      return (
        <div className="acct-w-stack">
          <div className="set-list acct-w-found">
            <div className="acct-w-found-head">
              <IcTerminal size={18} />
              <span>Google Cloud на компьютере с QED</span>
            </div>
            <p className="acct-w-hint">Для ADC нужны учётные данные, настроенные на этом ПК.</p>
            {login.adc_project && (
              <div className="acct-w-found-head st-ok">
                <IcCheck size={16} />
                <span>Найден проект {login.adc_project}</span>
              </div>
            )}
          </div>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void onConfirmAdc()}>
            Подключить
          </button>
        </div>
      );
    }

    if (login.phase === 'starting') {
      return (
        <div className="acct-w-status" role="status">
          <span className="acct-spin" aria-hidden="true" />
          <span>Готовлю страницу входа…</span>
        </div>
      );
    }

    const displayUrl = login.phase === 'waiting_device_code' ? (login.verification_url || 'https://auth.openai.com/codex/device') : (login.url || '');
    const preferIncognito = !!login.incognito_hint;

    const manualBox = (
      <div className="acct-w-stack">
        <label className="acct-field">
          <span>{login.accept_code_or_url ? 'Код авторизации или полный адрес' : 'Адрес страницы после входа'}</span>
          <input
            type="text"
            className="input mono"
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            value={proof}
            placeholder={spec.placeholder}
            onChange={(e) => setProof(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy && proof.trim()) {
                e.preventDefault();
                void onSubmitProof(proof.trim());
              }
            }}
          />
        </label>
        <p className="acct-w-hint">
          {login.accept_code_or_url
            ? 'Скопируйте код со страницы подтверждения Google или полный адрес перенаправления.'
            : 'Даже при ошибке localhost скопируйте весь адрес из строки браузера.'}
        </p>
        <button
          type="button"
          className="btn sm"
          disabled={busy || !proof.trim()}
          onClick={() => void onSubmitProof(proof.trim())}
        >
          {login.accept_code_or_url ? 'Подтвердить' : 'Подтвердить адрес'}
        </button>
      </div>
    );

    return (
      <div className="acct-w-stack">
        {isAgyGoogle && (
          <p className="acct-w-hint">При отмене прежний вход на ПК восстановится автоматически.</p>
        )}

        {agent === 'claude' && (login.method === 'claudeai' || login.method === 'console') && (
          <details className="acct-w-details" open={Boolean(local.email || local.sso)}>
            <summary>Почта и корпоративный вход (SSO)</summary>
            <div className="acct-w-stack acct-w-details-body">
              <label className="acct-field">
                <span>Подсказать почту</span>
                <input
                  type="email"
                  className="input"
                  maxLength={96}
                  autoComplete="off"
                  placeholder="user@example.com"
                  value={local.email}
                  onChange={(e) => onLocalChange({ email: e.currentTarget.value })}
                />
              </label>
              <div className="acct-between">
                <span>Вход через SSO</span>
                <Switch checked={local.sso} label="Вход через SSO" onChange={(v) => onLocalChange({ sso: v })} />
              </div>
              <button type="button" className="btn sm" disabled={busy} onClick={() => void onRecreateClaude()}>
                <IcRetry size={15} />
                Получить новую ссылку
              </button>
            </div>
          </details>
        )}

        {login.phase === 'waiting_device_code' && login.user_code && (
          <div className="set-list acct-w-found">
            <div className="acct-between acct-detail">
              <span>Одноразовый код</span>
              {remaining && <span className="acct-timer">Ещё {remaining}</span>}
            </div>
            <div className="acct-w-codebox">
              <strong className="mono acct-device-code">{login.user_code}</strong>
              <button
                type="button"
                className="btn sm"
                onClick={() => void onCopy(login.user_code!, 'Код скопирован')}
              >
                <IcCopy size={15} />
                Скопировать код
              </button>
            </div>
          </div>
        )}

        {displayUrl && (
          <div className="acct-w-stack">
            {group.accounts.length > 0 && (
              <p className="acct-w-hint">Для другого аккаунта откройте ссылку в Инкогнито.</p>
            )}
            <input
              type="text"
              readOnly
              className="input mono acct-url-input"
              aria-label="Ссылка для входа"
              value={displayUrl}
              onFocus={(e) => e.currentTarget.select()}
            />
            <div className="acct-w-btn-pair">
              <a
                className={`btn${preferIncognito ? '' : ' primary'}`}
                href={displayUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {login.phase === 'waiting_device_code' || login.accept_code_or_url ? 'Открыть' : 'Открыть страницу входа'}
              </a>
              <button
                type="button"
                className={`btn${preferIncognito ? ' primary' : ''}`}
                onClick={() => void onCopy(displayUrl, 'Ссылка скопирована · откройте её в Инкогнито')}
              >
                <IcCopy size={15} />
                Скопировать для Инкогнито
              </button>
            </div>
          </div>
        )}

        <div className="acct-w-status" role="status">
          <span className="acct-spin" aria-hidden="true" />
          <span>
            {login.phase === 'waiting_device_code'
              ? 'Жду подтверждения в OpenAI…'
              : login.accept_code_or_url
                ? 'Жду код от Google…'
                : 'Жду завершения входа…'}
            {login.phase !== 'waiting_device_code' && remaining ? ` · ${remaining}` : ''}
          </span>
        </div>

        {login.accept_code_or_url ? (
          manualBox
        ) : login.allow_manual_url ? (
          remote ? (
            manualBox
          ) : (
            <details className="acct-w-details">
              <summary>Не перенаправило автоматически?</summary>
              <div className="acct-w-details-body">{manualBox}</div>
            </details>
          )
        ) : null}

        {error && (
          <div className="acct-w-err" role="alert">
            {error}
          </div>
        )}
      </div>
    );
  }

  // ---- Step 2 (local pre-submit for secret or ADC) ----
  if (local.localMethod) {
    const spec = AUTH_METHOD_SPECS[local.localMethod];
    if (spec.kind === 'adc') {
      return (
        <div className="acct-w-stack">
          <div className="set-list acct-w-found">
            <div className="acct-w-found-head">
              <IcTerminal size={18} />
              <span>Google Cloud на компьютере с QED</span>
            </div>
            <p className="acct-w-hint">Для ADC нужны учётные данные, настроенные на этом ПК (gcloud auth application-default login).</p>
          </div>
          <div className="acct-between">
            <span>Сразу сделать активным</span>
            <Switch checked={local.activate} label="Сразу сделать активным" onChange={(v) => onLocalChange({ activate: v })} />
          </div>
          {error && (
            <div className="acct-w-err" role="alert">
              {error}
            </div>
          )}
          <button type="button" className="btn primary" disabled={busy} onClick={() => void onCheckAdc()}>
            {busy ? 'Проверяю…' : 'Проверить ADC'}
          </button>
        </div>
      );
    }

    return (
      <div className="acct-w-stack">
        {spec.help && <p className="acct-w-hint">{spec.help}</p>}
        <label className="acct-field">
          <span>{spec.inputLabel || spec.title}</span>
          <div className="acct-secret-row">
            <input
              type={showSecret ? 'text' : 'password'}
              className="input mono"
              autoComplete="off"
              spellCheck={false}
              maxLength={4096}
              placeholder={spec.placeholder}
              value={secret}
              onChange={(e) => setSecret(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !busy && secret.trim()) {
                  e.preventDefault();
                  const val = secret.trim();
                  setSecret('');
                  void onSubmitSecret(val);
                }
              }}
            />
            <button type="button" className="btn sm" onClick={() => setShowSecret((v) => !v)}>
              {showSecret ? 'Скрыть' : 'Показать'}
            </button>
          </div>
        </label>
        <div className="acct-between">
          <span>Сразу сделать активным</span>
          <Switch checked={local.activate} label="Сразу сделать активным" onChange={(v) => onLocalChange({ activate: v })} />
        </div>
        {error && (
          <div className="acct-w-err" role="alert">
            {error}
          </div>
        )}
        <button
          type="button"
          className="btn primary"
          disabled={busy || !secret.trim()}
          onClick={() => {
            const val = secret.trim();
            setSecret('');
            void onSubmitSecret(val);
          }}
        >
          {busy ? 'Проверяю…' : 'Проверить и добавить'}
        </button>
      </div>
    );
  }

  // ---- Step 1: Method picker ----
  const { primary, secondary } = authMethodsOrder(agent, remote);
  const renderMethod = (methodId: AccountAuthMethod, idx: number, allowRecommend: boolean) => {
    const spec = AUTH_METHOD_SPECS[methodId];
    const recommend = allowRecommend && idx === 0;
    return (
      <button
        key={methodId}
        type="button"
        className="acct-method"
        disabled={busy}
        onClick={() => onPickMethod(methodId)}
      >
        <span className="acct-method-ic">
          <MethodKindIcon kind={spec.kind} />
        </span>
        <span className="acct-method-text">
          <span className="acct-method-name">
            <span>{spec.title}</span>
            {recommend && (
              <span className="chip ok">
                Рекомендуем{remote && agent !== 'claude' ? ' · с телефона и Инкогнито' : ''}
              </span>
            )}
          </span>
          <span className="acct-detail">{spec.desc}</span>
        </span>
        <IcChevronRight size={16} className="acct-method-chev" />
      </button>
    );
  };

  return (
    <div className="acct-w-stack">
      <label className="acct-field">
        <span>Метка аккаунта (необязательно)</span>
        <input
          type="text"
          className="input"
          maxLength={48}
          autoComplete="off"
          placeholder="Рабочий, Личный 2"
          value={local.label}
          onChange={(e) => onLocalChange({ label: e.currentTarget.value })}
        />
      </label>

      {agent === 'claude' && (
        <details className="acct-w-details" open={Boolean(local.email || local.sso)}>
          <summary>Почта и корпоративный вход (SSO)</summary>
          <div className="acct-w-stack acct-w-details-body">
            <label className="acct-field">
              <span>Подсказать почту</span>
              <input
                type="email"
                className="input"
                maxLength={96}
                autoComplete="off"
                placeholder="user@example.com"
                value={local.email}
                onChange={(e) => onLocalChange({ email: e.currentTarget.value })}
              />
            </label>
            <div className="acct-between">
              <span>Вход через SSO</span>
              <Switch checked={local.sso} label="Вход через SSO" onChange={(v) => onLocalChange({ sso: v })} />
            </div>
          </div>
        </details>
      )}

      <div className="set-list acct-methods">
        {primary.map((m, i) => renderMethod(m, i, true))}
        {secondary.length > 0 && (
          <details className="acct-methods-more">
            <summary>Другие способы</summary>
            {secondary.map((m, i) => renderMethod(m, i, false))}
          </details>
        )}
      </div>

      {group.local_detected && (
        <button type="button" className="btn ghost sm acct-local-btn" disabled={busy} onClick={() => void onImportLocal()}>
          Подхватить текущий вход с компьютера ({group.local_detected.email || group.local_detected.label})
        </button>
      )}

      {error && (
        <div className="acct-w-err" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

// ---------- Wizard Dialog Wrapper --------------------------------------------------------------

function AccountAuthWizardDialog({
  local,
  group,
  remote,
  now,
  onLocalChange,
  onClose,
}: {
  local: LocalWizardState;
  group: AgentAccountsGroup;
  remote: boolean;
  now: number;
  onLocalChange: (patch: Partial<LocalWizardState>) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState<{ text: string; fallback?: string } | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    };
  }, []);

  const agent = local.agent;
  const login = group.login;

  const step = !login && !local.localMethod
    ? 1
    : login && (login.phase === 'verifying' || login.phase === 'error' || login.phase === 'duplicate_confirm' || login.phase === 'done')
      ? 3
      : 2;

  const title =
    step === 1
      ? `Добавить аккаунт · ${AGENT_LABEL[agent]}`
      : step === 2
        ? AUTH_METHOD_SPECS[login?.method ?? local.localMethod!].title
        : login?.phase === 'error'
          ? 'Не удалось войти'
          : login?.phase === 'duplicate_confirm'
            ? 'Повторный вход'
            : 'Проверка аккаунта';

  const handlePickMethod = (method: AccountAuthMethod) => {
    setError(null);
    const spec = AUTH_METHOD_SPECS[method];
    if (spec.kind === 'secret' || spec.kind === 'adc') {
      onLocalChange({ localMethod: method });
      return;
    }
    setBusy(true);
    void startAccountLogin(agent, {
      method,
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      ...(local.email.trim() ? { email: local.email.trim() } : {}),
      ...(local.sso ? { sso: true } : {}),
      activate: local.activate,
      ...(local.reauthId ? { reauth_id: local.reauthId } : {}),
    }).then((res) => {
      setBusy(false);
      if (res.error) setError(res.error);
    });
  };

  const handleSubmitSecret = async (secret: string) => {
    if (!local.localMethod) return;
    setError(null);
    setBusy(true);
    const res = await startAccountLogin(agent, {
      method: local.localMethod,
      secret,
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      activate: local.activate,
      ...(local.reauthId ? { reauth_id: local.reauthId } : {}),
    });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleCheckAdc = async () => {
    setError(null);
    setBusy(true);
    const res = await startAccountLogin(agent, {
      method: 'gcp_adc',
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      activate: local.activate,
      ...(local.reauthId ? { reauth_id: local.reauthId } : {}),
    });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleConfirmAdc = async () => {
    setError(null);
    setBusy(true);
    const res = await submitAccountLogin(agent, { confirm_adc: true });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleRecreateClaude = async () => {
    if (!login) return;
    setError(null);
    setBusy(true);
    const res = await startAccountLogin(agent, {
      method: login.method,
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      ...(local.email.trim() ? { email: local.email.trim() } : {}),
      ...(local.sso ? { sso: true } : {}),
      activate: local.activate,
      ...(local.reauthId ? { reauth_id: local.reauthId } : {}),
      ...(login.incognito_hint ? { incognito_hint: true } : {}),
    });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleSubmitProof = async (value: string) => {
    setError(null);
    setBusy(true);
    const res = await submitAccountLogin(agent, { code_or_url: value });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleResolveDuplicate = async (action: 'update' | 'retry_incognito') => {
    setError(null);
    setBusy(true);
    const res = await resolveAccountLogin(agent, { action });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleCommit = async (label: string, activate: boolean) => {
    setError(null);
    const trimmed = label.trim();
    if (!trimmed) {
      setError('Введите метку аккаунта.');
      return;
    }
    setBusy(true);
    const res = await commitAccountLogin(agent, { label: trimmed, activate });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    onClose();
  };

  const handleRetry = async () => {
    if (!login) return;
    const method = login.method;
    const spec = AUTH_METHOD_SPECS[method];
    setError(null);
    if (spec.kind === 'secret') {
      setBusy(true);
      await cancelAccountLogin(agent);
      setBusy(false);
      onLocalChange({ localMethod: method });
      return;
    }
    setBusy(true);
    const res = await startAccountLogin(agent, {
      method,
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      ...(local.email.trim() ? { email: local.email.trim() } : {}),
      ...(local.sso ? { sso: true } : {}),
      activate: local.activate,
      ...(local.reauthId ? { reauth_id: local.reauthId } : {}),
    });
    setBusy(false);
    if (res.error) setError(res.error);
  };

  const handleOtherWay = async () => {
    setError(null);
    if (login) {
      setBusy(true);
      await cancelAccountLogin(agent);
      setBusy(false);
    }
    onLocalChange({ localMethod: null, reauthId: undefined });
  };

  const handleAbort = async () => {
    setError(null);
    if (login) {
      setBusy(true);
      await cancelAccountLogin(agent);
      setBusy(false);
    }
    onClose();
  };

  const handleImportLocal = async () => {
    setError(null);
    setBusy(true);
    const res = await importLocalAccount(agent, {
      ...(local.label.trim() ? { label: local.label.trim() } : {}),
      activate: local.activate,
    });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    onClose();
  };

  const handleCopy = async (value: string, feedback: string) => {
    const ok = await copyText(value, ref.current);
    setCopyNote(ok ? { text: feedback } : { text: 'Скопируйте вручную', fallback: value });
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopyNote(null), ok ? 2600 : 8000);
  };

  const canGoBack = step === 2 && !busy;

  const dialog = (
    <dialog
      ref={ref}
      className="modal acct-wizard"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        pressedOutside.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedOutside.current && e.target === e.currentTarget) onClose();
        pressedOutside.current = false;
      }}
    >
      <div className="modal-box">
        <header className={`modal-head${canGoBack ? ' has-back' : ''}`}>
          {canGoBack && (
            <button type="button" className="btn icon ghost" aria-label="Назад к выбору способа" onClick={() => void handleOtherWay()}>
              <IcArrowLeft />
            </button>
          )}
          <div className="acct-w-head-text">
            <span className="acct-detail">
              Шаг {step} из 3 · {step === 1 ? 'Способ входа' : AGENT_LABEL[agent]}
            </span>
            <h2>{title}</h2>
          </div>
          <button
            type="button"
            className="btn icon ghost"
            aria-label={step === 1 ? 'Закрыть' : 'Свернуть мастер'}
            title={step === 1 ? 'Закрыть' : 'Свернуть в фон'}
            onClick={onClose}
          >
            <IcClose />
          </button>
        </header>

        <div className="modal-body">
          <AccountAuthWizardBody
            agent={agent}
            group={group}
            remote={remote}
            local={local}
            now={now}
            busy={busy}
            error={error}
            onLocalChange={onLocalChange}
            onPickMethod={handlePickMethod}
            onSubmitSecret={handleSubmitSecret}
            onCheckAdc={handleCheckAdc}
            onConfirmAdc={handleConfirmAdc}
            onRecreateClaude={handleRecreateClaude}
            onSubmitProof={handleSubmitProof}
            onResolveDuplicate={handleResolveDuplicate}
            onCommit={handleCommit}
            onRetry={handleRetry}
            onOtherWay={handleOtherWay}
            onImportLocal={handleImportLocal}
            onCopy={handleCopy}
          />
        </div>

        {(login || local.localMethod) && (
          <footer className="modal-foot acct-w-foot">
            <button type="button" className="btn ghost" disabled={busy} onClick={() => void handleAbort()}>
              Отменить вход
            </button>
            {login && step === 2 && (
              <button type="button" className="btn" onClick={onClose}>
                Свернуть в фон
              </button>
            )}
          </footer>
        )}

        {copyNote && (
          <div className="acct-copy-toast" role="status">
            <span>{copyNote.text}</span>
            {copyNote.fallback && (
              <input
                type="text"
                readOnly
                className="input mono"
                value={copyNote.fallback}
                onFocus={(e) => e.currentTarget.select()}
              />
            )}
          </div>
        )}
      </div>
    </dialog>
  );
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}

// ---------- Rename & Delete Confirmation Dialogs -----------------------------------------------

function RenameAccountDialog({
  account,
  onClose,
}: {
  account: AccountView;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [label, setLabel] = useState(account.label);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const submit = async () => {
    const trimmed = label.trim();
    if (!trimmed) {
      setError('Введите метку аккаунта.');
      return;
    }
    setBusy(true);
    setError(null);
    const res = await patchAccount(account.agent, account.id, { label: trimmed });
    setBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    onClose();
  };

  const dialog = (
    <dialog
      ref={ref}
      className="modal acct-dialog-sm"
      aria-label="Переименовать аккаунт"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        className="modal-box"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <header className="modal-head">
          <h2>Переименовать</h2>
          <button type="button" className="btn icon ghost" aria-label="Закрыть" onClick={onClose}>
            <IcClose />
          </button>
        </header>
        <div className="modal-body">
          <label className="acct-field">
            <span>Метка</span>
            <input
              type="text"
              className="input"
              maxLength={48}
              autoFocus
              value={label}
              onChange={(e) => setLabel(e.currentTarget.value)}
            />
          </label>
          {error && (
            <div className="acct-w-err" role="alert">
              {error}
            </div>
          )}
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="btn primary" disabled={busy}>
            Сохранить
          </button>
        </footer>
      </form>
    </dialog>
  );
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}

function DeleteAccountDialog({
  account,
  onClose,
}: {
  account: AccountView;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [keepHistory, setKeepHistory] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);

  const showKeepHistory = account.storage === 'isolated' && (account.agent === 'claude' || account.agent === 'codex');

  const dialog = (
    <dialog
      ref={ref}
      className="modal acct-dialog-sm"
      aria-label="Удалить аккаунт"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-box">
        <header className="modal-head">
          <h2>Удалить аккаунт?</h2>
          <button type="button" className="btn icon ghost" aria-label="Закрыть" onClick={onClose}>
            <IcClose />
          </button>
        </header>
        <div className="modal-body">
          <p className="acct-confirm-text">
            «{account.label}» ({account.email || account.key_hint || account.project_id || ACCOUNT_AUTH_KIND_LABEL[account.auth_kind]}) исчезнет из списка {AGENT_LABEL[account.agent]}.
            {account.storage === 'system' ? ' Системный вход на компьютере не будет удалён.' : ''}
          </p>
          {showKeepHistory && (
            <label className="acct-radio-row">
              <input type="checkbox" checked={keepHistory} onChange={(e) => setKeepHistory(e.currentTarget.checked)} />
              <span>Сохранить историю чатов и статистику этого аккаунта</span>
            </label>
          )}
        </div>
        <footer className="modal-foot">
          <button type="button" className="btn ghost" onClick={onClose}>
            Отмена
          </button>
          <button
            type="button"
            className="btn danger solid"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await removeAccount(account.agent, account.id, showKeepHistory && keepHistory);
              setBusy(false);
              onClose();
            }}
          >
            Удалить
          </button>
        </footer>
      </div>
    </dialog>
  );
  return typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog;
}

// ---------- Account Row & Agent Block ----------------------------------------------------------

function AccountRow({
  account,
  isActive,
  locked,
  hasLogin,
  canEdit,
  menuOpen,
  onToggleMenu,
  onSwitch,
  onRename,
  onRefresh,
  onReauth,
  onDelete,
}: {
  account: AccountView;
  isActive: boolean;
  locked: boolean;
  hasLogin: boolean;
  canEdit: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onSwitch: () => void;
  onRename: () => void;
  onRefresh: () => void;
  onReauth: () => void;
  onDelete: () => void;
}) {
  const menuWrap = useRef<HTMLDivElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const exhausted = account.quota.primary_used != null && account.quota.primary_used >= 100;
  const identity = account.email || account.key_hint || account.project_id || '';
  const planText = account.plan || ACCOUNT_AUTH_KIND_LABEL[account.auth_kind];

  useEffect(() => {
    if (!menuOpen) {
      setMenuPos(null);
      return;
    }
    const place = () => {
      const btn = moreBtn.current;
      if (!btn || typeof window === 'undefined') return;
      const r = btn.getBoundingClientRect();
      const w = 236;
      const estH = hasLogin ? 104 : 188;
      const top = r.bottom + 6 + estH < window.innerHeight - 8 ? r.bottom + 6 : Math.max(8, r.top - estH - 6);
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
      setMenuPos({ top, left });
    };
    place();
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuWrap.current?.contains(t) && !menuRef.current?.contains(t)) onToggleMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onToggleMenu();
      }
    };
    const onScrollOrResize = () => onToggleMenu();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [menuOpen, hasLogin, onToggleMenu]);

  return (
    <div className="acct-row" data-row={`acct:${account.agent}:${account.id}`}>
      <div className="acct-who">
        <div className="acct-who-top">
          <span className="acct-name">{account.label}</span>
          <span className="acct-detail">{planText}</span>
          {account.live_sessions > 0 && (
            <span className="chip" title="Открытые сессии на этом аккаунте">
              {sessionsBadgeText(account.live_sessions)}
            </span>
          )}
        </div>
        {identity && <span className="acct-detail acct-identity">{identity}</span>}
      </div>

      <AccountQuotaCell account={account} />

      <div className="acct-act">
        {isActive ? (
          <span className={`chip ${exhausted ? 'err' : 'ok'}`} title={exhausted ? 'Лимит исчерпан' : 'Для новых запусков'}>
            Активен
          </span>
        ) : (
          <button
            type="button"
            className="btn sm"
            disabled={!canEdit || locked}
            aria-label={`Выбрать ${account.label}`}
            onClick={onSwitch}
          >
            Выбрать
          </button>
        )}
      </div>

      {canEdit && (
        <div className="acct-more-wrap" ref={menuWrap}>
          <button
            ref={moreBtn}
            type="button"
            className="btn icon ghost more"
            aria-label={`Действия с аккаунтом ${account.label}`}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={onToggleMenu}
          >
            <IcMore size={16} />
          </button>
          {menuOpen && menuPos && (() => {
            const menuNode = (
              <div
                ref={menuRef}
                className="menu sm acct-more-menu"
                role="menu"
                style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, right: 'auto', zIndex: 60 }}
              >
                <button type="button" className="item" role="menuitem" onClick={onRename}>
                  <IcEdit size={16} />
                  <span>Переименовать</span>
                </button>
                <button type="button" className="item" role="menuitem" onClick={onRefresh}>
                  <IcRetry size={16} />
                  <span>Обновить статус и лимиты</span>
                </button>
                {!hasLogin && (
                  <button type="button" className="item" role="menuitem" onClick={onReauth}>
                    <IcAccount size={16} />
                    <span>Войти заново</span>
                  </button>
                )}
                {!hasLogin && (
                  <>
                    <div className="sep" />
                    <button type="button" className="item danger" role="menuitem" onClick={onDelete}>
                      <IcTrash size={16} />
                      <span>Удалить</span>
                    </button>
                  </>
                )}
              </div>
            );
            const host = moreBtn.current?.closest('dialog') ?? (typeof document !== 'undefined' ? document.body : null);
            return host ? createPortal(menuNode, host) : menuNode;
          })()}
        </div>
      )}
    </div>
  );
}

function AgentAccountsBlock({
  group,
  open,
  rulesOpen,
  now,
  canEdit,
  openMenuKey,
  switchingId,
  onToggleOpen,
  onToggleRules,
  onToggleMenu,
  onSwitch,
  onOpenWizard,
  onResumeWizard,
  onCancelLogin,
  onImportLocal,
  onAutoSwitch,
  onRename,
  onRefresh,
  onReauth,
  onDelete,
}: {
  group: AgentAccountsGroup;
  open: boolean;
  rulesOpen: boolean;
  now: number;
  canEdit: boolean;
  openMenuKey: string | null;
  switchingId: string | null;
  onToggleOpen: () => void;
  onToggleRules: () => void;
  onToggleMenu: (key: string | null) => void;
  onSwitch: (id: string) => void;
  onOpenWizard: () => void;
  onResumeWizard: () => void;
  onCancelLogin: () => void;
  onImportLocal: () => void;
  onAutoSwitch: (on: boolean) => void;
  onRename: (account: AccountView) => void;
  onRefresh: (account: AccountView) => void;
  onReauth: (account: AccountView) => void;
  onDelete: (account: AccountView) => void;
}) {
  const foldId = useId();
  const rulesId = useId();
  const active = group.accounts.find((a) => a.id === group.active_id) ?? null;
  const login = group.login;
  const exhausted = active?.quota.primary_used != null && active.quota.primary_used >= 100;
  const alertText = login ? ACCOUNT_LOGIN_PHASE_LABEL[login.phase] : exhausted ? 'Лимит исчерпан' : '';
  const countdown = login?.expires_at && login.phase !== 'done' && login.phase !== 'error' ? formatCountdown(login.expires_at, now) : '';
  const locked = !!group.busy_agy_auth || switchingId !== null;

  return (
    <article className={`rv-agent acct-agent${open ? ' open' : ''}`} data-row={`acct:${group.agent}`}>
      <div className="rv-top">
        <button
          type="button"
          className="rv-summary acct-summary"
          aria-expanded={open}
          aria-controls={foldId}
          onClick={onToggleOpen}
        >
          <span className="acct-monogram">
            <HarnessBrandIcon agent={group.agent} size={18} />
          </span>
          <span className="rv-name-col">
            <span className="rv-name">{AGENT_LABEL[group.agent]}</span>
            <small>{accountCountText(group.accounts.length)}</small>
          </span>
          <span className="acct-snapshot">
            {alertText ? (
              <span className="rv-warn">{alertText}</span>
            ) : (
              <span className="acct-snap-name">
                {active ? active.label : group.accounts.length ? 'Нет активного' : 'Нет аккаунтов'}
              </span>
            )}
            {active && <AccountQuotaCell account={active} mini />}
          </span>
          <IcChevronRight size={16} />
        </button>
      </div>

      <div className="rv-fold" id={foldId} aria-hidden={!open}>
        <div>
          {login && (
            <div className="acct-inflight" role="status">
              <div className="acct-inflight-text">
                <span className="acct-inflight-title">
                  {ACCOUNT_LOGIN_PHASE_LABEL[login.phase]}
                  {countdown ? ` · ${countdown}` : ''}
                </span>
                <span className="acct-detail">{ACCOUNT_AUTH_METHOD_LABEL[login.method]}</span>
              </div>
              {canEdit && (
                <div className="acct-inflight-actions">
                  <button type="button" className="btn sm" onClick={onResumeWizard}>
                    Продолжить
                  </button>
                  <button type="button" className="btn ghost sm" onClick={onCancelLogin}>
                    Отменить
                  </button>
                </div>
              )}
            </div>
          )}

          {group.accounts.length > 0 ? (
            <>
              <div className="acct-list-head acct-detail">
                <span>Аккаунт и тариф</span>
                <span>Израсходовано</span>
              </div>
              <div className="acct-list">
                {group.accounts.map((acc) => {
                  const mKey = `${group.agent}:${acc.id}`;
                  return (
                    <AccountRow
                      key={acc.id}
                      account={acc}
                      isActive={acc.id === group.active_id}
                      locked={locked}
                      hasLogin={!!login}
                      canEdit={canEdit}
                      menuOpen={openMenuKey === mKey}
                      onToggleMenu={() => onToggleMenu(openMenuKey === mKey ? null : mKey)}
                      onSwitch={() => onSwitch(acc.id)}
                      onRename={() => {
                        onToggleMenu(null);
                        onRename(acc);
                      }}
                      onRefresh={() => {
                        onToggleMenu(null);
                        onRefresh(acc);
                      }}
                      onReauth={() => {
                        onToggleMenu(null);
                        onReauth(acc);
                      }}
                      onDelete={() => {
                        onToggleMenu(null);
                        onDelete(acc);
                      }}
                    />
                  );
                })}
              </div>
            </>
          ) : (
            <div className="acct-empty">Сохранённых аккаунтов пока нет.</div>
          )}

          {canEdit && !login && (
            <div className="acct-actions">
              <button type="button" className="btn primary sm" onClick={onOpenWizard}>
                <IcPlus size={15} />
                Добавить аккаунт
              </button>
              {group.local_detected && (
                <button
                  type="button"
                  className="btn ghost sm acct-local-btn"
                  title={group.local_detected.email || group.local_detected.label}
                  onClick={onImportLocal}
                >
                  Подхватить текущий вход с компьютера
                </button>
              )}
            </div>
          )}

          <div className="acct-partition" data-row={`acct:${group.agent}:auto`}>
            <button
              type="button"
              className="acct-subhead"
              aria-expanded={rulesOpen}
              aria-controls={rulesId}
              onClick={onToggleRules}
            >
              <span>Правила и переключение</span>
              {group.auto_switch && <span className="acct-detail acct-subvalue">Автосмена включена</span>}
              <IcChevronRight size={16} className={`acct-subchev${rulesOpen ? ' open' : ''}`} />
            </button>
            {rulesOpen && (
              <div className="acct-rules" id={rulesId}>
                <div className="acct-rule-row">
                  <span>При лимите менять аккаунт для новых запусков</span>
                  <Switch
                    checked={group.auto_switch}
                    disabled={!canEdit}
                    label={`Автопереключение при лимите · ${AGENT_LABEL[group.agent]}`}
                    onChange={onAutoSwitch}
                  />
                </div>
                {group.agent === 'antigravity' && (
                  <p className="acct-detail acct-agy-note">Общий вход с терминалом ПК меняется для новых запусков.</p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

// ---------- Main Settings Page -----------------------------------------------------------------

export interface AccountsViewProps {
  data: AccountsResponse | null;
  mainAgent: AgentKind;
  remote: boolean;
  canEdit: boolean;
}

/** Pure presentational view for «Настройки → Аккаунты» (exported for tests). */
export function AccountsView({ data, mainAgent, remote, canEdit }: AccountsViewProps) {
  const ordered = useMemo<AgentKind[]>(() => {
    const rest = AGENT_KINDS.filter((a) => a !== mainAgent);
    return [mainAgent, ...rest];
  }, [mainAgent]);

  const [openAgents, setOpenAgents] = useState<ReadonlySet<AgentKind>>(() => new Set([mainAgent]));
  const [openRules, setOpenRules] = useState<ReadonlySet<AgentKind>>(() => new Set());
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [wizard, setWizard] = useState<LocalWizardState | null>(null);
  const [renaming, setRenaming] = useState<AccountView | null>(null);
  const [deleting, setDeleting] = useState<AccountView | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const hasTimer = useMemo(
    () =>
      !!data &&
      AGENT_KINDS.some((a) => {
        const l = data.agents[a]?.login;
        return !!l?.expires_at && l.phase !== 'done' && l.phase !== 'error';
      }),
    [data],
  );

  useEffect(() => {
    if (!hasTimer) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [hasTimer]);

  // Expand agent block automatically when jumping from Settings search
  useExpandOnJump(
    (e) => e.kind === 'account-agent',
    (e) => {
      if (e.kind !== 'account-agent') return;
      setOpenAgents((prev) => {
        const next = new Set(prev);
        next.add(e.id);
        return next;
      });
      if (e.rules) {
        setOpenRules((prev) => {
          const next = new Set(prev);
          next.add(e.id);
          return next;
        });
      }
    },
  );

  const toggleAgent = useCallback((agent: AgentKind) => {
    setOpenAgents((prev) => {
      const next = new Set(prev);
      if (next.has(agent)) next.delete(agent);
      else next.add(agent);
      return next;
    });
  }, []);

  const toggleRules = useCallback((agent: AgentKind) => {
    setOpenRules((prev) => {
      const next = new Set(prev);
      if (next.has(agent)) next.delete(agent);
      else next.add(agent);
      return next;
    });
  }, []);

  if (!data) {
    return (
      <div className="set-list">
        <div className="empty-line">Загружаю аккаунты…</div>
      </div>
    );
  }

  const wizardGroup = wizard ? data.agents[wizard.agent] : null;

  return (
    <div className="rv-section acct-section">
      <div className="set-list rv-list acct-agents">
        {ordered.map((agent) => {
          const group = data.agents[agent];
          if (!group) return null;
          return (
            <AgentAccountsBlock
              key={agent}
              group={group}
              open={openAgents.has(agent)}
              rulesOpen={openRules.has(agent)}
              now={now}
              canEdit={canEdit}
              openMenuKey={openMenuKey}
              switchingId={switchingId}
              onToggleOpen={() => toggleAgent(agent)}
              onToggleRules={() => toggleRules(agent)}
              onToggleMenu={setOpenMenuKey}
              onSwitch={async (id) => {
                setSwitchingId(id);
                try {
                  await switchAccount(agent, id);
                } finally {
                  setSwitchingId(null);
                }
              }}
              onOpenWizard={() =>
                setWizard({
                  agent,
                  localMethod: null,
                  label: '',
                  email: '',
                  sso: false,
                  activate: true,
                })
              }
              onResumeWizard={() =>
                setWizard({
                  agent,
                  localMethod: null,
                  label: group.login?.label ?? '',
                  email: group.login?.email_hint ?? '',
                  sso: !!group.login?.sso,
                  activate: group.login?.activate ?? true,
                })
              }
              onCancelLogin={() => void cancelAccountLogin(agent)}
              onImportLocal={() => void importLocalAccount(agent)}
              onAutoSwitch={(on) => void setAccountAutoSwitch(agent, on)}
              onRename={(acc) => setRenaming(acc)}
              onRefresh={(acc) => void refreshAccount(agent, acc.id)}
              onReauth={(acc) => {
                const spec = AUTH_METHOD_SPECS[acc.auth_method];
                setWizard({
                  agent,
                  localMethod: spec.kind === 'secret' || spec.kind === 'adc' ? acc.auth_method : null,
                  label: acc.label,
                  email: acc.email ?? '',
                  sso: false,
                  activate: acc.id === group.active_id,
                  reauthId: acc.id,
                });
                if (spec.kind !== 'secret' && spec.kind !== 'adc') {
                  void startAccountLogin(agent, {
                    method: acc.auth_method,
                    label: acc.label,
                    ...(acc.email ? { email: acc.email } : {}),
                    activate: acc.id === group.active_id,
                    reauth_id: acc.id,
                  });
                }
              }}
              onDelete={(acc) => setDeleting(acc)}
            />
          );
        })}
      </div>

      {wizard && wizardGroup && canEdit && (
        <AccountAuthWizardDialog
          local={wizard}
          group={wizardGroup}
          remote={remote}
          now={now}
          onLocalChange={(patch) => setWizard((prev) => (prev ? { ...prev, ...patch } : prev))}
          onClose={() => setWizard(null)}
        />
      )}

      {renaming && canEdit && <RenameAccountDialog account={renaming} onClose={() => setRenaming(null)} />}
      {deleting && canEdit && <DeleteAccountDialog account={deleting} onClose={() => setDeleting(null)} />}
    </div>
  );
}

/** Store-connected Settings page component registered in `SETTINGS_THEMES`. */
export function AccountsSettings() {
  const data = useStore((s) => s.accounts);
  const settings = useStore((s) => s.settings);
  const mainAgent = mainAgentOf(settings);
  const device = useAccess(isDevice);
  const canSettings = useCanSettings();

  useEffect(() => {
    void loadAccounts();
  }, []);

  return <AccountsView data={data} mainAgent={mainAgent} remote={device || !!data?.remote} canEdit={canSettings} />;
}
