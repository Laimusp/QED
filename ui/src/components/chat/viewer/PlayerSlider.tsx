import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type Ref } from 'react';
import { clamp } from './zoom';
import './slider.css';

export function sliderFraction(clientX: number, left: number, width: number): number {
  if (!(width > 0)) return 0;
  return clamp((clientX - left) / width, 0, 1);
}

export function sliderValueFromFraction(fraction: number, min: number, max: number, snap?: number): number {
  if (!(max > min)) return min;
  const raw = min + clamp(fraction, 0, 1) * (max - min);
  if (!snap || !(snap > 0)) return clamp(raw, min, max);
  return clamp(min + Math.round((raw - min) / snap) * snap, min, max);
}

export function sliderPercent(value: number, min: number, max: number): number {
  if (!(max > min) || !Number.isFinite(value)) return 0;
  return clamp(((value - min) / (max - min)) * 100, 0, 100);
}

export function sliderKeyValue(code: string, value: number, min: number, max: number, step: number): number | null {
  if (!(max > min)) return null;
  switch (code) {
    case 'Home':
      return min;
    case 'End':
      return max;
    case 'ArrowLeft':
    case 'ArrowDown':
      return clamp(value - step, min, max);
    case 'ArrowRight':
    case 'ArrowUp':
      return clamp(value + step, min, max);
    default:
      return null;
  }
}

export interface PlayerSliderProps {
  sliderRef?: Ref<HTMLDivElement>;
  className?: string;
  label: string;
  min: number;
  max: number;
  value: number;
  step: number;
  snap?: number;
  disabled?: boolean;
  valueNow?: number;
  valueText?: string;
  formatTooltip?: (value: number) => string;
  onChange: (value: number) => void;
  onDragChange?: (dragging: boolean) => void;
}

export function PlayerSlider({
  sliderRef,
  className,
  label,
  min,
  max,
  value,
  step,
  snap,
  disabled = false,
  valueNow,
  valueText,
  formatTooltip,
  onChange,
  onDragChange,
}: PlayerSliderProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const captureRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState<{ pct: number; text: string }>({ pct: 0, text: '' });
  const dragCb = useRef(onDragChange);
  dragCb.current = onDragChange;

  const endDrag = () => {
    if (captureRef.current === null) return;
    captureRef.current = null;
    setDragging(false);
    dragCb.current?.(false);
  };

  useEffect(() => {
    const cancel = () => endDrag();
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('blur', cancel);
      endDrag();
    };
  }, []);

  const updateAt = (clientX: number, commit: boolean) => {
    const rail = railRef.current;
    if (!rail) return;
    const r = rail.getBoundingClientRect();
    const frac = sliderFraction(clientX, r.left, r.width);
    const next = sliderValueFromFraction(frac, min, max, snap);
    if (formatTooltip) setHover({ pct: frac * 100, text: formatTooltip(next) });
    if (commit) onChange(next);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    captureRef.current = e.pointerId;
    setDragging(true);
    dragCb.current?.(true);
    updateAt(e.clientX, true);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (captureRef.current === e.pointerId) updateAt(e.clientX, true);
    else if (e.pointerType === 'mouse' && formatTooltip) updateAt(e.clientX, false);
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (captureRef.current !== e.pointerId) return;
    updateAt(e.clientX, true);
    endDrag();
  };

  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    if (captureRef.current === e.pointerId) endDrag();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
    const next = sliderKeyValue(e.code, value, min, max, step);
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    onChange(next);
  };

  const pos = sliderPercent(value, min, max);
  const style = {
    '--pos': `${pos}%`,
    ...(formatTooltip ? { '--hover': `${hover.pct}%` } : {}),
  } as CSSProperties;

  return (
    <div
      ref={sliderRef}
      tabIndex={disabled ? -1 : 0}
      role="slider"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={Number.isFinite(max) ? max : min}
      aria-valuenow={valueNow ?? (Number.isFinite(value) ? Number(value.toFixed(2)) : min)}
      aria-valuetext={valueText}
      aria-disabled={disabled || undefined}
      className={`fv-slider slider${className ? ` ${className}` : ''}${dragging ? ' drag' : ''}`}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onKeyDown={onKeyDown}
    >
      <div ref={railRef} className="rail" />
      {formatTooltip && <output aria-hidden="true">{hover.text}</output>}
    </div>
  );
}
