/**
 * «Чат | Терминал» — two views of one session (ui/design/chat.md): the segment of the board (`.seg`, as «Доска / Граф») in
 * the dock's strip; a tight strip keeps its icons only (the words in the tooltip). `compact` (the phone's strip over
 * the open terminals) — one button «the other view» 44 × 40: in the chat the terminal's icon, in the terminal the chat's.
 */
import type { ReactNode } from 'react';
import { IcChat, IcTerminal } from '../../icons2';

export type SessionView = 'chat' | 'term';

const LABEL: Record<SessionView, string> = { chat: 'Чат', term: 'Терминал' };

export function ViewSwitch({ view, onChange, compact = false }: { view: SessionView; onChange(v: SessionView): void; compact?: boolean }) {
  if (compact) {
    const other: SessionView = view === 'chat' ? 'term' : 'chat';
    return (
      <button type="button" className="btn icon ghost view-switch compact" title={LABEL[other]} aria-label={`Показать: ${LABEL[other].toLowerCase()}`} onClick={() => onChange(other)}>
        {other === 'term' ? <IcTerminal /> : <IcChat />}
      </button>
    );
  }
  const item = (v: SessionView, icon: ReactNode) => (
    <button
      type="button"
      role="tab"
      aria-selected={view === v}
      className={view === v ? 'on' : ''}
      title={LABEL[v]}
      onClick={() => {
        if (view !== v) onChange(v);
      }}
    >
      {icon}
      <span className="vs-word">{LABEL[v]}</span>
    </button>
  );
  return (
    <div className="seg view-switch" role="tablist" aria-label="Вид сессии">
      {item('chat', <IcChat size={16} />)}
      {item('term', <IcTerminal size={16} />)}
    </div>
  );
}
