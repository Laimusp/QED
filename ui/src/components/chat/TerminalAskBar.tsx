/**
 * Over the terminal while Claude's question or plan waits in the chat (ui/design/chat.md): Claude Code shows no window of
 * its own then, so the terminal alone would look stuck. A floating line — it never changes the terminal's height
 * (a line in the flow would resize the pty, ui/design/phone.md §«Что отвергли»): go to the chat, or let Claude Code ask in its own window here.
 */
import { IcChat, IcStateNeedsInput } from '../../icons2';

/** `who` — the agent of the session, as a sentence names it (T-229): «Claude» (the default), «Codex». */
export function TerminalAskBar({ kind, who = 'Claude', onChat, onTerminal }: { kind: 'question' | 'plan'; who?: string; onChat(): void; onTerminal(): void }) {
  return (
    <div className="term-ask" role="status">
      <IcStateNeedsInput className="st-warn ta-glyph" />
      <div className="ta-text">
        <span className="ta-main">{kind === 'question' ? `${who} задал вопрос` : `${who} ждёт утверждения плана`}</span>
        <span className="ta-sub">{kind === 'question' ? 'Ответ — кнопками в чате' : 'План и кнопки — в чате'}</span>
      </div>
      <div className="ta-actions">
        <button type="button" className="btn sm primary" onClick={onChat}>
          <IcChat size={16} />
          {kind === 'question' ? 'Ответить в чате' : 'Открыть в чате'}
        </button>
        <button type="button" className="btn sm ghost" onClick={onTerminal}>
          Ответить в терминале
        </button>
      </div>
    </div>
  );
}
