import { useCallback, useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { SettingsNavContext, useExpandOnJump } from '../components/settingsNav';
import { DNS_PROVIDERS, type DevicePermissions, type CaaRecord, type DeviceInfo, type DnsProviderId, type RemoteCheckState, type RemoteStatus } from '@shared/api';
import { DNS_KEY_SOURCE, DNS_PROVIDER_LABEL, DNS_PUBLISH_TIME, REMOTE_CHECK_LABEL } from '@shared/labels';
import { BOARD_ONLY, DEVICE_PERMISSION_LABEL, REMOTE_MODE_LABEL } from '@shared/remote-labels';
import { SettingRow } from '../components/settings/primitives';
import { Switch } from '../components/Switch';
import { IcCheck, IcChevronDown, IcChevronUp } from '../icons2';
import { shortDate } from '../lib/time';
import { addToast, useStore } from '../store';
import { agentFits, agentLine, detectOs } from './agent';
import { AgentDialog, checkNote, useNote, type AgentActions } from './AgentDialog';
import { errorText, remoteRest } from './api';
import { canChangeSettings, isDevice, setMe, unpairSelf, useAccess } from './access';
import { copyText } from './browser';
import { pushSupport, type PushSupport } from './device';
import { countdown, formatCode, sentence } from './pairing';
import { DEVICE_PERMISSION_KEYS, certLine, checkStateLine, deviceLine, deviceRightsSummary, dnsSetupHint, headline, livePairing, loadRemote, remoteAction, setupSummary } from './pc';
import { PairingDialog } from './PairingDialog';
import { PairRequests } from './PairRequests';
import { currentSubscription, disablePush, enablePush, realBrowser, supportText } from './push';
import '../styles/remote.css';

/** A check's state as a dot (the words next to it say the same — the colour is not the only sign). */
export function StateDot({ state }: { state: RemoteCheckState }) {
  return <span className={`rdot ${state}`} aria-hidden />;
}

/**
 * A row's error in place of its hint, until the next try: the server's own words with a capital — they already say what
 * failed and what to do («порт 42443 занят… → …»), the row names the action.
 */
const Err = ({ text }: { text: string }) => <span className="set-err">{sentence(text)}</span>;

/**
 * The board runs on the PC itself, not on a paired device: the PC's themes of the settings — «Телефон и другие
 * устройства», «Сервер и сеть» (a device may not stop the server: 403 'pc-only'); a device has its own «Устройства».
 */
export function usePcBoard(): boolean {
  return !useAccess(isDevice);
}

/** The board may change program settings («Вся программа») and start updates: the PC board, or a paired device with the «Настройки» right (T-341). */
export function useCanSettings(): boolean {
  return useAccess(canChangeSettings);
}

/** Ticks every `ms` while `on`: the countdown of a pairing window, «было на связи N мин назад». */
function useNow(on: boolean, ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [on, ms]);
  return now;
}

// ---------- the PC ------------------------------------------------------------------------------------------------

/** «Устройства» (the PC): does it work, pairing, the devices, the address and the certificate in one line. */
export function PcAccess() {
  const remote = useStore((s) => s.remote);
  const [readError, setReadError] = useState<string | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  // the copy the store holds may be old (the WS was down): read again on every open of the window
  useEffect(() => {
    void loadRemote().then(setReadError);
  }, []);
  const now = useNow(!!remote?.pairing, 1000);
  const slow = useNow(true, 30_000);

  const retry = readError && (
    <button className="btn" onClick={() => void loadRemote().then(setReadError)}>Повторить</button>
  );
  if (!remote) {
    return (
      <section className="set-section">
        <div className="set-list">
          <SettingRow label={readError ? 'Не прочитано' : 'Читаю…'} hint={readError ? <Err text={readError} /> : undefined}>
            {retry}
          </SettingRow>
        </div>
      </section>
    );
  }
  const h = headline(remote);
  const live = livePairing(remote, now);
  return (
    <>
      <section className="set-section">
        <div className="set-list">
          <SettingRow
            rowKey="pair"
            label={
              <span className="remote-head">
                <StateDot state={h.state} />
                {h.label}
              </span>
            }
            hint={readError ? <Err text={readError} /> : h.hint}
          >
            {retry}
            {remote.configured && (
              // one accent: while a device waits, it belongs to «Разрешить»
              <button className={live?.requests.length ? 'btn' : 'btn primary'} onClick={() => setPairOpen(true)}>
                Привязать устройство
              </button>
            )}
          </SettingRow>
          {live && !pairOpen && <PairingRow code={live.code} left={countdown(live.expires_at, now)} onShow={() => setPairOpen(true)} />}
          {live && !pairOpen && live.requests.length > 0 && (
            <div className="set-row wide">
              <PairRequests requests={live.requests} className="inline" />
            </div>
          )}
        </div>
      </section>
      {remote.configured && <DeviceList devices={remote.devices} now={slow} />}
      {remote.configured && (
        <section className="set-section">
          <div className="set-list">
            <RemoteSetup remote={remote} />
          </div>
        </section>
      )}
      {pairOpen && <PairingDialog onClose={() => setPairOpen(false)} />}
    </>
  );
}

/** A pairing window this board does not show (opened on another board, or before a reload): see it or close it. */
function PairingRow({ code, left, onShow }: { code: string; left: string; onShow: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <SettingRow label={`Идёт привязка · код ${formatCode(code)}`} hint={error ? <Err text={error} /> : `Ещё ${left}`}>
      <button className="btn" onClick={onShow}>
        Показать
      </button>
      <button
        className="btn"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(await remoteAction(remoteRest.cancelPairing));
          setBusy(false);
        }}
      >
        Отменить
      </button>
    </SettingRow>
  );
}

/** The PC's routes of the mini-agent of device `id` (T-314). */
function pcAgentActions(id: string): AgentActions {
  return {
    setup: (os) => remoteRest.agentSetup(id, os),
    check: () => remoteRest.agentCheck(id),
    remove: () => remoteAction(() => remoteRest.agentRemove(id)),
  };
}

/**
 * The mini-agent's row of a device (T-314): its state live, «Проверить связь», «Настроить агента» — the window with the
 * line of the install. `device` — as the server tells it now (the PC: over WS; a device: its /api/me).
 */
function AgentRow({ device, actions, here, now, sub, rowKey }: { device: DeviceInfo; actions: AgentActions; here: boolean; now: number; sub?: boolean; rowKey?: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const a = device.agent ?? null;
  const [note, setNote] = useNote(a);
  const fits = agentFits(device, here ? detectOs(typeof navigator === 'undefined' ? undefined : navigator) : null, here);
  const allowed = !!(device.permissions?.files || device.permissions?.commands);
  if (!allowed && !a) return null;
  if (!fits)
    return (
      <SettingRow
        rowKey={rowKey}
        label={
          <span className={`remote-head${sub ? ' agent-sub' : ''}`}>
            <StateDot state="off" />
            Мини-агент
          </span>
        }
        hint="Мини-агент есть для macOS и Windows; на телефон он не ставится."
      />
    );
  return (
    <>
      <SettingRow
        rowKey={rowKey}
        label={
          <span className={`remote-head${sub ? ' agent-sub' : ''}`}>
            <StateDot state={a?.online ? 'ok' : 'off'} />
            Мини-агент
          </span>
        }
        hint={note ? note.err ? <Err text={note.text} /> : sentence(note.text) : a ? sentence(agentLine(a, now)) : undefined}
      >
        {a && (
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setNote(null);
              setNote(await checkNote(actions));
              setBusy(false);
            }}
          >
            {busy ? 'Проверяю…' : 'Проверить связь'}
          </button>
        )}
        <button className={a ? 'btn' : 'btn primary'} onClick={() => setOpen(true)}>
          {allowed ? 'Настроить агента' : 'Управление агентом'}
        </button>
      </SettingRow>
      {open && <AgentDialog device={device} actions={actions} here={here} onClose={() => setOpen(false)} />}
    </>
  );
}

/**
 * Independent grants, changed on the PC only (T-370, D-2026-12-23-T368): collapsed to one summary row («Права» +
 * granted list + «Настроить»), opening four quiet switches whose own hit area toggles each permission after
 * confirmation where needed.
 */
export function DeviceRights({ device, initialOpen = false }: { device: DeviceInfo; initialOpen?: boolean }) {
  const permissions = device.permissions ?? BOARD_ONLY;
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState(() => initialOpen || (jump?.expand?.kind === 'device-rights' && jump.expand.id === device.id));
  useExpandOnJump(
    (e) => e.kind === 'device-rights' && e.id === device.id,
    () => setOpen(true),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async (field: keyof DevicePermissions, next: boolean) => {
    if (busy || next === permissions[field]) return;
    if (field === 'commands' && next && !window.confirm(`Разрешить доске выполнять команды на «${device.name}»? Для обычных команд отдельного подтверждения не будет.`)) return;
    if (
      field === 'settings' &&
      next &&
      !window.confirm(`Разрешить «${device.name}» менять настройки программы и запускать обновления QED? Привязка устройств и выключение сервера останутся только на этом ПК.`)
    )
      return;
    setBusy(true);
    setError(await remoteAction(() => remoteRest.permissions(device.id, { [field]: next })));
    setBusy(false);
  };
  return (
    <>
      <SettingRow
        className="dev-rights-row"
        rowKey={`deviceRights:${device.id}`}
        label="Права"
        hint={error && !open ? <Err text={error} /> : open ? undefined : deviceRightsSummary(permissions)}
      >
        <button type="button" className="btn" aria-expanded={open} aria-label={`Настроить права устройства «${device.name}»`} onClick={() => setOpen((v) => !v)}>
          {open ? 'Свернуть' : 'Настроить'}
        </button>
      </SettingRow>
      {open && (
        <div className="set-sub dev-rights-sub" role="group" aria-label={`Права устройства «${device.name}»`}>
          {error && (
            <div className="set-row" role="alert">
              <span className="set-hint set-err">{sentence(error)}</span>
            </div>
          )}
          {DEVICE_PERMISSION_KEYS.map((field) => (
            <SettingRow key={field} rowKey={`deviceRight:${device.id}:${field}`} label={DEVICE_PERMISSION_LABEL[field]} className="has-switch">
              <Switch
                checked={permissions[field]}
                label={`${DEVICE_PERMISSION_LABEL[field]} — ${device.name}`}
                disabled={busy}
                onChange={(next) => void toggle(field, next)}
              />
            </SettingRow>
          ))}
        </div>
      )}
    </>
  );
}

function DeviceList({ devices, now }: { devices: DeviceInfo[]; now: number }) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  if (!devices.length) return null;
  const revoke = async (d: DeviceInfo) => {
    if (busy || !window.confirm(`Отозвать доступ у «${d.name}»? Его доска сразу закроется.`)) return;
    setBusy(d.id);
    const why = await remoteAction(() => remoteRest.revoke(d.id));
    setBusy(null);
    setErrors((e) => {
      const next = { ...e };
      if (why) next[d.id] = why;
      else delete next[d.id];
      return next;
    });
  };
  return (
    <>
      {devices.map((d) => (
        <section key={d.id} className="set-section">
          <div className="set-list">
            <SettingRow
              rowKey={`device:${d.id}`}
              label={
                <span className="remote-head">
                  <StateDot state={d.online ? 'ok' : 'off'} />
                  {d.name}
                </span>
              }
              hint={errors[d.id] ? <Err text={errors[d.id]} /> : deviceLine(d, now)}
            >
              <button className="btn danger framed" disabled={busy === d.id} onClick={() => void revoke(d)}>
                {busy === d.id ? 'Отзываю…' : 'Отозвать'}
              </button>
            </SettingRow>
            <DeviceRights device={d} />
            <AgentRow device={d} actions={pcAgentActions(d.id)} here={false} now={now} sub rowKey={`deviceAgent:${d.id}`} />
          </div>
        </section>
      ))}
    </>
  );
}

/** Copies a line; «Скопировано» for a moment. */
function CopyButton({ text, label = 'Скопировать' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <button
      className="btn"
      onClick={async () => {
        setState((await copyText(text)) ? 'ok' : 'fail');
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setState('idle'), 1600);
      }}
    >
      {state === 'ok' && <IcCheck size={16} className="st-ok" />}
      {state === 'ok' ? 'Скопировано' : state === 'fail' ? 'Не скопировалось — выдели вручную' : label}
    </button>
  );
}

/**
 * «Адрес и сертификат» (the PC, set up; T-188): one line — every check passed, or the worst one with what to do — and
 * «Подробнее» under it opens the checks, the DNS key, the CAA records and the certificate one step in. Something
 * not in order opens them by itself: what to do is in there; folded by hand, they stay folded until the next trouble.
 */
function RemoteSetup({ remote }: { remote: RemoteStatus }) {
  const sum = setupSummary(remote);
  const trouble = sum.state !== 'ok';
  const jump = useContext(SettingsNavContext);
  const [open, setOpen] = useState(() => trouble || jump?.expand?.kind === 'addr-details');
  useExpandOnJump(
    (e) => e.kind === 'addr-details',
    () => setOpen(true),
  );
  useEffect(() => {
    if (trouble) setOpen(true);
  }, [trouble]);
  return (
    <>
      <SettingRow
        rowKey="addrDetailsOpen"
        label={
          <span className="remote-head">
            <StateDot state={sum.state} />
            {REMOTE_MODE_LABEL[remote.mode ?? 'vps-ssh']}
          </span>
        }
        hint={sum.hint}
      >
        <button className="btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Свернуть' : 'Подробнее'}
          {open ? <IcChevronUp size={16} /> : <IcChevronDown size={16} />}
        </button>
      </SettingRow>
      {open && (
        <div className="set-sub">
          <SetupRows remote={remote} />
        </div>
      )}
    </>
  );
}

/** The rows under «Подробнее»: the checks, the DNS key, the CAA records while they are missing, the certificate. */
function SetupRows({ remote }: { remote: RemoteStatus }) {
  const caa = remote.checks.find((c) => c.kind === 'caa');
  return (
    <>
      {remote.checks.map((c, idx) => (
        <SettingRow
          key={c.kind}
          rowKey={idx === 0 ? 'addrChecks' : undefined}
          label={
            <span className="remote-head">
              <StateDot state={c.state} />
              {REMOTE_CHECK_LABEL[c.kind] ?? c.kind}
            </span>
          }
          hint={checkStateLine(c) || undefined}
        />
      ))}
      <RecheckRow />
      {(remote.mode ?? 'vps-ssh') === 'vps-ssh' && (
        <>
          {remote.manual_dns ? (
            <>
              <SettingRow label="DNS вручную" hint="Направь запись A на VPS. Нажми «Получить сейчас» и добавь запись TXT. Повторяй при каждом продлении." />
              {remote.dns_challenge && (
                <>
                  <SettingRow label="Имя TXT" hint={remote.dns_challenge.name}>
                    <CopyButton text={remote.dns_challenge.name} />
                  </SettingRow>
                  <SettingRow label="Значение TXT" hint={remote.dns_challenge.value}>
                    <CopyButton text={remote.dns_challenge.value} />
                  </SettingRow>
                </>
              )}
            </>
          ) : <DnsKeyRow has={remote.dns_key} />}
          {remote.caa.length > 0 && caa?.state !== 'ok' && <CaaRows records={remote.caa} />}
          <CertRow cert={remote.cert} hasKey={remote.dns_key} manual={remote.manual_dns} />
        </>
      )}
    </>
  );
}

function RecheckRow() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <SettingRow label="Проверить ещё раз" hint={error ? <Err text={error} /> : undefined}>
      <button
        className="btn"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(await remoteAction(remoteRest.checkNow));
          setBusy(false);
        }}
      >
        {busy ? 'Проверяю…' : 'Проверить'}
      </button>
    </SettingRow>
  );
}

/** What the key field says before anything is typed: the name the registrar gives the key. */
const KEY_PLACEHOLDER: Record<DnsProviderId, string> = {
  namesilo: 'Ключ API из NameSilo',
  cloudflare: 'Токен API из Cloudflare',
};

/**
 * The registrar's API key (T-186: NameSilo or Cloudflare): kept on the PC only; checked by the server at the registrar
 * before it is kept. While a key is entered, the registrar is chosen next to it — where the zone's records are edited,
 * which is not always where the domain was bought.
 */
function DnsKeyRow({ has }: { has: boolean }) {
  const saved = useStore((s) => s.remote?.dns_provider ?? null);
  const zone = useStore((s) => s.remote?.zone ?? null);
  const domain = useStore((s) => s.remote?.domain ?? null);
  const [editing, setEditing] = useState(!has);
  const [provider, setProvider] = useState<DnsProviderId | null>(saved);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'save' | 'forget' | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!has) setEditing(true);
  }, [has]);
  // «Заменить» starts from the registrar of the kept key
  useEffect(() => {
    if (saved) setProvider(saved);
  }, [saved]);
  const label = provider ? DNS_PROVIDER_LABEL[provider] : 'службы DNS';
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const k = key.trim();
    if (!provider || !k || busy) return;
    setBusy('save');
    setError(null);
    const why = await remoteAction(() => remoteRest.setDnsKey(k, provider));
    setBusy(null);
    if (why) setError(why);
    else {
      setKey('');
      setEditing(false);
    }
  };
  const forget = async () => {
    const kept = saved ? DNS_PROVIDER_LABEL[saved] : 'службы DNS';
    if (busy || !window.confirm(`Удалить ключ ${kept} с этого ПК? Сертификат перестанет продлеваться сам.`)) return;
    setBusy('forget');
    setError(null);
    const why = await remoteAction(remoteRest.forgetDnsKey);
    setBusy(null);
    if (why) setError(why);
  };
  if (has && !editing) {
    return (
      <SettingRow label={`Ключ ${saved ? DNS_PROVIDER_LABEL[saved] : 'службы DNS'}`} hint={error ? <Err text={error} /> : 'Без него сертификат не продлится'}>
        <button className="btn" disabled={!!busy} onClick={() => setEditing(true)}>
          Заменить
        </button>
        <button className="btn danger framed" disabled={!!busy} onClick={() => void forget()}>
          {busy === 'forget' ? 'Удаляю…' : 'Удалить'}
        </button>
      </SettingRow>
    );
  }
  const source = provider === 'cloudflare' && zone ? `${DNS_KEY_SOURCE[provider]}, зона ${zone}` : provider ? DNS_KEY_SOURCE[provider] : '';
  return (
    <>
      <SettingRow label="Где записи DNS домена" hint={dnsSetupHint(domain, zone)}>
        <div className="seg" role="radiogroup" aria-label="Где записи DNS домена">
          {DNS_PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={provider === p}
              className={provider === p ? 'on' : ''}
              disabled={busy === 'save'}
              onClick={() => {
                if (provider !== p) setKey('');
                setProvider(p);
                setError(null);
              }}
            >
              {DNS_PROVIDER_LABEL[p]}
            </button>
          ))}
        </div>
      </SettingRow>
      {provider && <SettingRow label={`Ключ ${label}`} hint={error ? <Err text={error} /> : source} wide>
        <form className="remote-key" onSubmit={save}>
          <input
            className="input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={KEY_PLACEHOLDER[provider]}
            aria-label={`Ключ ${label}`}
            value={key}
            disabled={busy === 'save'}
            onChange={(e) => setKey(e.target.value)}
          />
          <button className="btn" type="submit" disabled={!key.trim() || !!busy}>
            {busy === 'save' ? 'Проверяю ключ…' : 'Сохранить'}
          </button>
          {has && (
            <button
              className="btn ghost"
              type="button"
              disabled={!!busy}
              onClick={() => {
                setEditing(false);
                setKey('');
                setError(null);
                if (saved) setProvider(saved);
              }}
            >
              Отмена
            </button>
          )}
        </form>
      </SettingRow>}
    </>
  );
}

/**
 * The CAA records by hand: QED puts them through the registrar's API itself, so the server sends them only when that
 * did not work or they went wrong later — the person adds them value by value where the zone's records are edited.
 */
function CaaRows({ records }: { records: CaaRecord[] }) {
  const provider = useStore((s) => s.remote?.dns_provider ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const where = provider ? DNS_PROVIDER_LABEL[provider] : 'DNS домена';
  return (
    <>
      <SettingRow label={`Добавь в ${where} ${records.length === 2 ? 'две записи' : 'записи'} CAA`} />
      {records.map((r, i) => (
        <SettingRow
          key={`${r.tag}-${i}`}
          label={`Тип CAA · хост ${r.host || '(пусто)'} · тег ${r.tag} · флаг ${r.flags}`}
          hint={<code className="remote-code">{r.value}</code>}
          wide
        >
          <CopyButton text={r.value} label="Скопировать значение" />
        </SettingRow>
      ))}
      <SettingRow label="Записи добавлены?" hint={error ? <Err text={error} /> : provider ? `${where} публикует записи ${DNS_PUBLISH_TIME[provider]}.` : undefined}>
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(await remoteAction(remoteRest.checkNow));
            setBusy(false);
          }}
        >
          {busy ? 'Проверяю…' : 'Проверить'}
        </button>
      </SettingRow>
    </>
  );
}

function CertRow({ cert, hasKey, manual }: { cert: RemoteStatus['cert']; hasKey: boolean; manual?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = cert.state === 'issuing' || cert.state === 'renewing';
  const canIssue = hasKey || manual;
  const hint = error ? <Err text={error} /> : canIssue ? certLine(cert, hasKey && !manual) : `${certLine(cert, false)}. Сначала выбери службу DNS и добавь ключ.`;
  return (
    <SettingRow label="Сертификат" rowKey="addrCert" hint={hint}>
      <button
        className="btn"
        disabled={busy || running || !canIssue}
        onClick={async () => {
          setBusy(true);
          setError(await remoteAction(remoteRest.renewCert));
          setBusy(false);
        }}
      >
        {busy ? 'Запускаю…' : 'Получить сейчас'}
      </button>
    </SettingRow>
  );
}

// ---------- the device ------------------------------------------------------------------------------------------

interface PushView {
  support: PushSupport;
  /** the browser has a subscription and the server keeps it */
  on: boolean;
}

/** The device's own routes of its mini-agent (T-314): /api/me/agent. */
const SELF_AGENT: AgentActions = {
  setup: (os) => remoteRest.meAgentSetup(os),
  check: () => remoteRest.meAgentCheck(),
  remove: async () => {
    try {
      await remoteRest.meAgentRemove();
      const m = await remoteRest.me();
      setMe(m);
      return null;
    } catch (e) {
      return errorText(e);
    }
  },
};

/** How often a device's theme asks its /api/me while it is open: the agent's state comes no other way to a device. */
const SELF_AGENT_POLL_MS = 3_000;

/** «Устройства» (a device): this device — its notifications, its mini-agent, unpairing. */
export function DeviceAccess() {
  const me = useAccess((a) => a.me);
  const device = me?.where === 'device' ? me.device : null;
  const [push, setPush] = useState<PushView | null>(null);
  const [pushBusy, setPushBusy] = useState<'on' | 'off' | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);
  const [unpairBusy, setUnpairBusy] = useState(false);
  const [unpairError, setUnpairError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const b = realBrowser();
    const support = pushSupport(b.env, b.facts);
    const sub = await currentSubscription(b);
    let serverHas = device?.push ?? false;
    try {
      const m = await remoteRest.me();
      if (m.where === 'device') {
        serverHas = m.device.push;
        setMe(m);
      }
    } catch {
      /* the copy we have */
    }
    setPush({ support, on: !!sub && serverHas });
  }, [device?.push]);
  useEffect(() => {
    void refresh();
    // once per open of the window; `refresh` changes with the copy it writes itself
  }, []);
  // the mini-agent's state live: the device learns it from /api/me alone (the first look is `refresh`'s)
  const now = useNow(true, SELF_AGENT_POLL_MS);
  const opened = useRef(Date.now());
  useEffect(() => {
    if (now - opened.current < SELF_AGENT_POLL_MS / 2) return;
    void remoteRest
      .me()
      .then((m) => {
        if (m.where === 'device') setMe(m);
      })
      .catch(() => undefined);
  }, [now]);

  const toggle = async (on: boolean) => {
    if (pushBusy || !push || push.on === on) return;
    setPushBusy(on ? 'on' : 'off');
    setPushError(null);
    const why = on ? await enablePush() : await disablePush();
    setPushBusy(null);
    setPushError(why);
    if (!why) addToast('info', on ? 'Уведомления включены.' : 'Уведомления выключены.');
    await refresh();
  };

  const unpair = async () => {
    if (unpairBusy || !window.confirm('Отвязать это устройство? Доска на нём закроется; вернуться — новой привязкой с ПК.')) return;
    setUnpairBusy(true);
    setUnpairError(null);
    const why = await unpairSelf();
    // gone: the pairing screen took the place of the board; refused: say why here
    if (why) {
      setUnpairBusy(false);
      setUnpairError(why);
    }
  };

  const cannot = push ? supportText(push.support) : null;
  const pushHint = pushError ? (
    <Err text={pushError} />
  ) : cannot ? (
    cannot
  ) : pushBusy ? (
    pushBusy === 'on' ? 'Включаю…' : 'Выключаю…'
  ) : (
    undefined
  );
  const switchDisabled = !push || !!pushBusy || (push.support !== 'ready' && !push.on);
  return (
    <>
      <SettingRow rowKey="thisDevice" label={device?.name ?? 'Это устройство'} hint={device?.added ? `Привязано ${shortDate(device.added)}` : device ? undefined : 'Читаю…'} />
      <SettingRow rowKey="devicePush" label="Уведомления, когда сессия ждёт" hint={pushHint} className="has-switch">
        <Switch
          checked={push ? push.on : null}
          label="Уведомления, когда сессия ждёт"
          disabled={switchDisabled}
          onChange={(next) => void toggle(next)}
        />
      </SettingRow>
      {device && <AgentRow device={device} actions={SELF_AGENT} here now={now} rowKey="selfAgent" />}
      <SettingRow rowKey="unpairDevice" label="Отвязать устройство" hint={unpairError ? <Err text={unpairError} /> : undefined}>
        <button className="btn danger framed" disabled={unpairBusy} onClick={() => void unpair()}>
          {unpairBusy ? 'Отвязываю…' : 'Отвязать'}
        </button>
      </SettingRow>
    </>
  );
}
