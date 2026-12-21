import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { PAIR_CODE_DIGITS, PAIR_WINDOW_MS } from '@shared/api';
import { ApiError } from '../api';
import { Brand } from '../components/Brand';
import { errorCode, remoteRest } from './api';
import { markJustPaired, onPairCode, retryAccess, takePairCode, useAccess, type LostReason } from './access';
import { promptInstall, useInstallPrompt } from './browser';
import { cleanDeviceName, deviceName, installHint, type InstallHint } from './device';
import {
  PROBLEM_DIGITS,
  checkOf,
  claimProblem,
  clearClaim,
  codeDigits,
  formatCode,
  loadClaim,
  normalizeCode,
  saveClaim,
  stateLabel,
  stateProblem,
  type PendingClaim,
} from './pairing';
import { markPushOffer, uaFacts } from './push';
import '../styles/remote.css';

/** The device asks the PC's answer this often while it waits for «Разрешить». */
export const POLL_MS = 1500;
/** No answer this many times in a row → the screen says the PC is out of reach (and keeps asking). */
const MISSES_TO_SAY = 4;

type Step =
  | { kind: 'form'; error: string | null }
  | { kind: 'sending' }
  | ({ kind: 'waiting'; offline: boolean } & PendingClaim)
  | { kind: 'approved'; name: string }
  | { kind: 'failed'; error: string };

/** A claim this tab sent before a reload and still waits for: the screen comes back to «Подтверди на ПК». */
const resumed = (): Step => {
  const c = loadClaim(Date.now());
  return c ? { kind: 'waiting', offline: false, ...c } : { kind: 'form', error: null };
};

const REASON_TEXT: Record<LostReason, string> = {
  revoked: 'Доступ этого устройства отозван на ПК → привяжи его заново.',
  unpaired: 'Устройство отвязано. Вернуться — новой привязкой с ПК.',
  'no-cookie': 'ПК разрешил привязку, но браузер не сохранил вход → выключи режим инкогнито или разреши сайту хранить данные и привяжи снова.',
};

/**
 * A device without access (ui/design/devices.md): one big, plain screen instead of the board. The code from the PC screen (or
 * the QR: `#pair=<code>` fills it in and sends it by itself), a name for the PC's list, «Привязать»; then «Подтверди на
 * ПК» with the claim's check digits («На ПК должно быть: 4821» — the PC shows the same by the request) while the device
 * asks the PC every POLL_MS; the claim survives a reload of the page (sessionStorage); approved → the page reloads into
 * the board (the cookie came with the answer). The install hint: an iPhone, an iPad and Safari on a Mac keep the
 * installed app's data apart — install first, pair in the app; Chrome's own install dialog — a button.
 */
export function PairScreen() {
  const reason = useAccess((a) => a.reason);
  const facts = useMemo(uaFacts, []);
  const suggested = useMemo(() => deviceName(facts), [facts]);
  const hasPrompt = useInstallPrompt();
  const hint = installHint(facts, hasPrompt);
  const [code, setCode] = useState('');
  const [name, setName] = useState(suggested);
  const [step, setStep] = useState<Step>(resumed);
  const codeRef = useRef<HTMLInputElement>(null);
  const sending = useRef(false);

  const send = async (raw: string, typedName: string) => {
    if (sending.current) return; // a double press, Enter right after the click
    const c = normalizeCode(raw);
    if (!c) {
      setStep({ kind: 'form', error: PROBLEM_DIGITS });
      codeRef.current?.focus();
      return;
    }
    sending.current = true;
    const n = cleanDeviceName(typedName, suggested);
    setStep({ kind: 'sending' });
    try {
      const r = await remoteRest.claim(c, n);
      if (typeof r?.request !== 'string' || !r.request) throw new ApiError(200, 'ПК ответил не тем, что ждёт устройство → попробуй снова.');
      const claim: PendingClaim = { request: r.request, check: checkOf(r.check), name: n, since: Date.now() };
      saveClaim(claim); // a reload of the page (or the phone bringing it back) keeps waiting for this claim
      setStep({ kind: 'waiting', offline: false, ...claim });
    } catch (e) {
      const f = e instanceof ApiError ? { status: e.status, message: e.message, code: errorCode(e) } : { status: 0 };
      setStep({ kind: 'form', error: claimProblem(f) });
      requestAnimationFrame(() => codeRef.current?.select());
    } finally {
      sending.current = false;
    }
  };

  // the QR's `#pair=<code>`: filled in and sent by itself — the one the page opened with, and one that comes later
  // (the QR scanned again into this tab)
  const nameNow = useRef(name);
  nameNow.current = name;
  useEffect(() => {
    const take = () => {
      const c = takePairCode();
      if (!c) return;
      setCode(formatCode(c));
      void send(c, nameNow.current);
    };
    take();
    return onPairCode(take);
  }, []);

  const waitingFor = step.kind === 'waiting' ? step : null;
  useEffect(() => {
    if (!waitingFor) return;
    const { request, since, name: shownName } = waitingFor;
    let stop = false;
    let busy = false;
    let misses = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** the claim is decided (or gone): nothing to come back to after a reload */
    const end = (s: Step) => {
      clearClaim();
      setStep(s);
    };
    const poll = async () => {
      if (stop || busy) return;
      if (Date.now() - since > PAIR_WINDOW_MS + 30_000) {
        end({ kind: 'failed', error: stateProblem('expired')! });
        return;
      }
      busy = true;
      try {
        const r = await remoteRest.pairStatus(request);
        if (stop) return;
        misses = 0;
        if (r.state === 'approved') {
          markPushOffer();
          markJustPaired();
          end({ kind: 'approved', name: r.device?.name ?? shownName });
          // the cookie came with this answer: the board is one reload away (and the address loses any leftovers)
          location.replace('/');
          return;
        }
        const problem = stateProblem(r.state);
        if (problem) {
          end({ kind: 'failed', error: problem });
          return;
        }
        setStep((s) => (s.kind === 'waiting' && s.offline ? { ...s, offline: false } : s));
      } catch (e) {
        if (stop) return;
        // the PC forgot this request (restarted, the window closed long ago)
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
          end({ kind: 'failed', error: stateProblem('expired')! });
          return;
        }
        if (++misses >= MISSES_TO_SAY) setStep((s) => (s.kind === 'waiting' && !s.offline ? { ...s, offline: true } : s));
      } finally {
        busy = false;
      }
      if (!stop) timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    // the phone was put aside while the person walked to the PC: ask at once when the screen is back
    const onVisible = () => {
      if (document.hidden || busy) return;
      if (timer) clearTimeout(timer);
      void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // one loop per request: the step object changes on every «offline» flip, the request does not
  }, [waitingFor?.request]);

  const again = () => {
    clearClaim();
    setCode('');
    setStep({ kind: 'form', error: null });
    requestAnimationFrame(() => codeRef.current?.focus());
  };

  if (step.kind === 'waiting' || step.kind === 'approved') {
    return (
      <PairPage>
        <h1>{step.kind === 'approved' ? stateLabel('approved') : 'Подтверди на ПК'}</h1>
        {step.kind === 'approved' ? (
          <div className="lead">Открываю доску…</div>
        ) : (
          <>
            <div className="lead">{step.check ? 'На экране ПК нажми «Разрешить», если там те же цифры.' : 'На экране ПК нажми «Разрешить».'}</div>
            {step.check && (
              <div className="pair-check" aria-label={`На ПК должно быть: ${step.check.split('').join(' ')}`}>
                <span className="pair-check-label">На ПК должно быть:</span>
                <span className="pair-check-digits">{step.check}</span>
              </div>
            )}
            <div className="pair-device">
              Устройство: <span className="pair-device-name">{step.name}</span>
            </div>
            <div className="pair-status" role="status">
              <span className={`rdot ${step.offline ? 'warn' : 'wait'}`} aria-hidden />
              {step.offline ? 'Нет связи с ПК — продолжаю спрашивать…' : `${stateLabel('waiting')}…`}
            </div>
            <button className="btn big" onClick={again}>
              Отменить
            </button>
          </>
        )}
      </PairPage>
    );
  }

  if (step.kind === 'failed') {
    return (
      <PairPage>
        <h1>Не привязано</h1>
        <div className="pair-err" role="alert">
          {step.error}
        </div>
        <button className="btn primary big" onClick={again}>
          Попробовать снова
        </button>
      </PairPage>
    );
  }

  const busy = step.kind === 'sending';
  const digits = codeDigits(code);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void send(code, name);
  };
  return (
    <PairPage>
      <h1>Привязать это устройство</h1>
      {reason && <div className="pair-reason">{REASON_TEXT[reason]}</div>}
      {(hint === 'ios' || hint === 'mac-safari') && <InstallFirst hint={hint} />}
      <div className="lead">На ПК: Настройки → Устройства → «Привязать устройство».</div>
      <form className="pair-form" onSubmit={submit} noValidate>
        <label className="pair-label" htmlFor="pair-code">
          Код с экрана ПК
        </label>
        <input
          id="pair-code"
          ref={codeRef}
          className={`input pair-code-input${step.kind === 'form' && step.error ? ' invalid' : ''}`}
          inputMode="numeric"
          autoComplete="one-time-code"
          enterKeyHint="go"
          placeholder="000 000"
          spellCheck={false}
          autoFocus={!matchMedia('(pointer: coarse)').matches}
          value={code}
          disabled={busy}
          onChange={(e) => setCode(e.target.value)}
          aria-describedby="pair-code-hint"
        />
        <div className="pair-field-hint" id="pair-code-hint">
          {digits > PAIR_CODE_DIGITS ? `Лишние цифры: нужно ${PAIR_CODE_DIGITS}.` : `${PAIR_CODE_DIGITS} цифр; пробелы не важны.`}
        </div>
        <label className="pair-label" htmlFor="pair-name">
          Название
        </label>
        <input
          id="pair-name"
          className="input"
          maxLength={40}
          autoComplete="off"
          enterKeyHint="go"
          value={name}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
          aria-describedby="pair-name-hint"
        />
        <div className="pair-field-hint" id="pair-name-hint">
          Так устройство будет видно на ПК.
        </div>
        {step.kind === 'form' && step.error && (
          <div className="pair-err" role="alert">
            {step.error}
          </div>
        )}
        <button className="btn primary big" type="submit" disabled={busy}>
          {busy ? 'Отправляю код…' : 'Привязать'}
        </button>
      </form>
      {hint === 'prompt' && <InstallButton />}
    </PairPage>
  );
}

function PairPage({ children }: { children: ReactNode }) {
  return (
    <div className="picker pair-page">
      <div className="box pair-box">
        <Brand />
        {children}
      </div>
    </div>
  );
}

/** iPhone, iPad, Safari on a Mac: the installed app keeps its own data — installed after pairing, it would ask again. */
function InstallFirst({ hint }: { hint: Exclude<InstallHint, 'prompt' | null> }) {
  return (
    <div className="pair-tip">
      <div className="pair-tip-title">Сначала установи приложение</div>
      {hint === 'ios' ? (
        <div className="pair-tip-text">
          Поделиться → На экран «Домой». Потом открой QED с экрана «Домой» и привяжи там: у приложения свои данные, а уведомления на iPhone
          приходят только в него.
        </div>
      ) : (
        <div className="pair-tip-text">Файл → Добавить в Dock. Потом открой QED из Dock и привяжи там: у приложения в Dock свои данные.</div>
      )}
    </div>
  );
}

function InstallButton() {
  const [busy, setBusy] = useState(false);
  return (
    <div className="pair-install">
      <button
        className="btn big"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await promptInstall();
          setBusy(false);
        }}
      >
        Установить приложение
      </button>
      <div className="pair-field-hint">Доска откроется отдельным окном, как приложение.</div>
    </div>
  );
}

/** A device page that got no answer from the PC: what to check; asks again by itself and by the button. */
export function NoLinkScreen() {
  const problem = useAccess((a) => a.problem);
  const [busy, setBusy] = useState(false);
  return (
    <PairPage>
      <h1>Нет связи с ПК</h1>
      <div className="lead">Доска откроется сама, когда ПК ответит.</div>
      <div className="pair-field-hint">Проверь: ПК включён, значок QED у часов на месте, на этом устройстве есть интернет.</div>
      {problem && <div className="pair-problem">{problem}</div>}
      <button
        className="btn big"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await retryAccess();
          setBusy(false);
        }}
      >
        {busy ? 'Спрашиваю…' : 'Повторить'}
      </button>
    </PairPage>
  );
}
