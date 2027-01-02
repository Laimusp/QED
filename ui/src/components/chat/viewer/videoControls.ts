import { useEffect, useRef, type PointerEvent } from 'react';

interface SafariVideo extends HTMLVideoElement {
  webkitEnterFullscreen?(): void;
  webkitPresentationMode?: string;
  webkitSupportsPresentationMode?(mode: string): boolean;
  webkitSetPresentationMode?(mode: string): void;
}

export function canFloat(v: SafariVideo): boolean {
  return !!(
    (document.pictureInPictureEnabled && typeof v.requestPictureInPicture === 'function' && !v.disablePictureInPicture) ||
    (v.webkitSetPresentationMode && (v.webkitSupportsPresentationMode?.('picture-in-picture') ?? true))
  );
}

export async function floating(v: SafariVideo) {
  if (document.pictureInPictureElement === v) await document.exitPictureInPicture();
  else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture();
  else if (v.webkitSetPresentationMode) v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
  else throw new Error();
}

export async function fullScreen(v: SafariVideo, box: HTMLElement, iphone: boolean) {
  if (document.fullscreenElement) return document.exitFullscreen();
  if (iphone && v.webkitEnterFullscreen) return v.webkitEnterFullscreen();
  if (box.requestFullscreen) {
    try {
      return await box.requestFullscreen();
    } catch {
      /* iOS may only support native video */
    }
  }
  if (v.webkitEnterFullscreen) return v.webkitEnterFullscreen();
  throw new Error();
}

/** One pending edge tap. A swipe, a cancelled pointer or focus loss must also end a temporary speed-up. */
export function useVideoGestures(
  toggle: () => void,
  reveal: () => void,
  skip: (dir: -1 | 1) => void,
  hold: (on: boolean) => void,
  centerTap: () => void = reveal,
) {
  const pointer = useRef<{ id: number; x: number; y: number; held: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const tap = useRef<{ side: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const cancel = () => {
    const p = pointer.current;
    if (p) {
      clearTimeout(p.timer);
      if (p.held) hold(false);
      pointer.current = null;
    }
  };
  useEffect(() => {
    const reset = () => {
      cancel();
      if (tap.current) clearTimeout(tap.current.timer);
      tap.current = null;
    };
    window.addEventListener('blur', reset);
    return () => {
      window.removeEventListener('blur', reset);
      reset();
    };
  }, []);
  return {
    onPointerDown(e: PointerEvent<HTMLVideoElement>) {
      if (!e.isPrimary || e.button !== 0) return cancel();
      e.currentTarget.setPointerCapture(e.pointerId);
      pointer.current = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        held: false,
        timer: setTimeout(() => {
          if (pointer.current) {
            pointer.current.held = true;
            hold(true);
          }
        }, 400),
      };
    },
    onPointerMove(e: PointerEvent<HTMLVideoElement>) {
      const p = pointer.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 16) cancel();
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onPointerUp(e: PointerEvent<HTMLVideoElement>) {
      const p = pointer.current;
      if (!p || p.id !== e.pointerId) return;
      cancel();
      if (p.held) return;
      if (e.pointerType === 'mouse') return toggle();
      const bounds = e.currentTarget.getBoundingClientRect();
      const x = (e.clientX - bounds.left) / bounds.width;
      const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
      if (tap.current) {
        clearTimeout(tap.current.timer);
        const same = tap.current.side === side;
        tap.current = null;
        if (side && same) return skip(side);
      }
      if (!side) return centerTap();
      tap.current = {
        side,
        timer: setTimeout(() => {
          tap.current = null;
          reveal();
        }, 280),
      };
    },
  };
}
