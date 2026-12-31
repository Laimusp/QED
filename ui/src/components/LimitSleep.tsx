/**
 * The window «Агенты спят» (T-101, ui/design/limit-sleep.md): the board's sessions and their agents sleep at the limit
 * until its reset. It opens by itself once per sleep on each board — a modal <dialog> over everything, as the settings —
 * and closes with «Понятно», ×, Esc or a click outside; the limits card keeps the line and «Разбудить сейчас».
 * «Разбудить сейчас» — DELETE /api/limits/sleep: the server lets every held call go.
 * The sessions on Codex sleep at Codex's own limit (T-232), on Antigravity — at Antigravity's (T-252): the same window of
 * their sleep (`LimitSleep.agent`), the main agent's first when more than one sleeps; its «Разбудить сейчас» — DELETE
 * /api/codex/limits/sleep, /api/agy/limits/sleep.
 */
import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import type { AgentKind, LimitSleep } from '@shared/api';
import { rest } from '../api';
import { IcClose } from '../icons2';
import { AGENT_WHO } from '@shared/labels';
import { mainAgentOf } from '../lib/agent';
import { SLEEP_FIELD, sleepThresholdDetail, sleepTitle, sleepToShow, sleepWhyText, sleepWindowsText } from '../lib/sleep';
import { addToast, setState, useStore } from '../store';
import { useNow } from './Board';
import { outside } from './settings/primitives';

/** Each agent's «Разбудить сейчас» (T-101, T-232, T-252, T-283). */
const WAKE: Record<AgentKind, () => Promise<{ sleep: LimitSleep | null }>> = {
  claude: () => rest.wakeAgents(),
  codex: () => rest.wakeCodexAgents(),
  antigravity: () => rest.wakeAgyAgents(),
};

/** «Разбудить сейчас»: the server answers with the sleep that is left (none); a refusal — a toast. Codex's and Antigravity's — their own sleep. */
export async function wakeAgents(agent: AgentKind = 'claude'): Promise<boolean> {
  try {
    const r = await WAKE[agent]();
    setState({ [SLEEP_FIELD[agent].sleep]: r.sleep });
    return true;
  } catch (e) {
    addToast('error', `Сессии ${AGENT_WHO[agent]} не разбужены: ${(e as Error).message}`);
    return false;
  }
}

export function LimitSleepWindow() {
  // whose window opens (a string), then its sleep from the store as it is: both stable between renders
  const agent = useStore((s) => sleepToShow(s, mainAgentOf(s.settings))?.agent ?? null);
  const sleep = useStore((s) => (agent ? s[SLEEP_FIELD[agent].sleep] : null));
  return agent && sleep ? <LimitSleepDialog key={`${agent}:${sleep.since}`} agent={agent} sleep={sleep} /> : null;
}

function LimitSleepDialog({ agent, sleep }: { agent: AgentKind; sleep: LimitSleep }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const [waking, setWaking] = useState(false);
  const now = useNow();
  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const close = () => ref.current?.close();
  const wake = async () => {
    setWaking(true);
    if (await wakeAgents(agent)) close();
    else setWaking(false);
  };
  return (
    <dialog
      ref={ref}
      className="modal limit-sleep"
      aria-label={sleepTitle(sleep, now)}
      onClose={() => setState({ [SLEEP_FIELD[agent].seen]: sleep.since })}
      onMouseDown={(e: MouseEvent<HTMLDialogElement>) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e: MouseEvent<HTMLDialogElement>) => {
        if (pressedOutside.current && outside(e)) close();
        pressedOutside.current = false;
      }}
    >
      <LimitSleepView sleep={sleep} now={now} waking={waking} onWake={() => void wake()} onClose={close} />
    </dialog>
  );
}

/** The window itself without the <dialog>: the showcase draws it inline. */
export function LimitSleepView({ sleep, now, waking = false, onWake, onClose }: { sleep: LimitSleep; now: number; waking?: boolean; onWake: () => void; onClose?: () => void }) {
  const detail = sleepThresholdDetail(sleep);
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>{sleepTitle(sleep, now)}</h2>
        <span className="spacer" />
        <button className="btn icon ghost" onClick={onClose} title="Закрыть (Esc)" aria-label="Закрыть">
          <IcClose />
        </button>
      </div>
      <div className="modal-body sleep-body">
        <p className="sleep-what">{sleepWindowsText(sleep)}.</p>
        {detail && <p className="sleep-reason">{detail}</p>}
        <p className="sleep-why">{sleepWhyText(sleep, now)}</p>
      </div>
      <div className="modal-foot">
        <span className="hint">Разбудишь раньше — работа упрётся в лимит</span>
        <button className="btn lg" disabled={waking} aria-busy={waking || undefined} onClick={onWake}>
          {waking ? 'Бужу…' : 'Разбудить сейчас'}
        </button>
        <button className="btn lg primary" onClick={onClose}>
          Понятно
        </button>
      </div>
    </div>
  );
}
