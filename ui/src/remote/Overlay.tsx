import { useEffect, useState } from 'react';
import { addToast, useStore } from '../store';
import { getAccess, isDevice, useAccess } from './access';
import { pushSupport } from './device';
import { formatCode } from './pairing';
import { livePairing } from './pc';
import { PairRequests } from './PairRequests';
import { currentSubscription, enablePush, pushOfferAnswered, pushOfferDue, realBrowser } from './push';
import '../styles/remote.css';

/**
 * Cards over the board (not modal: they take no focus from the terminal):
 * - the PC: a device typed the code while the settings window is closed (the pairing was opened on another board or
 *   before a reload) — «<имя> хочет подключиться» with «Разрешить» / «Отклонить», right here;
 * - a device, after its first pairing: notifications are offered once — «Включить» / «Не сейчас».
 */
export function RemoteOverlay() {
  return useAccess(isDevice) ? <PushOffer /> : <PairAsk />;
}

function PairAsk() {
  const remote = useStore((s) => s.remote);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const live = livePairing(remote, Date.now());
  // the settings window shows the same request in its section (and the board behind a modal window takes no clicks)
  if (settingsOpen || !live?.requests.length) return null;
  return (
    <div className="remote-card" role="region" aria-label="Заявка на привязку устройства" aria-live="polite">
      <div className="remote-card-title">Привязка устройства</div>
      <PairRequests requests={live.requests} />
      <div className="remote-card-sub">Код {formatCode(live.code)}. Не знаешь это устройство — нажми «Отклонить».</div>
    </div>
  );
}

function PushOffer() {
  const [due, setDue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    void (async () => {
      const b = realBrowser();
      // a browser subscription the server lacks comes back by itself (main.tsx → syncPush): nothing to offer then
      const sub = await currentSubscription(b);
      if (!gone && isDevice(getAccess())) setDue(pushOfferDue(pushSupport(b.env, b.facts), !!sub));
    })();
    return () => {
      gone = true;
    };
  }, []);
  if (!due) return null;
  const later = () => {
    pushOfferAnswered();
    setDue(false);
  };
  return (
    <div className="remote-card" role="region" aria-label="Уведомления">
      <div className="remote-card-title">Включить уведомления, когда сессия ждёт тебя?</div>
      <div className="remote-card-sub">Придут, когда доска на этом устройстве не открыта. Выключить — в настройках.</div>
      {error && (
        <div className="remote-card-err" role="alert">
          {error}
        </div>
      )}
      <div className="remote-card-actions">
        {!error && (
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              // asked once, whatever the answer: a refusal is not asked again here (the settings keep the switch)
              pushOfferAnswered();
              setBusy(true);
              const why = await enablePush();
              setBusy(false);
              if (why) setError(why);
              else {
                setDue(false);
                addToast('info', 'Уведомления включены.');
              }
            }}
          >
            {busy ? 'Включаю…' : 'Включить'}
          </button>
        )}
        <button className="btn ghost" disabled={busy} onClick={later}>
          {error ? 'Закрыть' : 'Не сейчас'}
        </button>
      </div>
    </div>
  );
}
