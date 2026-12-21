/**
 * The edit window of a task in the queue without its <dialog> (ui/design/task-edit.md): the task, its text, what saving does, a
 * refusal of the server, why saving waits; «Отмена» and «Сохранить». No store and no actions here — the window
 * (EditTask.tsx) feeds it, and the showcase draws the same window inline.
 */
import type { KeyboardEvent, Ref } from 'react';
import { IcClose } from '../icons2';
import { editHint } from '../lib/edit';

export interface EditTaskViewProps {
  id: string;
  title: string;
  text: string;
  onText?: (text: string) => void;
  /** the lines of the last refused save, as the server wrote them; null — none */
  refused: string[] | null;
  /** why saving waits (`editBlockLine`) or that the text changed elsewhere (`EDITED_ELSEWHERE`); null — nothing to say */
  note: string | null;
  canSave: boolean;
  saving: boolean;
  onSave?: () => void;
  onClose?: () => void;
  textRef?: Ref<HTMLTextAreaElement>;
  /** who names the task anew and finds its links after the save (`agentWho(linkAgentOf(…))`, T-243): «Claude», «Codex» */
  who: string;
}

export function EditTaskView({ id, title, text, onText, refused, note, canSave, saving, onSave, onClose, textRef, who }: EditTaskViewProps) {
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Ctrl+Enter saves (⌘+Enter on a Mac keyboard); a plain Enter is a new line
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSave) onSave?.();
    }
  };
  return (
    <div className="modal-box">
      <div className="modal-head">
        <h2>Редактировать задачу</h2>
        <span className="spacer" />
        {/* a save already sent is not taken back by closing: its outcome comes as a toast */}
        <button className="btn icon ghost" onClick={onClose} title="Закрыть (Esc)" aria-label={saving ? 'Закрыть' : 'Закрыть без сохранения'}>
          <IcClose />
        </button>
      </div>
      <div className="modal-body edit-body">
        <div className="edit-ref" title={`${id} «${title}»`}>
          <span className="id">{id}</span>
          <span className="t">«{title}»</span>
        </div>
        {/* read-only while the save runs: what is typed then would not be in the saved text, and the window closes after it */}
        <textarea
          ref={textRef}
          className="edit-text"
          aria-label="Текст задачи"
          value={text}
          readOnly={saving}
          onChange={(e) => onText?.(e.target.value)}
          onKeyDown={onKey}
          spellCheck={false}
        />
        <div className="edit-hint">{editHint(who)}</div>
        {refused && (
          <div className="errors" role="alert">
            <div className="section-label">Не сохранено</div>
            <ul>
              {refused.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </div>
        )}
        {note && <div className="edit-note">{note}</div>}
      </div>
      <div className="modal-foot">
        <span className="hint">Ctrl+Enter — сохранить</span>
        <button className="btn lg" onClick={onClose}>
          Отмена
        </button>
        <button className="btn lg primary" disabled={!canSave} aria-busy={saving || undefined} onClick={onSave}>
          {saving ? 'Сохраняю…' : 'Сохранить'}
        </button>
      </div>
    </div>
  );
}
