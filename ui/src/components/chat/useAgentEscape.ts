import { useEffect, useRef } from 'react';
import { MAC } from '../../lib/appwindow';

/** Only the front conversation owns Esc. Its menus and modal windows handle their own keys. */
export function listenAgentEscape(layer: HTMLElement, onBack: () => void, stop?: () => void, mac = MAC) {
  const doc = layer.ownerDocument;
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.cancelBubble) return;
    if (doc.querySelector('dialog[open], .menu:not(.chat-layer)') || layer.querySelector('.chat-layer, .cmp-voice')) return;
    e.preventDefault();
    e.stopPropagation();
    if (stop && !mac) stop();
    else onBack();
  };
  doc.addEventListener('keydown', onKey, { capture: true });
  return () => doc.removeEventListener('keydown', onKey, { capture: true });
}

export function useAgentEscape(onBack: () => void, stop?: () => void, terminal = false) {
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!terminal && layer.current) return listenAgentEscape(layer.current, onBack, stop);
  }, [onBack, stop, terminal]);
  return layer;
}
