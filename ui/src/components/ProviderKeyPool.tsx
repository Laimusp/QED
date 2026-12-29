/**
 * Key pool & rotation controls inside an open provider card (T-417):
 * - Collapsible «Ключи» partition with availability summary, check-all, and inline single/bulk add form.
 * - Scrollable compact key list (10–50+ keys without stretching the modal) with live status chips,
 *   OpenCode Go / OpenRouter quota readouts, enable/disable switches, and a viewport-clamped `⋯` actions menu.
 * - Rotation mode selector (`До ошибки`, `По сессиям`, `Каждый запрос`) shown when the pool has ≥ 2 keys,
 *   with honest cache hint and mode-specific options.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  POOL_MODES,
  PROVIDER_KEY_LABEL_MAX,
  PROVIDER_KEYS_MAX,
  effectiveKeys,
  effectivePool,
  type PoolMode,
  type Provider,
  type ProviderKeyMeta,
  type ProviderKeyRuntime,
  type ProviderPoolConfig,
  type ProviderPoolSnapshot,
} from '@shared/api';
import { POOL_MODE_HINT, POOL_MODE_LABEL, plural } from '@shared/labels';
import { IcArrowDown, IcArrowUp, IcCheck, IcChevronRight, IcEdit, IcMore, IcPlus, IcRetry, IcTrash } from '../icons2';
import { availableKeysCount, countBulkKeyLines, keyStatusInfo, sentence, splitHint } from '../lib/providers';
import {
  addProviderKeys,
  checkProviderKeys,
  patchProvider,
  patchProviderKeys,
  removeProviderKey,
  resetProviderKeys,
} from '../providers';
import { Switch, canTriggerRowToggle } from './Switch';

interface MenuState {
  keyId: string;
  top: number;
  left: number;
  anchor: HTMLElement;
}

interface InlineEditState {
  keyId: string;
  kind: 'label' | 'secret';
  value: string;
}

/** Inline single / bulk key adder inside the «Ключи» partition. */
function AddKeysForm({
  p,
  existingCount,
  onClose,
  onAdded,
}: {
  p: Provider;
  existingCount: number;
  onClose: () => void;
  onAdded: (summary: string) => void;
}) {
  const [bulkMode, setBulkMode] = useState(false);
  const [label, setLabel] = useState('');
  const [secret, setSecret] = useState('');
  const [bulkText, setBulkText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const remaining = Math.max(0, PROVIDER_KEYS_MAX - existingCount);
  const bulkCount = countBulkKeyLines(bulkText);
  const canSubmit = !busy && remaining > 0 && (bulkMode ? bulkCount > 0 : !!secret.trim());

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setWarnings([]);
    const req = bulkMode
      ? { bulk: bulkText }
      : { items: [{ key: secret.trim(), ...(label.trim() ? { label: label.trim() } : {}) }] };
    const r = await addProviderKeys(p.id, req);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    const { added, skipped_duplicates, errors } = r.value;
    if (added === 0 && errors.length > 0) {
      setError(errors[0] ?? 'Не удалось добавить ключи');
      setWarnings(errors.slice(1, 5));
      return;
    }
    if (added === 0 && skipped_duplicates > 0) {
      setError('Эти ключи уже есть в пуле.');
      return;
    }
    const parts: string[] = [];
    if (added > 0) parts.push(`Добавлено ${added}`);
    if (skipped_duplicates > 0) parts.push(`пропущено повторов ${skipped_duplicates}`);
    if (errors.length > 0) parts.push(`ошибок ${errors.length}`);
    setLabel('');
    setSecret('');
    setBulkText('');
    onAdded(parts.join(' · '));
    onClose();
  };

  return (
    <form className="prov-add-keys" onSubmit={(e) => void submit(e)}>
      <div className="prov-add-keys-top">
        <div className="seg" role="radiogroup" aria-label="Способ добавления ключей">
          <button type="button" role="radio" aria-checked={!bulkMode} className={!bulkMode ? 'on' : ''} disabled={busy} onClick={() => { setBulkMode(false); setError(null); }}>
            По одному
          </button>
          <button type="button" role="radio" aria-checked={bulkMode} className={bulkMode ? 'on' : ''} disabled={busy} onClick={() => { setBulkMode(true); setError(null); }}>
            Списком
          </button>
        </div>
        {bulkMode && bulkCount > 0 && (
          <span className="prov-detail">{bulkCount} {plural(bulkCount, ['строка', 'строки', 'строк'])}</span>
        )}
      </div>

      {!bulkMode ? (
        <div className="prov-add-keys-single">
          <label className="prov-field">
            <span>Метка (необязательно)</span>
            <input
              className="input sm"
              type="text"
              maxLength={PROVIDER_KEY_LABEL_MAX}
              placeholder={`Например, Ключ ${existingCount + 1}`}
              value={label}
              disabled={busy}
              onChange={(e) => setLabel(e.currentTarget.value)}
            />
          </label>
          <label className="prov-field">
            <span>Ключ API</span>
            <input
              className="input sm"
              type="password"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="Вставь ключ из кабинета сервиса"
              aria-label={`Новый ключ для ${p.name}`}
              value={secret}
              disabled={busy}
              onChange={(e) => { setSecret(e.currentTarget.value); setError(null); }}
            />
          </label>
        </div>
      ) : (
        <label className="prov-field">
          <span>По одному ключу в строке</span>
          <textarea
            className="edit-text prov-bulk-text"
            autoFocus
            spellCheck={false}
            placeholder={'Аккаунт 1 | sk-...\nАккаунт 2 | sk-...\nsk-...'}
            aria-label={`Список ключей для ${p.name}`}
            value={bulkText}
            readOnly={busy}
            onChange={(e) => { setBulkText(e.currentTarget.value); setError(null); }}
          />
          <span className="prov-detail">Метку можно указать перед | или :. Пустые строки и повторы пропускаются.</span>
        </label>
      )}

      {error && <span className="set-hint set-err">{sentence(error)}</span>}
      {warnings.map((w, i) => (
        <span key={i} className="set-hint set-err">{sentence(w)}</span>
      ))}

      <div className="prof-actions">
        <button className="btn sm primary" type="submit" disabled={!canSubmit}>
          {busy ? 'Добавляю…' : bulkMode && bulkCount > 1 ? `Добавить (${bulkCount})` : 'Добавить'}
        </button>
        <button className="btn sm ghost" type="button" disabled={busy} onClick={onClose}>
          Отмена
        </button>
      </div>
    </form>
  );
}

/** Rotation strategy box rendered below the key list when ≥ 2 keys exist. */
function RotationBox({
  p,
  blockedCount,
  onResetAll,
  resetBusy,
}: {
  p: Provider;
  blockedCount: number;
  onResetAll: () => void;
  resetBusy: boolean;
}) {
  const cfg = effectivePool(p);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [minsText, setMinsText] = useState(() => (cfg.cooldown_minutes ? String(cfg.cooldown_minutes) : ''));

  useEffect(() => {
    setMinsText(cfg.cooldown_minutes ? String(cfg.cooldown_minutes) : '');
  }, [cfg.cooldown_minutes]);

  const savePool = async (patch: Partial<ProviderPoolConfig>) => {
    setBusy(true);
    setError(null);
    const r = await patchProvider(p.id, { pool: { ...cfg, ...patch } });
    setBusy(false);
    if (!r.ok) setError(r.error);
  };

  const commitMinutes = () => {
    const raw = minsText.trim();
    if (!raw) {
      if (cfg.cooldown_minutes !== undefined) void savePool({ cooldown_minutes: undefined });
      return;
    }
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n < 1 || n > 1440) {
      setMinsText(cfg.cooldown_minutes ? String(cfg.cooldown_minutes) : '');
      return;
    }
    if (n !== cfg.cooldown_minutes) void savePool({ cooldown_minutes: n });
  };

  return (
    <div className="prov-modebox" data-row={`provider:${p.id}:rotation`}>
      <div className="prov-modebox-head">
        <span className="prov-compact">Ротация</span>
        <div className="seg" role="radiogroup" aria-label={`Режим ротации ключей · ${p.name}`}>
          {POOL_MODES.map((m: PoolMode) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={cfg.mode === m}
              className={cfg.mode === m ? 'on' : ''}
              disabled={busy}
              onClick={() => cfg.mode !== m && void savePool({ mode: m })}
            >
              {POOL_MODE_LABEL[m]}
            </button>
          ))}
        </div>
      </div>

      <span className={`prov-detail${cfg.mode === 'round-robin' ? ' prov-pool-warn' : ''}`}>
        {POOL_MODE_HINT[cfg.mode]}
      </span>

      <div className="prov-mode-opts">
        {cfg.mode === 'failover' ? (
          <>
            <div
              className={`prov-opt-pair${!busy ? ' clickable' : ''}`}
              onClick={(e) => {
                if (!busy && canTriggerRowToggle(e)) void savePool({ return_to_primary: !cfg.return_to_primary });
              }}
            >
              <Switch
                checked={cfg.return_to_primary}
                disabled={busy}
                label="Возвращаться к первому ключу после паузы"
                onChange={(v) => void savePool({ return_to_primary: v })}
              />
              <span>Возвращаться к первому после паузы</span>
            </div>
            <label className="prov-opt-mins">
              <span>Пауза после 429</span>
              <input
                className="input sm prov-mins"
                type="number"
                min={1}
                max={1440}
                step={1}
                inputMode="numeric"
                placeholder="авто"
                aria-label="Пауза после ошибки 429 в минутах"
                value={minsText}
                disabled={busy}
                onChange={(e) => setMinsText(e.currentTarget.value)}
                onBlur={commitMinutes}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitMinutes();
                  }
                }}
              />
              <span>мин</span>
            </label>
          </>
        ) : (
          <div
            className={`prov-opt-pair${!busy ? ' clickable' : ''}`}
            onClick={(e) => {
              if (!busy && canTriggerRowToggle(e)) void savePool({ fallback_on_error: !cfg.fallback_on_error });
            }}
          >
            <Switch
              checked={cfg.fallback_on_error}
              disabled={busy}
              label="Пробовать следующий ключ при ошибке"
              onChange={(v) => void savePool({ fallback_on_error: v })}
            />
            <span>Пробовать следующий при ошибке</span>
          </div>
        )}

        {blockedCount > 0 && (
          <button type="button" className="btn ghost sm" disabled={resetBusy || busy} onClick={onResetAll}>
            <IcRetry size={14} />
            {resetBusy ? 'Сбрасываю…' : 'Сбросить паузы'}
          </button>
        )}
      </div>

      {error && <span className="set-hint set-err">{sentence(error)}</span>}
    </div>
  );
}

export interface ProviderKeyPoolProps {
  p: Provider;
  runtime: ProviderPoolSnapshot | undefined;
  open: boolean;
  onToggle: () => void;
  now: number;
}

export function ProviderKeyPool({ p, runtime, open, onToggle, now }: ProviderKeyPoolProps) {
  const foldId = useId();
  const metas = effectiveKeys(p);
  const cfg = effectivePool(p);
  const rtById = new Map<string, ProviderKeyRuntime>((runtime?.keys ?? []).map((k) => [k.id, k]));
  const counts = availableKeysCount(p, runtime, now);

  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<{ text: string; err?: boolean } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const placeMenu = (anchor: HTMLElement) => {
    const r = anchor.getBoundingClientRect();
    const menuW = 216;
    const menuH = 260;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, r.right - menuW));
    const below = r.bottom + 4;
    const top = below + menuH > window.innerHeight - 12 && r.top - menuH - 4 > 8 ? r.top - menuH - 4 : Math.min(below, window.innerHeight - 60);
    return { top, left };
  };

  // Close actions popover on outside click, Escape, or ancestor scroll; keep positioned on resize
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target) || menu.anchor.contains(target)) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMenu(null);
      }
    };
    const onResize = () => {
      if (!menu.anchor.isConnected) {
        setMenu(null);
        return;
      }
      const pos = placeMenu(menu.anchor);
      setMenu((cur) => (cur ? { ...cur, ...pos } : null));
    };
    const onScroll = (e: Event) => {
      const target = e.target;
      if (target instanceof Node && menuRef.current?.contains(target)) return;
      if (target === window || target === document || (target instanceof Node && target.contains(menu.anchor))) {
        setMenu(null);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [menu]);

  const openMenu = (keyId: string, anchor: HTMLElement) => {
    if (menu?.keyId === keyId) {
      setMenu(null);
      return;
    }
    setMenu({ keyId, ...placeMenu(anchor), anchor });
  };

  const toggleEnabled = async (k: ProviderKeyMeta, next: boolean) => {
    setBusyKey(k.id);
    setNotice(null);
    const r = await patchProviderKeys(p.id, { id: k.id, enabled: next });
    setBusyKey(null);
    if (!r.ok) setNotice({ text: r.error, err: true });
  };

  const checkOne = async (keyId: string) => {
    setMenu(null);
    setBusyKey(keyId);
    setNotice(null);
    const r = await checkProviderKeys(p.id, keyId);
    setBusyKey(null);
    if (!r.ok) {
      setNotice({ text: r.error, err: true });
      return;
    }
    const res = r.value.results[0];
    if (res) setNotice({ text: res.ok ? `Ключ отвечает: ${res.message}` : res.message, err: !res.ok });
  };

  const checkAll = async () => {
    setCheckingAll(true);
    setNotice(null);
    const r = await checkProviderKeys(p.id);
    setCheckingAll(false);
    if (!r.ok) {
      setNotice({ text: r.error, err: true });
      return;
    }
    const ok = r.value.results.filter((x) => x.ok).length;
    const total = r.value.results.length;
    setNotice({ text: `Проверено ${total}: отвечают ${ok}`, err: ok < total });
  };

  const resetOneOrAll = async (keyId?: string) => {
    setMenu(null);
    setResetting(true);
    setNotice(null);
    const r = await resetProviderKeys(p.id, keyId);
    setResetting(false);
    if (!r.ok) setNotice({ text: r.error, err: true });
    else setNotice({ text: keyId ? 'Пауза ключа сброшена' : 'Паузы ключей сброшены' });
  };

  const setActive = async (keyId: string) => {
    setMenu(null);
    setBusyKey(keyId);
    setNotice(null);
    const r = await patchProviderKeys(p.id, { id: keyId, active: true });
    setBusyKey(null);
    if (!r.ok) setNotice({ text: r.error, err: true });
  };

  const moveKey = async (keyId: string, delta: -1 | 1) => {
    setMenu(null);
    const idx = metas.findIndex((k) => k.id === keyId);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= metas.length) return;
    const order = metas.map((k) => k.id);
    [order[idx], order[target]] = [order[target]!, order[idx]!];
    setBusyKey(keyId);
    setNotice(null);
    const r = await patchProviderKeys(p.id, { order });
    setBusyKey(null);
    if (!r.ok) setNotice({ text: r.error, err: true });
  };

  const deleteKey = async (k: ProviderKeyMeta) => {
    setMenu(null);
    if (!window.confirm(`Удалить ключ «${k.label || k.hint}»? Он сотрётся из хранилища этого ПК.`)) return;
    setBusyKey(k.id);
    setNotice(null);
    const r = await removeProviderKey(p.id, k.id);
    setBusyKey(null);
    if (!r.ok) setNotice({ text: r.error, err: true });
  };

  const submitInlineEdit = async (e: FormEvent) => {
    e.preventDefault();
    if (!inlineEdit) return;
    const val = inlineEdit.value.trim();
    if (!val && inlineEdit.kind === 'secret') return;
    setBusyKey(inlineEdit.keyId);
    setNotice(null);
    const req = inlineEdit.kind === 'label' ? { id: inlineEdit.keyId, label: val } : { id: inlineEdit.keyId, key: val };
    const r = await patchProviderKeys(p.id, req);
    setBusyKey(null);
    if (!r.ok) {
      setNotice({ text: r.error, err: true });
      return;
    }
    setInlineEdit(null);
    if (inlineEdit.kind === 'secret') setNotice({ text: 'Ключ заменён' });
  };

  const menuKey = menu ? metas.find((k) => k.id === menu.keyId) ?? null : null;
  const menuIdx = menuKey ? metas.findIndex((k) => k.id === menuKey.id) : -1;
  const menuRt = menuKey ? rtById.get(menuKey.id) : undefined;
  const menuCanReset = menuRt && (menuRt.status === 'cooldown' || menuRt.status === 'exhausted' || menuRt.status === 'invalid');
  const full = metas.length >= PROVIDER_KEYS_MAX;
  const summaryText = counts.total > 0 ? `Доступно ${counts.available} из ${counts.total}` : 'Нет ключей';

  return (
    <div className="prov-part prov-part-keys" data-row={`provider:${p.id}:key`}>
      <div className="prov-subhead">
        <button
          type="button"
          className="prov-subtoggle prov-pooltoggle"
          aria-expanded={open}
          aria-controls={foldId}
          onClick={onToggle}
        >
          <span>Ключи</span>
          <span className="prov-detail">{summaryText}</span>
          <span className="prov-chev" aria-hidden>
            <IcChevronRight size={15} />
          </span>
        </button>
        <div className="prov-subactions">
          {counts.enabled > 0 && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={checkingAll}
              title="Проверить все включённые ключи"
              onClick={() => {
                if (!open) onToggle();
                void checkAll();
              }}
            >
              {checkingAll ? 'Проверяю…' : 'Проверить'}
            </button>
          )}
          <button
            type="button"
            className="btn sm"
            disabled={full}
            title={full ? `Максимум ${PROVIDER_KEYS_MAX} ключей` : 'Добавить ключ или список ключей'}
            onClick={() => {
              if (!open) onToggle();
              setAdding((v) => !v);
              setNotice(null);
            }}
          >
            <IcPlus size={14} />
            Добавить
          </button>
        </div>
      </div>

      <div className="prov-inside" id={foldId} hidden={!open}>
        {adding && (
          <AddKeysForm
            p={p}
            existingCount={metas.length}
            onClose={() => setAdding(false)}
            onAdded={(text) => setNotice({ text })}
          />
        )}

        {notice && (
          <div className={`prov-pool-notice${notice.err ? ' set-err' : ''}`} role="status">
            {sentence(notice.text)}
          </div>
        )}

        {metas.length === 0 ? (
          <div className="prov-empty">Добавь первый ключ — по одному или списком.</div>
        ) : (
          <div className="prov-tokenlist">
            {metas.map((k, idx) => {
              const rt = rtById.get(k.id);
              const st = keyStatusInfo(k, rt, { isSessionMode: cfg.mode === 'session', now });
              const hintParts = splitHint(k.hint);
              const isBusy = busyKey === k.id;
              const isEditing = inlineEdit?.keyId === k.id;
              const displayLabel = k.label || `Ключ ${idx + 1}`;
              return (
                <div key={k.id} className={`prov-token${k.enabled ? '' : ' off'}${isEditing ? ' editing' : ''}`}>
                  {isEditing ? (
                    <form className="prov-token-edit" onSubmit={(e) => void submitInlineEdit(e)}>
                      <input
                        className="input sm"
                        type={inlineEdit.kind === 'secret' ? 'password' : 'text'}
                        autoFocus
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={inlineEdit.kind === 'label' ? PROVIDER_KEY_LABEL_MAX : undefined}
                        placeholder={inlineEdit.kind === 'label' ? 'Метка ключа' : 'Новый ключ API'}
                        value={inlineEdit.value}
                        disabled={isBusy}
                        onChange={(e) => setInlineEdit({ ...inlineEdit, value: e.currentTarget.value })}
                      />
                      <button type="submit" className="btn sm primary" disabled={isBusy || (inlineEdit.kind === 'secret' && !inlineEdit.value.trim())}>
                        {isBusy ? '…' : 'Сохранить'}
                      </button>
                      <button type="button" className="btn sm ghost" disabled={isBusy} onClick={() => setInlineEdit(null)}>
                        Отмена
                      </button>
                    </form>
                  ) : (
                    <>
                      <div className="prov-token-who">
                        <span className="prov-clip" title={displayLabel}>
                          {displayLabel}
                        </span>
                        {st.usageNote && <span className="prov-token-meta">{st.usageNote}</span>}
                      </div>
                      <span className="prov-token-hint mono prov-clip" title={k.hint}>
                        {hintParts.prefix && <span className="prefix">{hintParts.prefix}</span>}
                        {hintParts.tail}
                      </span>
                      <span
                        className={`prov-token-status ${st.tone === 'plain' ? 'prov-plain' : `chip ${st.tone}`}`}
                        title={st.title}
                      >
                        {isBusy ? '…' : st.label}
                      </span>
                      <Switch
                        checked={k.enabled}
                        disabled={isBusy}
                        label={`Ключ «${displayLabel}»`}
                        onChange={(next) => void toggleEnabled(k, next)}
                      />
                      <button
                        type="button"
                        className="btn icon ghost sm prov-more-btn"
                        aria-label={`Действия с ключом «${displayLabel}»`}
                        aria-expanded={menu?.keyId === k.id}
                        disabled={isBusy}
                        onClick={(e) => openMenu(k.id, e.currentTarget)}
                      >
                        <IcMore size={16} />
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {metas.length >= 2 && (
          <RotationBox
            p={p}
            blockedCount={counts.blocked}
            resetBusy={resetting}
            onResetAll={() => void resetOneOrAll()}
          />
        )}
      </div>

      {menu &&
        menuKey &&
        (() => {
          const menuNode = (
            <div
              ref={menuRef}
              className="menu prov-key-menu"
              role="menu"
              style={{ top: menu.top, left: menu.left }}
            >
              <button type="button" className="item" role="menuitem" onClick={() => void checkOne(menuKey.id)}>
                <IcCheck size={15} />
                Проверить ключ
              </button>
              {cfg.mode === 'failover' && metas.length >= 2 && menuKey.enabled && runtime?.active_key !== menuKey.id && (
                <button type="button" className="item" role="menuitem" onClick={() => void setActive(menuKey.id)}>
                  <IcCheck size={15} />
                  Сделать активным
                </button>
              )}
              {menuCanReset && (
                <button type="button" className="item" role="menuitem" onClick={() => void resetOneOrAll(menuKey.id)}>
                  <IcRetry size={15} />
                  Сбросить паузу
                </button>
              )}
              <button
                type="button"
                className="item"
                role="menuitem"
                onClick={() => {
                  setInlineEdit({ keyId: menuKey.id, kind: 'label', value: menuKey.label });
                  setMenu(null);
                }}
              >
                <IcEdit size={15} />
                Переименовать
              </button>
              <button
                type="button"
                className="item"
                role="menuitem"
                onClick={() => {
                  setInlineEdit({ keyId: menuKey.id, kind: 'secret', value: '' });
                  setMenu(null);
                }}
              >
                <IcEdit size={15} />
                Заменить ключ
              </button>
              {metas.length >= 2 && menuIdx > 0 && (
                <button type="button" className="item" role="menuitem" onClick={() => void moveKey(menuKey.id, -1)}>
                  <IcArrowUp size={15} />
                  Выше в списке
                </button>
              )}
              {metas.length >= 2 && menuIdx >= 0 && menuIdx < metas.length - 1 && (
                <button type="button" className="item" role="menuitem" onClick={() => void moveKey(menuKey.id, 1)}>
                  <IcArrowDown size={15} />
                  Ниже в списке
                </button>
              )}
              <div className="sep" />
              <button type="button" className="item danger" role="menuitem" onClick={() => void deleteKey(menuKey)}>
                <IcTrash size={15} />
                Удалить
              </button>
            </div>
          );
          const host = menu.anchor.closest('dialog') ?? (typeof document !== 'undefined' ? document.body : null);
          return host ? createPortal(menuNode, host) : menuNode;
        })()}
    </div>
  );
}
