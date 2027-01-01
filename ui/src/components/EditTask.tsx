/**
 * The edit window of a task in the queue (ui/design/task-edit.md): «Редактировать» in the «…» menu of a card or in ⋮ of the panel
 * opens it over the whole screen — a modal <dialog> in the shell of the settings window (ui/design/settings.md), so the board behind is
 * inert. The owner rewrites the text of «Задача»; «Сохранить» (or Ctrl+Enter) sends it (`editTask`), and the server
 * names the task anew and searches its links again. Esc, × and «Отмена» close it; a click outside closes it only while
 * the text is unchanged — a stray click does not throw a draft away. The browser hands the focus back to «…» / ⋮.
 */
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { editTask } from '../actions';
import { agentWho, linkAgentOf } from '../lib/agent';
import { editBase, editBlock, editBlockLine, editText, normalizeEdit, sameText } from '../lib/edit';
import { beginBusy, endBusy, setEditing, tasksById, useStore } from '../store';
import { EditTaskView } from './EditTaskView';
import { outside } from './settings/primitives';

export function EditTask({ id }: { id: string }) {
  const task = useStore((s) => tasksById(s.tasks).get(id));
  const linking = useStore((s) => s.linking.has(id));
  const busy = useStore((s) => s.busy.has(id));
  // who names it anew and finds its links after the save (T-243)
  const linker = useStore((s) => agentWho(linkAgentOf(s.settings)));
  const ref = useRef<HTMLDialogElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  /** «…» / ⋮ that opened the window: the browser gives the focus back to it on close */
  const opener = useRef<HTMLElement | null>(null);
  /** the owner closed the window (×, «Отмена», Esc, a click outside) — not the store (the task or the project is gone) */
  const closedByOwner = useRef(false);
  const pressedOutside = useRef(false);
  /** no press of its own yet: a press with `detail` ≥ 2 is the tail of the double click that opened the window */
  const fresh = useRef(true);
  /** the text of «Задача» as the card holds it now */
  const stored = task ? editText(task) : '';
  /** what the window opened with (or the newer stored text it took while the draft was untouched): a draft differs from it */
  const [initial, setInitial] = useState(stored);
  /** the same as the server reads it (`base` of the save): a text rewritten elsewhere since then makes it refuse */
  const [base, setBase] = useState(() => (task ? editBase(task) : ''));
  const [text, setText] = useState(stored);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string[] | null>(null);

  // before the first paint: a <dialog> that is not open yet is not shown at all; showModal focuses «закрыть» — the
  // text takes the focus, the caret at its end
  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      d.showModal();
    }
    const a = area.current;
    if (!a) return;
    a.focus();
    a.setSelectionRange(a.value.length, a.value.length);
    a.scrollTop = a.scrollHeight;
  }, []);
  // another board or a session rewrote the text meanwhile: an untouched draft takes the new text and works over it; a
  // touched one stays, and saving waits (`changed` — the server would refuse it). Only a change of the stored text runs
  // this, not typing; before the paint — the «изменили» line must not flash for a frame
  useLayoutEffect(() => {
    if (!task || saving || stored === initial || !sameText(text, initial)) return;
    setInitial(stored);
    setBase(editBase(task));
    setText(stored);
  }, [stored]);
  // the task is gone (removed, another project opened): nothing to edit — the store closes the window too
  useEffect(() => {
    if (!task) setEditing(null);
  }, [task]);
  if (!task) return null;

  const block = editBlock({ status: task.status, linking, text, initial, stored });
  const canSave = !block && !saving && !busy;
  const touched = !sameText(text, initial);
  // while the save runs the window waits for its answer: the card it brings (and «ищу связи…» right after) say nothing here
  const note = saving ? null : editBlockLine(block);
  // every way out closes the <dialog> itself: the browser returns the focus to «…» / ⋮, then `close` updates the store
  const close = () => ref.current?.close();
  const save = async () => {
    const token = canSave ? beginBusy(id) : null;
    if (!token) return;
    setSaving(true);
    // a refusal of the last attempt is not this one's: it goes, and the answer brings its own
    setRefused(null);
    let lines: string[] | null = null;
    try {
      lines = await editTask(id, normalizeEdit(text), base);
    } finally {
      endBusy(id, token);
    }
    if (!ref.current) {
      // the owner closed the window while the request ran: ⋮ of the panel was disabled then and could not take the focus
      // back. A window the store took away (another project) gives nothing back — that ⋮ may be another task's now
      const back = opener.current;
      if (closedByOwner.current)
        setTimeout(() => {
          if (document.activeElement === document.body && back?.isConnected) back.focus();
        }, 0);
      return;
    }
    if (lines) {
      setRefused(lines);
      setSaving(false);
      // «Сохранить» was disabled while the request ran, and the browser dropped the focus to the page: the text is what
      // gets fixed now (the caret where it was)
      area.current?.focus();
      return;
    }
    // ⋮ of the panel is disabled while the task is busy: let the board redraw it enabled, then the focus can go back to it
    await new Promise((r) => setTimeout(r, 0));
    close();
  };

  /** A press or click of the double click that opened the window: it must not close it or select a word in the text. */
  const stray = (e: MouseEvent) => {
    if (e.detail < 2 || !fresh.current) return false;
    e.preventDefault();
    e.stopPropagation();
    return true;
  };
  return (
    <dialog
      ref={ref}
      className="modal edit-task"
      aria-label="Редактировать задачу"
      // `close` comes only from the window's own ways out: the store removing the <dialog> fires none
      onClose={() => {
        closedByOwner.current = true;
        setEditing(null);
      }}
      onMouseDownCapture={(e) => {
        if (!stray(e)) fresh.current = false;
      }}
      onClickCapture={stray}
      // a click outside closes an unchanged text only; a text selection dragged out of the window does not close it
      onMouseDown={(e) => {
        pressedOutside.current = outside(e);
      }}
      onClick={(e) => {
        if (pressedOutside.current && outside(e) && !touched) close();
        pressedOutside.current = false;
      }}
    >
      <EditTaskView
        id={task.id}
        title={task.title}
        text={text}
        onText={setText}
        refused={refused}
        note={note}
        canSave={canSave}
        saving={saving}
        onSave={() => void save()}
        onClose={close}
        textRef={area}
        who={linker}
      />
    </dialog>
  );
}
