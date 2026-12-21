/**
 * «Обычный · Суть · СДВГ» — the style of the agent's answers of one session (T-223, ui/design/answer-style.md): the segment
 * of the board (`.seg`, as «Чат | Терминал») in the dock's strip on the PC, a row of the field's menu on the phone. A press
 * restarts the session's Claude Code on the same conversation in that style (`POST /api/sessions/:id/style`, a few
 * seconds) — so only while Claude waits for the person: while it works, waits for the background work or for an answer
 * the buttons are off, and the tooltip says when they come back. An agent that takes the new rules between turns with
 * no restart (`AGENT_CAPS.style_live`: Codex — T-229, T-241) has its buttons never off. The chosen one shows at once;
 * refused — back as it was.
 */
import { useState } from 'react';
import { agentOf, capsOf, ANSWER_STYLES, type AnswerStyle, type SessionInfo } from '@shared/api';
import { AGENT_LABEL, AGENT_WHO, ANSWER_STYLE_HINT, ANSWER_STYLE_LABEL } from '@shared/labels';

/** Why the style is not changed now (the session's state), «что не так → когда можно»; null — it is. Codex — never busy. */
export function styleBusy(state: SessionInfo['state'], agent?: SessionInfo['agent']): string | null {
  if (capsOf({ agent }).style_live) return null;
  const who = AGENT_WHO[agentOf({ agent })];
  switch (state) {
    case 'running':
      return `${who} работает → сменить стиль можно, когда он ответит`;
    case 'background':
      return `${who} ждёт фоновую работу → сменить стиль можно, когда он ответит`;
    case 'needs_input':
      return `${who} ждёт твоего ответа → ответь, потом меняй стиль`;
    default:
      return null;
  }
}

/** The tooltip of a style's button: its name and what the answers look like. */
export function styleTitle(s: AnswerStyle): string {
  return `${ANSWER_STYLE_LABEL[s]} — ${ANSWER_STYLE_HINT[s]}`;
}

export function StyleSwitch({ session, onPick }: { session: Pick<SessionInfo, 'state' | 'answer_style' | 'agent'>; onPick: (s: AnswerStyle) => Promise<boolean> }) {
  /** the style asked for while the server restarts Claude Code (or hands Codex its new rules) */
  const [going, setGoing] = useState<AnswerStyle | null>(null);
  const busy = styleBusy(session.state, session.agent);
  // a conversation started before the styles has none: no button is on (it runs on Claude Code's own)
  const value = going ?? session.answer_style;
  const pick = (s: AnswerStyle) => {
    if (going || s === session.answer_style) return;
    setGoing(s);
    void onPick(s).finally(() => setGoing(null));
  };
  return (
    // a disabled button shows no tooltip: the reason rides on the group
    <div className="seg style-switch" role="radiogroup" aria-label="Стиль ответов" title={busy ?? (value ? undefined : `Стиль — как в настройках ${AGENT_LABEL[agentOf(session)]}: разговор начат до выбора стилей`)}>
      {ANSWER_STYLES.map((s) => (
        <button key={s} type="button" role="radio" aria-checked={value === s} className={value === s ? 'on' : ''} disabled={!!busy || going !== null} title={busy ? undefined : styleTitle(s)} onClick={() => pick(s)}>
          {ANSWER_STYLE_LABEL[s]}
        </button>
      ))}
    </div>
  );
}
