/**
 * «Текст» under the phone's terminal (ui/design/phone.md): the screen and history of the session (the last TEXT_LINES lines)
 * as plain text. A terminal draws on a canvas — a finger has nothing to select there; here it selects as on any page,
 * and «Скопировать всё» takes it whole. The text is taken once, when the window opens: lines moving under the finger
 * would break the selection.
 */
import { useLayoutEffect, useRef, useState } from 'react';
import { IcClose } from '../icons2';
import { TEXT_LINES } from '../lib/mobile';
import { terminals } from '../terminals';

/** Into the clipboard; without its API (no permission) — the system copy of the selected text. */
async function copyText(text: string, el: HTMLElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* no clipboard API here: select it and copy the old way */
  }
  if (!el) return false;
  const range = document.createRange();
  range.selectNodeContents(el);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

export function TerminalText({ id, onClose }: { id: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const [text] = useState(() => terminals.text(id, TEXT_LINES));
  const [copied, setCopied] = useState<boolean | null>(null);

  // before the first paint: the newest lines in view, as in the terminal. The terminal's hidden field lets go of the
  // focus first: the window is for reading (the keyboard goes), and the focus moved out of a text field would draw the
  // keyboard's ring on «закрыть»
  useLayoutEffect(() => {
    const d = ref.current;
    if (document.activeElement instanceof HTMLElement && document.activeElement.matches('textarea, input')) document.activeElement.blur();
    if (d && !d.open) d.showModal();
    const p = pre.current;
    if (p) p.scrollTop = p.scrollHeight;
  }, []);

  return (
    <dialog ref={ref} className="modal term-text" aria-label="Текст терминала" onClose={onClose}>
      <div className="modal-box">
        <div className="modal-head">
          <h2>Текст терминала</h2>
          <span className="spacer" />
          <button className="btn icon ghost" title="Закрыть" aria-label="Закрыть" onClick={() => ref.current?.close()}>
            <IcClose />
          </button>
        </div>
        <div className="term-text-body">
          {text ? (
            <pre ref={pre} className="term-text-pre">
              {text}
            </pre>
          ) : (
            <div className="empty-line">В терминале пока пусто</div>
          )}
        </div>
        {!!text && (
          <div className="modal-foot">
            <span className="hint">
              {copied === true ? 'Скопировано' : copied === false ? 'Не скопировалось — выдели текст пальцем' : `До ${TEXT_LINES} последних строк: выдели пальцем или скопируй всё`}
            </span>
            <button className="btn primary" onClick={() => void copyText(text, pre.current).then(setCopied)}>
              Скопировать всё
            </button>
          </div>
        )}
      </div>
    </dialog>
  );
}
