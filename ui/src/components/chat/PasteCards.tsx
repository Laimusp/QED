/**
 * Attached long-paste TXT cards in the chat composer and optimistic local bubbles (T-406, ui/design/chat-long-paste.md):
 * - Each card in the composer is two-way linked to its indivisible `[Файл N]` placeholder in the textarea: clicking «×»
 *   removes both the card and its placeholder without dropping focus; clicking the card opens a clean modal text preview.
 * - `LocalPasteCards` renders the same compact cards inside an in-flight/failed `LocalBubble` before the journal echoes.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ChatPasteInput, DraftPaste } from '@shared/api';
import { IcChevronLeft, IcChevronRight, IcClose, IcFile } from '../../icons2';
import { utf8Bytes } from '../../chat/pastes';
import { fileSizeWords, nameParts } from './fileview';

interface PreviewPaste {
  readonly key: string;
  readonly title: string;
  readonly name: string;
  readonly text: string;
  readonly size: number;
}

function charsWords(n: number): string {
  return `${n.toLocaleString('ru-RU')} симв.`;
}

function PastePreviewDialog({
  items,
  index,
  touch,
  onIndex,
  onClose,
}: {
  items: readonly PreviewPaste[];
  index: number;
  touch: boolean;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const many = items.length > 1;
  const item = items[Math.max(0, Math.min(index, items.length - 1))];
  const go = (step: number) => onIndex((index + step + items.length) % items.length);

  useLayoutEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    d?.focus();
  }, []);

  if (!item) return null;
  return (
    <dialog
      ref={ref}
      className={`pic-view file-view fv-f-text fv-doc-mode${touch ? ' touch' : ''}`}
      tabIndex={-1}
      aria-label={many ? `${item.name}, ${index + 1} из ${items.length}` : item.name}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains('pv-stage')) ref.current?.close();
      }}
    >
      <div className="pv-head">
        <span className="fv-name" title={`${item.title} · ${item.name}`}>
          {item.name}
        </span>
        <span className="pv-count">
          {charsWords(item.text.length)} · {fileSizeWords(item.size)}
        </span>
        {many && (
          <span className="pv-count">
            {index + 1} / {items.length}
          </span>
        )}
        <span className="spacer" />
        {many && (
          <>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(-1)} aria-label="Предыдущий файл">
              <IcChevronLeft />
            </button>
            <button type="button" className="btn icon ghost pv-btn" onClick={() => go(1)} aria-label="Следующий файл">
              <IcChevronRight />
            </button>
          </>
        )}
        <button type="button" className="btn icon ghost pv-btn" onClick={() => ref.current?.close()} title="Закрыть (Esc)" aria-label="Закрыть">
          <IcClose />
        </button>
      </div>
      <div className="pv-stage">
        <div className="cmp-paste-viewer">
          <pre className="cmp-paste-pre">{item.text}</pre>
        </div>
      </div>
    </dialog>
  );
}

/**
 * Attached pasted TXT cards above the chat textarea (T-406): clicking opens a full-text preview; «×» removes both the
 * card and its `[Файл N]` placeholder in the field.
 */
export function PasteCards({
  pastes,
  onDrop,
  touch = false,
}: {
  pastes: readonly DraftPaste[];
  onDrop: (id: string) => void;
  touch?: boolean;
}) {
  const [shown, setShown] = useState<number | null>(null);
  const previewItems: PreviewPaste[] = pastes.map((p) => ({
    key: p.id,
    title: p.token,
    name: p.name,
    text: p.text,
    size: utf8Bytes(p.text),
  }));
  useEffect(() => {
    if (shown !== null && pastes.length === 0) setShown(null);
    else if (shown !== null && shown >= pastes.length) setShown(pastes.length - 1);
  }, [shown, pastes.length]);

  if (!pastes.length) return null;
  return (
    <div className={`cmp-pastes${touch ? ' touch' : ''}`} aria-label="Прикреплённые текстовые файлы">
      {pastes.map((p, i) => {
        const size = utf8Bytes(p.text);
        return (
          <div key={p.id} className="cmp-paste">
            <button
              type="button"
              className="cmp-paste-open"
              title={`${p.token} · ${p.name} · ${charsWords(p.text.length)} · ${fileSizeWords(size)} — открыть`}
              aria-label={`Открыть ${p.token} (${p.name})`}
              onClick={() => setShown(i)}
            >
              <span className="cmp-paste-face">
                <IcFile size={18} />
              </span>
              <span className="cmp-paste-text">
                <span className="cmp-paste-title">
                  <span className="cmp-paste-tok">{p.token}</span>
                  <span className="cmp-paste-ext">.txt</span>
                </span>
                <span className="cmp-paste-meta">
                  {charsWords(p.text.length)} · {fileSizeWords(size)}
                </span>
              </span>
            </button>
            <button
              type="button"
              className="cmp-shot-x"
              title={`Убрать ${p.token}`}
              aria-label={`Убрать ${p.token}`}
              // Keep textarea focus and mobile keyboard open.
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                onDrop(p.id);
              }}
            >
              <span>
                <IcClose size={16} />
              </span>
            </button>
          </div>
        );
      })}
      {shown !== null &&
        previewItems.length > 0 &&
        createPortal(
          <PastePreviewDialog items={previewItems} index={shown} touch={touch} onIndex={setShown} onClose={() => setShown(null)} />,
          document.body,
        )}
    </div>
  );
}

/**
 * Optimistic pasted TXT cards shown inside `LocalBubble` while a message is in flight or failed (T-406): matches the
 * settled `.cf` card look and opens the same text preview modal on click.
 */
export function LocalPasteCards({ pastes, touch = false }: { pastes: readonly ChatPasteInput[]; touch?: boolean }) {
  const [shown, setShown] = useState<number | null>(null);
  const previewItems: PreviewPaste[] = pastes.map((p, i) => ({
    key: `${p.token}:${i}`,
    title: p.token,
    name: p.name,
    text: p.text,
    size: utf8Bytes(p.text),
  }));
  if (!pastes.length) return null;
  return (
    <div className="cu-files">
      <div className="cf-row">
        {pastes.map((p, i) => {
          const { stem, ext } = nameParts(p.name);
          const size = utf8Bytes(p.text);
          return (
            <button
              key={`${p.token}:${i}`}
              type="button"
              className="cf"
              title={`${p.name} — открыть`}
              onClick={() => setShown(i)}
            >
              <span className="cf-face k-file">
                <IcFile size={20} />
              </span>
              <span className="cf-text">
                <span className="cf-name">
                  <span className="cf-stem">{stem}</span>
                  {ext && <span className="cf-ext">{ext}</span>}
                </span>
                <span className="cf-meta">Текст · {fileSizeWords(size)}</span>
              </span>
            </button>
          );
        })}
      </div>
      {shown !== null &&
        previewItems.length > 0 &&
        createPortal(
          <PastePreviewDialog items={previewItems} index={shown} touch={touch} onIndex={setShown} onClose={() => setShown(null)} />,
          document.body,
        )}
    </div>
  );
}
