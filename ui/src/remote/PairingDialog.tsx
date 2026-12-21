import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { PAIR_MAX_FAILURES, type PairingInfo } from '@shared/api';
import { IcCheck, IcClose } from '../icons2';
import { addToast, getState, useStore } from '../store';
import { remoteRest } from './api';
import { countdown, formatCode, sentence } from './pairing';
import { livePairing, pairingEnd, remoteAction, startPairing, type PairingEnd } from './pc';
import { PairRequests } from './PairRequests';
import { Qr } from './Qr';

/**
 * «Привязать устройство» on the PC (ui/design/devices.md): a window over the settings with the QR of the pairing address, the
 * code big, the time left; a device that typed the code shows up as «<имя> хочет подключиться» with «Разрешить» /
 * «Отклонить». Approved → one line and the window closes. Closing it in any way (×, Esc, «Отменить», a click outside)
 * closes the pairing on the server too: a device still waiting then hears «время вышло».
 * It opens the server's window if there is none, and shows the one there is (opened on another board) otherwise.
 */
export function PairingDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const remote = useStore((s) => s.remote);
  const [now, setNow] = useState(() => Date.now());
  const [failed, setFailed] = useState<string | null>(null);
  const [ended, setEnded] = useState<PairingEnd | null>(null);
  /** the last live window seen: why it went is told from it */
  const last = useRef<PairingInfo | null>(null);
  /** the devices there were when this window was asked for: a new one is the approved device */
  const before = useRef(new Set((remote?.devices ?? []).map((d) => d.id)));

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const start = async () => {
    setFailed(null);
    setEnded(null);
    last.current = null;
    before.current = new Set((getState().remote?.devices ?? []).map((d) => d.id));
    const why = await startPairing();
    if (why) setFailed(why);
    else if (!livePairing(getState().remote, Date.now())) setFailed('сервер не открыл окно привязки → попробуй снова.');
  };
  // a live window (another board opened it, or this one before a reload) is shown as it is; else a new one
  useEffect(() => {
    if (!livePairing(getState().remote, Date.now())) void start();
  }, []);

  const live = livePairing(remote, now);
  useEffect(() => {
    if (live) {
      last.current = live;
      setEnded(null);
    } else if (last.current) {
      setEnded(pairingEnd(last.current, before.current, remote?.devices ?? [], Date.now()));
      last.current = null;
    }
  }, [live, remote?.devices]);

  // approved: the line stays a moment, then the window goes by itself
  useEffect(() => {
    if (ended?.kind !== 'approved') return;
    const t = setTimeout(() => ref.current?.close(), 1600);
    return () => clearTimeout(t);
  }, [ended]);

  /** the server's window is open and this one shows it: closing this one closes that one */
  const openOnServer = useRef(false);
  openOnServer.current = !!live && !ended;
  const close = () => ref.current?.close();

  return (
    <dialog
      ref={ref}
      className="modal pairing"
      aria-label="Привязать устройство"
      onClose={(e) => {
        // the settings window around this one must not take this close for its own (React passes it up the tree)
        e.stopPropagation();
        if (openOnServer.current) {
          void remoteAction(remoteRest.cancelPairing).then((why) => {
            if (why) addToast('error', `Привязка на сервере не закрыта: ${why}`);
          });
        }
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
          <h2>Привязать устройство</h2>
          <span className="spacer" />
          <button className="btn icon ghost" onClick={close} title="Закрыть (Esc)" aria-label="Закрыть окно привязки">
            <IcClose />
          </button>
        </div>
        <div className="modal-body pair-body">
          <PairingBody live={live} ended={ended} failed={failed} now={now} domain={remote?.domain ?? null} onRestart={() => void start()} />
        </div>
        <div className="modal-foot">
          <span className="hint">{live ? 'Закроешь окно — привязка отменится.' : ''}</span>
          <button className="btn" onClick={close}>
            {live ? 'Отменить' : 'Закрыть'}
          </button>
        </div>
      </div>
    </dialog>
  );
}

/** What the window shows: the window itself, why it went, or why it did not open. Also drawn by the showcase. */
export function PairingBody({
  live,
  ended,
  failed,
  now,
  domain,
  onRestart,
}: {
  live: PairingInfo | null;
  ended: PairingEnd | null;
  failed: string | null;
  now: number;
  domain: string | null;
  onRestart: () => void;
}) {
  if (failed) {
    return (
      <PairingNote title="Привязка не открылась" text={failed} tone="err">
        <button className="btn primary" onClick={onRestart}>
          Попробовать снова
        </button>
      </PairingNote>
    );
  }
  if (ended?.kind === 'approved') {
    return (
      <div className="pair-done" role="status">
        <IcCheck size={28} className="st-ok" />
        <div>
          <div className="pair-done-title">{ended.device.name} привязано</div>
          <div className="pair-done-sub">Устройство уже видит доску.</div>
        </div>
      </div>
    );
  }
  if (ended) {
    const [title, text] =
      ended.kind === 'expired'
        ? ['Время вышло', 'Код больше не действует — начни заново, появится новый.']
        : ended.kind === 'too-many'
          ? ['Слишком много неверных кодов', 'Окно закрыто, чтобы код нельзя было подобрать. Начни заново — появится новый.']
          : ['Привязку закрыли', 'Её закрыли на другой доске или сервер перезапустился.'];
    return (
      <PairingNote title={title} text={text} tone="warn">
        <button className="btn primary" onClick={onRestart}>
          Начать заново
        </button>
      </PairingNote>
    );
  }
  if (!live) return <div className="pair-wait">Открываю привязку…</div>;
  const host = domain ?? hostOf(live.url);
  return (
    <>
      <div className="pair-main">
        <Qr text={live.url} />
        <div className="pair-how">
          <div className="pair-step">Наведи камеру телефона на QR-код.</div>
          <div className="pair-step muted">
            Или открой <span className="pair-host">{host}</span> и введи код:
          </div>
          <div className="pair-code" aria-label={`Код ${live.code.split('').join(' ')}`}>
            {formatCode(live.code)}
          </div>
          <div className="pair-left">закроется через {countdown(live.expires_at, now)}</div>
          {live.failures > 0 && (
            <div className="pair-fail">
              неверных кодов: {live.failures} из {PAIR_MAX_FAILURES}
            </div>
          )}
        </div>
      </div>
      {live.requests.length ? (
        <PairRequests requests={live.requests} />
      ) : (
        <div className="pair-wait">
          <span className="rdot wait" aria-hidden /> Жду устройство — заявка появится здесь.
        </div>
      )}
    </>
  );
}

function PairingNote({ title, text, tone, children }: { title: string; text: string; tone: 'warn' | 'err'; children: ReactNode }) {
  return (
    <div className={`pair-note ${tone}`} role="status">
      <div className="pair-note-title">{title}</div>
      <div className="pair-note-text">{sentence(text)}</div>
      <div className="pair-note-actions">{children}</div>
    </div>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** A press outside the window's box lands on the <dialog> itself (its ::backdrop) — as in the settings window. */
function outside(e: MouseEvent<HTMLDialogElement>): boolean {
  if (e.target !== e.currentTarget) return false;
  const r = e.currentTarget.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
}
