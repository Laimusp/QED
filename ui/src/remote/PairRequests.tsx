import { useRef, useState } from 'react';
import type { PairRequest } from '@shared/api';
import { clock } from '../lib/time';
import { remoteRest } from './api';
import { checkOf, sentence } from './pairing';
import { remoteAction } from './pc';

/**
 * The devices that typed the code and wait for the PC: «<имя> хочет подключиться», the claim's check digits big (the
 * device shows the same: «На ПК должно быть: 4821») + «Разрешить» / «Отклонить». The same rows in the pairing window, in
 * the settings section (a window opened elsewhere) and in the card over the board (the settings closed). A code seen
 * over the shoulder gives a request with other digits; «Разрешить» is never focused by itself: a key meant for the
 * terminal must not let a device in.
 */
export function PairRequests({ requests, className = '' }: { requests: readonly PairRequest[]; className?: string }) {
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  // a second click before the first one re-renders must not send a second decision
  const inFlight = useRef(new Set<string>());
  const decide = async (id: string, approve: boolean) => {
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    setBusy(new Set(inFlight.current));
    setError(null);
    const why = await remoteAction(() => remoteRest.decide(id, approve));
    inFlight.current.delete(id);
    setBusy(new Set(inFlight.current));
    if (why) setError(why);
  };
  if (!requests.length) return null;
  return (
    <div className={`pair-reqs ${className}`}>
      {requests.some((r) => checkOf(r.check)) && <div className="pair-req-rule">Разреши, только если цифры совпадают с экраном устройства.</div>}
      {requests.map((r) => (
        <div className="pair-req" key={r.id}>
          <div className="pair-req-text">
            <span className="pair-req-name">{r.name}</span> хочет подключиться
            <span className="pair-req-sub">код введён в {clock(r.at)}</span>
          </div>
          {checkOf(r.check) && (
            <div className="pair-req-check" title="Цифры на экране устройства" aria-label={`Цифры на экране устройства: ${r.check.split('').join(' ')}`}>
              {r.check}
            </div>
          )}
          <div className="pair-req-actions">
            <button className="btn primary" disabled={busy.has(r.id)} onClick={() => void decide(r.id, true)}>
              Разрешить
            </button>
            <button className="btn" disabled={busy.has(r.id)} onClick={() => void decide(r.id, false)}>
              Отклонить
            </button>
          </div>
        </div>
      ))}
      {requests.length > 1 && <div className="pair-req-note">Заявок несколько — разреши только свои устройства.</div>}
      {error && (
        <div className="pair-req-err" role="alert">
          {sentence(error)}
        </div>
      )}
    </div>
  );
}
