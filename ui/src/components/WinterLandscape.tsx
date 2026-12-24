/**
 * Canvas winter landscape backdrop for Board, Sessions and Settings previews (T-379, ui/design/winter.md).
 * Tracks the real container size via ResizeObserver (no stretching) and crossfades on scene change when motion is on.
 */
import { memo, useEffect, useLayoutEffect, useRef } from 'react';
import {
  REDUCED_MOTION_QUERY,
  useWinterActive,
  useWinterScene,
  winterSceneIndex,
  type WinterSceneId,
} from '../lib/winter';
import { renderBoardScene, renderSessionsScene } from '../lib/winterArt';

export type WinterLandscapeMode = 'board' | 'sessions' | 'preview';

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function canCrossfade(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.dataset.wnmotion === 'off') return false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches) return false;
  return true;
}

function clearLeaving(parent: Element | null): void {
  if (!parent) return;
  for (const el of parent.querySelectorAll(':scope > .wn-leaving')) el.remove();
}

function spawnCrossfade(canvas: HTMLCanvasElement): void {
  if (!canCrossfade() || !canvas.clientWidth || !canvas.width) return;
  const prev = document.createElement('canvas');
  const out = prev.getContext('2d');
  if (!out) return;
  prev.className = 'wn-land wn-leaving';
  prev.setAttribute('aria-hidden', 'true');
  prev.width = canvas.width;
  prev.height = canvas.height;
  out.drawImage(canvas, 0, 0);
  const prior = canvas.parentElement?.querySelector<HTMLCanvasElement>(':scope > .wn-leaving');
  if (prior) {
    const opacity = Number(getComputedStyle(prior).opacity);
    if (Number.isFinite(opacity) && opacity > 0) {
      out.globalAlpha = opacity;
      out.drawImage(prior, 0, 0);
    }
    prior.remove();
  }
  canvas.after(prev);
  if (typeof prev.animate === 'function') {
    const anim = prev.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 480,
      easing: 'cubic-bezier(.36,.06,.25,1)',
    });
    const cleanup = () => prev.remove();
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
  } else {
    prev.remove();
  }
}

interface WinterCanvasProps {
  mode: WinterLandscapeMode;
  scene: WinterSceneId;
  crossfade: boolean;
  className?: string;
}

const WinterCanvas = memo(function WinterCanvas({ mode, scene, crossfade, className }: WinterCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lastSig = useRef('');
  const lastScene = useRef<WinterSceneId | null>(null);
  const rafRef = useRef(0);
  const sceneRef = useRef(scene);
  const modeRef = useRef(mode);
  const crossfadeRef = useRef(crossfade);
  sceneRef.current = scene;
  modeRef.current = mode;
  crossfadeRef.current = crossfade;

  const paintRef = useRef<(allowFade: boolean) => void>(() => {});
  paintRef.current = (allowFade: boolean) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const curMode = modeRef.current;
    const curScene = sceneRef.current;
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const ih = curMode === 'board' && typeof window !== 'undefined' ? window.innerHeight : 0;
    const sig = `${curMode}/${curScene}/${w}/${h}/${ih}/${dpr}`;
    if (sig === lastSig.current) return;
    const sceneChanged = lastScene.current !== null && lastScene.current !== curScene;
    if (allowFade && crossfadeRef.current && sceneChanged) {
      spawnCrossfade(canvas);
    } else if (!sceneChanged) {
      clearLeaving(canvas.parentElement);
    }
    const idx = winterSceneIndex(curScene);
    if (curMode === 'sessions') {
      renderSessionsScene(canvas, idx);
    } else {
      renderBoardScene(canvas, idx, curMode === 'preview');
    }
    lastSig.current = sig;
    lastScene.current = curScene;
  };

  useIsoLayoutEffect(() => {
    paintRef.current(true);
  }, [scene, mode]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    const scheduleResize = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        paintRef.current(false);
      });
    };
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(scheduleResize);
      observer.observe(canvas);
    }
    window.addEventListener('resize', scheduleResize);
    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      observer?.disconnect();
      window.removeEventListener('resize', scheduleResize);
      clearLeaving(parent);
    };
  }, []);

  return <canvas ref={canvasRef} className={className ? `wn-land ${className}` : 'wn-land'} aria-hidden="true" />;
});

export function WinterLandscape({ mode = 'board' }: { mode?: WinterLandscapeMode }) {
  const active = useWinterActive('wood');
  const scene = useWinterScene();
  if (!active) return null;
  return <WinterCanvas mode={mode} scene={scene} crossfade />;
}

export const WinterSceneThumb = memo(function WinterSceneThumb({ scene }: { scene: WinterSceneId }) {
  return <WinterCanvas mode="preview" scene={scene} crossfade={false} className="wn-thumb" />;
});
