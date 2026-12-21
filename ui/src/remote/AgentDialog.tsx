import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { AGENT_OSES, type AgentCheckResponse, type AgentOs, type AgentSetupResponse, type DeviceAgentInfo, type DeviceInfo } from '@shared/api';
import { AGENT_OS_LABEL } from '@shared/labels';
import { IcClose } from '../icons2';
import { errorText } from './api';
import { agentLine, detectOs, guessOs, installLeft, installSteps } from './agent';
import { copyText } from './browser';
import { sentence } from './pairing';

/** What the window does with the server: the PC's routes of a device, or the device's own `/api/me/agent`. */
export interface AgentActions {
  setup(os: AgentOs): Promise<AgentSetupResponse>;
  check(): Promise<AgentCheckResponse>;
  /** null — removed; a string — why not */
  remove(): Promise<string | null>;
}

/**
 * «Настроить агента» (T-314, ui/design/agent.md): the system of the device (from its agent, its name or
 * this browser), the one line of the install with its key — for 15 minutes, once; the steps; the agent's state live
 * (the caller passes the device as the server tells it) and «Проверить связь» / «Убрать агента».
 */
export function AgentDialog({ device, actions, here, onClose }: { device: DeviceInfo; actions: AgentActions; here: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const browserOs = here ? detectOs(typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { userAgentData?: { platform?: string } })) : null;
  const [os, setOs] = useState<AgentOs>(() => guessOs(device, browserOs));
  const [setup, setSetup] = useState<AgentSetupResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const agentBefore = useRef(device.agent?.added ?? null);
  const [removed, setRemoved] = useState(false);
  // the device as the server tells it now (a request reads it after its answer, not as it was when it began)
  const latest = useRef(device);
  latest.current = device;
  // the answer of the last request only: a slower earlier one does not put its spent line back
  const asked = useRef(0);
  // the new install came online once: «Агент подключился» stays, the state below says if it went away
  const [connected, setConnected] = useState(false);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const make = async (which: AgentOs) => {
    const n = ++asked.current;
    setBusy(true);
    setError(null);
    setCopied(null);
    try {
      const s = await actions.setup(which);
      if (n !== asked.current) return;
      setSetup(s);
      agentBefore.current = latest.current.agent?.added ?? null;
      setRemoved(false);
      setConnected(false);
    } catch (e) {
      if (n !== asked.current) return;
      setSetup(null);
      setError(errorText(e));
    }
    setBusy(false);
  };
  const canInstall = !!(device.permissions?.files || device.permissions?.commands);
  useEffect(() => {
    if (canInstall) void make(os);
  }, [os, canInstall]);

  const left = setup ? installLeft(setup.expires_at, now) : '';
  // the key of this line was taken (a new agent's key) or the agent removed: the line works no more
  const spent = removed || (device.agent?.added ?? null) !== agentBefore.current;
  const installed = spent && !removed && !!device.agent && (connected || device.agent.online);
  useEffect(() => {
    if (spent && !removed && device.agent?.online) setConnected(true);
  }, [spent, removed, device.agent?.online]);
  const close = () => ref.current?.close();

  return (
    <dialog
      ref={ref}
      className="modal agent-dialog"
      aria-label="Настроить агента"
      onClose={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e)) close();
        pressedOutside.current = false;
      }}
    >
      <div className="modal-box">
        <div className="modal-head">
          <h2>Мини-агент на «{device.name}»</h2>
          <span className="spacer" />
          <button className="btn icon ghost" onClick={close} title="Закрыть (Esc)" aria-label="Закрыть окно мини-агента">
            <IcClose />
          </button>
        </div>
        <div className="modal-body agent-body">
          <p className="agent-what">Права на приём файлов и выполнение команд задаются отдельно на ПК. Опасные команды агент выполнит только после «Разрешить» в окне на устройстве.</p>
          {canInstall ? <>
          <div className="seg agent-os" role="radiogroup" aria-label="Система устройства">
            {AGENT_OSES.map((o) => (
              <button key={o} role="radio" aria-checked={os === o} className={os === o ? 'on' : ''} disabled={busy} onClick={() => setOs(o)}>
                {AGENT_OS_LABEL[o]}
              </button>
            ))}
          </div>
          {error ? (
            <p className="set-err">{sentence(error)}</p>
          ) : installed ? (
            <p className="agent-done">Агент подключился.</p>
          ) : spent && device.agent ? (
            <p className="hint">
              Строка установки сработала, жду, когда агент выйдет на связь. Если установка оборвалась —{' '}
              <button className="btn sm" disabled={busy} onClick={() => void make(os)}>
                Новая строка
              </button>
            </p>
          ) : setup && left && !spent ? (
            <>
              <code className="remote-code agent-cmd">{setup.command}</code>
              <div className="agent-copy">
                <button
                  className="btn primary"
                  onClick={async () => {
                    setCopied((await copyText(setup.command)) ? 'ok' : 'fail');
                  }}
                >
                  {copied === 'ok' ? 'Скопировано' : copied === 'fail' ? 'Не скопировалось — выдели вручную' : 'Скопировать'}
                </button>
                <span className="hint">Строка сработает один раз, ещё {left}</span>
              </div>
              <ol className="agent-steps">
                {installSteps(os).map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </>
          ) : setup ? (
            <p className="hint">
              {spent ? 'Строка установки больше не действует.' : 'Строка установки устарела.'}{' '}
              <button className="btn sm" disabled={busy} onClick={() => void make(os)}>
                Новая строка
              </button>
            </p>
          ) : (
            <p className="hint">Делаю строку установки…</p>
          )}
          </> : <p className="hint">Для установки разреши приём файлов или выполнение команд на ПК.</p>}
          <AgentState agent={device.agent ?? null} now={now} actions={actions} onRemoved={() => setRemoved(true)} />
        </div>
        <div className="modal-foot">
          <span className="hint" />
          <button className="btn" onClick={close}>
            Закрыть
          </button>
        </div>
      </div>
    </dialog>
  );
}

/** The agent's state in the window: live, «Проверить связь», «Убрать агента». */
function AgentState({ agent, now, actions, onRemoved }: { agent: DeviceAgentInfo | null; now: number; actions: AgentActions; onRemoved: () => void }) {
  const [busy, setBusy] = useState<'check' | 'remove' | null>(null);
  const [note, setNote] = useNote(agent);
  if (!agent) return <p className="agent-state hint">Агент пока не настроен.</p>;
  return (
    <div className="agent-state">
      <span className="remote-head">
        <span className={`rdot ${agent.online ? 'ok' : 'off'}`} aria-hidden />
        {sentence(agentLine(agent, now))}
      </span>
      {note && <span className={note.err ? 'set-err' : 'hint'}>{sentence(note.text)}</span>}
      <span className="agent-state-btns">
        <button
          className="btn sm"
          disabled={!!busy}
          onClick={async () => {
            setBusy('check');
            setNote(null);
            setNote(await checkNote(actions));
            setBusy(null);
          }}
        >
          {busy === 'check' ? 'Проверяю…' : 'Проверить связь'}
        </button>
        <button
          className="btn sm danger framed"
          disabled={!!busy}
          onClick={async () => {
            if (!window.confirm('Убрать мини-агента с устройства? Он сразу отключится и удалит себя.')) return;
            setBusy('remove');
            const why = await actions.remove();
            setBusy(null);
            setNote(why ? { text: why, err: true } : null);
            if (!why) onRemoved();
          }}
        >
          {busy === 'remove' ? 'Убираю…' : 'Убрать агента'}
        </button>
      </span>
    </div>
  );
}

/** How long the answer of «Проверить связь» stays in place of the live state. */
const NOTE_MS = 10_000;

/**
 * The answer of «Проверить связь» (or of «Убрать агента»): shown for NOTE_MS, and gone at once when the agent's state
 * changes — the live state is right again.
 */
export function useNote(agent: DeviceAgentInfo | null): [{ text: string; err: boolean } | null, (n: { text: string; err: boolean } | null) => void] {
  const [note, setNote] = useState<{ text: string; err: boolean } | null>(null);
  useEffect(() => setNote(null), [agent?.online, agent?.added, !agent]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(t);
  }, [note]);
  return [note, setNote];
}

/** «Проверить связь» as a line: the answer's time, or why not. */
export async function checkNote(actions: Pick<AgentActions, 'check'>): Promise<{ text: string; err: boolean }> {
  try {
    const r = await actions.check();
    if (r.ok) return { text: r.ms === null ? 'агент на связи, сейчас выполняет задание' : `агент ответил за ${r.ms} мс`, err: false };
    return { text: r.error ?? 'агент не ответил', err: true };
  } catch (e) {
    return { text: errorText(e), err: true };
  }
}

/** A press outside the box: on the backdrop of the dialog itself. */
function outside(e: MouseEvent<HTMLDialogElement>): boolean {
  if (e.target !== e.currentTarget) return false;
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}
