/**
 * Interactive drag-and-drop photo overlay covering the session chat (T-322, ui/design/chat.md §«Картинки в поле»).
 * Always stays non-interactive (`pointer-events: none`) so hovering children never flickers `dragleave`, and retains
 * the last non-idle copy while fading back to `idle` so exit transitions stay smooth without text disappearing early.
 */
import { useLayoutEffect, useRef } from 'react';
import { IcAttach, IcCheck, IcImage, IcNoticeError, IcWarning } from '../../icons2';
import type { ChatDropOverlayState } from '../../lib/chatdrop';

const icons = {
  ready: IcImage,
  partial: IcImage,
  invalid: IcNoticeError,
  limit: IcWarning,
  blocked: IcWarning,
};

export function ChatDropOverlay({ state }: { state: ChatDropOverlayState }) {
  const shown = useRef(state);
  useLayoutEffect(() => {
    if (state.phase !== 'idle') shown.current = state;
  }, [state]);

  const active = state.phase !== 'idle';
  const view = active ? state : shown.current;
  // The confirmation also has status 'ready' and overComposer set. Keep its check and colour through the fade.
  const confirmed = view.phase === 'dropped';
  const imagesOnly = view.imageCount > 0 && view.fileCount === 0 && view.totalCount === view.imageCount;
  const Icon = confirmed ? IcCheck : view.status === 'ready' || view.status === 'partial' ? (imagesOnly ? IcImage : IcAttach) : icons[view.status];
  const accepts = !confirmed && (view.status === 'ready' || view.status === 'partial');
  const near = accepts && view.overComposer;
  const stack = accepts && Math.min(view.totalCount || view.imageCount, view.remaining) > 1;

  return (
    <div
      className={`chat-drop${active ? ' on' : ''}${near ? ' near' : ''}`}
      data-phase={state.phase}
      data-status={view.status}
      aria-hidden={!active}
      role="status"
      aria-atomic="true"
    >
      <div className={`chat-drop-frame${confirmed ? ' confirmed' : ''}`}>
        <div className="chat-drop-card">
          <div className={`chat-drop-icon${stack ? ' stack' : ''}`} aria-hidden="true">
            <Icon size={32} />
          </div>
          <div className="chat-drop-copy">
            <div className="chat-drop-title">{view.title}</div>
            {view.subtitle && <div className="chat-drop-sub">{view.subtitle}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
