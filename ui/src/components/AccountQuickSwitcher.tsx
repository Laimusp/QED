/**
 * Quick account switcher rendered inside the expanded header limits card (`Limits.tsx` & `HelperLimits.tsx`, T-418).
 *
 * Strictly hidden when an agent has fewer than 2 accounts (zero visual noise in single-account mode),
 * and never placed inside the compact header button (keeping full compatibility with T-416).
 */
import { useState } from 'react';
import type { AgentKind } from '@shared/api';
import { ACCOUNT_AUTH_KIND_LABEL, AGENT_LABEL } from '@shared/labels';
import { switchAccount } from '../accounts';
import { IcCheck, IcChevronDown } from '../icons2';
import { useCanSettings } from '../remote/RemoteSection';
import { openSettingsTheme, useStore } from '../store';
import { HarnessBrandIcon, IcAccount } from './HarnessBrandIcon';

export interface AccountQuickSwitcherProps {
  agent: AgentKind;
  /** Optional callback to dismiss the parent limits popover (e.g. before opening Settings). */
  onCloseCard?: () => void;
}

export function AccountQuickSwitcher({ agent, onCloseCard }: AccountQuickSwitcherProps) {
  const group = useStore((s) => s.accounts?.agents[agent] ?? null);
  const canSettings = useCanSettings();
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!group || group.accounts.length < 2) return null;

  const active = group.accounts.find((a) => a.id === group.active_id) ?? group.accounts[0] ?? null;
  const locked = !!group.busy_agy_auth || busyId !== null;

  const choose = async (id: string) => {
    if (locked || id === group.active_id) {
      setOpen(false);
      return;
    }
    setBusyId(id);
    try {
      await switchAccount(agent, id);
      setOpen(false);
    } finally {
      setBusyId(null);
    }
  };

  if (!canSettings) {
    return (
      <div className="lc-acct-readonly" aria-label={`Активный аккаунт ${AGENT_LABEL[agent]}`}>
        <HarnessBrandIcon agent={agent} size={14} />
        <span className="lc-acct-name">{active?.label ?? 'Аккаунт'}</span>
        {active?.email && <span className="lc-acct-sub">{active.email}</span>}
      </div>
    );
  }

  return (
    <div className="lc-acct-wrap">
      <button
        type="button"
        className="lc-acct-trigger"
        aria-expanded={open}
        aria-label={`Сменить аккаунт ${AGENT_LABEL[agent]}`}
        disabled={locked}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="lc-acct-trigger-main">
          <HarnessBrandIcon agent={agent} size={15} />
          <span className="lc-acct-name">{active?.label ?? 'Выбрать аккаунт'}</span>
        </span>
        <IcChevronDown size={15} className={`lc-acct-chev${open ? ' open' : ''}`} />
      </button>
      {group.busy_agy_auth && <div className="lc-acct-note">Идёт вход в Antigravity</div>}
      {open && (
        <div className="lc-acct-list" role="listbox" aria-label={`Аккаунты ${AGENT_LABEL[agent]}`}>
          {group.accounts.map((acc) => {
            const isCurrent = acc.id === group.active_id;
            const used = acc.quota.primary_used;
            const meta = used != null ? `${Math.round(used)} %` : ACCOUNT_AUTH_KIND_LABEL[acc.auth_kind];
            return (
              <button
                key={acc.id}
                type="button"
                role="option"
                aria-selected={isCurrent}
                className={`lc-acct-item${isCurrent ? ' on' : ''}`}
                disabled={locked}
                onClick={() => void choose(acc.id)}
              >
                <span className="lc-acct-item-who">
                  <span className="lc-acct-name">{acc.label}</span>
                  {(acc.email || acc.key_hint || acc.project_id) && (
                    <span className="lc-acct-sub">{acc.email || acc.key_hint || acc.project_id}</span>
                  )}
                </span>
                <span className={`lc-acct-meta${used != null && used >= 90 ? ' err' : used != null && used >= 70 ? ' warn' : ''}`}>
                  {busyId === acc.id ? '…' : meta}
                </span>
                {isCurrent && <IcCheck size={15} className="lc-acct-check" />}
              </button>
            );
          })}
          <button
            type="button"
            className="lc-acct-manage"
            onClick={() => {
              setOpen(false);
              onCloseCard?.();
              openSettingsTheme('accounts');
            }}
          >
            <IcAccount size={14} />
            <span>Настроить аккаунты</span>
          </button>
        </div>
      )}
    </div>
  );
}
