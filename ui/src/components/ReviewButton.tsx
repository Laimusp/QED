/**
 * Task panel split button `[ Ревью | ⌄ ]` and one-off model chooser popover (T-395).
 *
 * - LKM on «Ревью»: launches enabled default models immediately if at least one is enabled and all enabled defaults
 *   are available; otherwise opens the chooser popover.
 * - Arrow click, right-click (desktop), ~420 ms long-press (touch/phone), or Shift+F10 opens the chooser popover.
 * - Popover contains ONLY the 3 model checkboxes and «Начать ревью» (no «Настройки» link, no «После работы» toggle —
 *   immediate vs post-work queueing is handled automatically by the server).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { HELPER_IDS, type HelperId, type HelperInfo, type SessionReviewState } from '@shared/api';
import { REVIEW_LABEL } from '@shared/labels';
import { loadHelpers } from '../helpers';
import { IcChevronDown, IcClose, IcHarness, IcReview, IcStop } from '../icons2';
import {
  REVIEW_AGENT_LABEL,
  canQuickReview,
  helperNames,
  reviewAbout,
  reviewAgentIssue,
  reviewAgentSummary,
} from '../lib/helpers';
import { PHONE_QUERY } from '../lib/mobile';
import { loadAgyModels, loadCodexModels, loadModels } from '../settings';
import { useStore } from '../store';
import { useMedia } from './useMedia';

const LONG_PRESS_MS = 420;
const MOVE_SLOP_PX = 10;
const CLICK_SUPPRESS_MS = 500;

export interface ReviewButtonProps {
  taskId: string;
  analysis: boolean;
  who: string;
  live: boolean;
  review?: SessionReviewState;
  disabled?: boolean;
  onStart: (agents?: HelperId[]) => void;
  onStop: () => void;
}

function placePopover(dialog: HTMLDialogElement, anchor: HTMLElement): void {
  const gap = 8;
  const pad = 12;
  const rect = anchor.getBoundingClientRect();
  const dw = dialog.offsetWidth || 352;
  const dh = dialog.offsetHeight || 260;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = rect.left;
  if (left + dw > vw - pad) left = rect.right - dw;
  left = Math.max(pad, Math.min(left, vw - dw - pad));

  let top = rect.top - dh - gap;
  if (top < pad) top = rect.bottom + gap;
  top = Math.max(pad, Math.min(top, vh - dh - pad));

  dialog.style.left = `${Math.round(left)}px`;
  dialog.style.top = `${Math.round(top)}px`;
}

export function ReviewButton({ analysis, who, live, review, disabled = false, onStart, onStop }: ReviewButtonProps) {
  const helpers = useStore((s) => s.helpers);
  const helperLimits = useStore((s) => s.helperLimits);
  const claudeLimits = useStore((s) => s.limits);
  const claudeModels = useStore((s) => s.models?.models ?? null);
  const codexModels = useStore((s) => s.codexModels?.models ?? null);
  const agyList = useStore((s) => s.agyModels);
  const phone = useMedia(PHONE_QUERY);

  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Set<HelperId>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());

  const anchorRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntilRef = useRef(0);

  const clearLongPress = useCallback(() => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    pressStartRef.current = null;
  }, []);

  useEffect(() => clearLongPress, [clearLongPress]);

  const byId = new Map((helpers ?? []).map((h) => [h.id, h]));
  const ordered = HELPER_IDS.map((id) => byId.get(id)).filter((h): h is HelperInfo => !!h);

  const issueOf = useCallback(
    (h: HelperInfo, at: number) =>
      reviewAgentIssue(h, helperLimits?.helpers.find((l) => l.id === h.id), claudeLimits, at),
    [helperLimits, claudeLimits],
  );

  const openPopover = useCallback(() => {
    const at = Date.now();
    setNow(at);
    const initial = new Set<HelperId>();
    for (const id of HELPER_IDS) {
      const h = helpers?.find((x) => x.id === id);
      if (h?.enabled && !issueOf(h, at)) initial.add(id);
    }
    setPicked(initial);
    setOpen(true);
    void loadHelpers(true);
    void loadModels();
    void loadCodexModels();
    if (helpers?.some((h) => h.id === 'antigravity' && h.state !== 'missing')) void loadAgyModels();
  }, [helpers, issueOf]);

  const closePopover = useCallback(() => {
    setOpen(false);
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
      }
      if (anchorRef.current) placePopover(dialog, anchorRef.current);
      const reposition = () => {
        if (dialog.open && anchorRef.current) placePopover(dialog, anchorRef.current);
      };
      window.addEventListener('resize', reposition);
      window.addEventListener('scroll', reposition, true);
      return () => {
        window.removeEventListener('resize', reposition);
        window.removeEventListener('scroll', reposition, true);
      };
    }
    if (dialog.open) {
      if (typeof dialog.close === 'function') dialog.close();
      else dialog.removeAttribute('open');
    }
  }, [open, helpers]);

  if (review?.state === 'running') {
    return (
      <button
        key="stop-review"
        type="button"
        className="btn lg rv-stop"
        disabled={disabled}
        onClick={onStop}
        title="Остановить ревью: субагенты остановятся"
      >
        <IcStop size={16} /> Остановить
      </button>
    );
  }

  if (review?.state === 'queued') {
    return (
      <button
        key="cancel-review"
        type="button"
        className="btn lg review-btn"
        disabled={disabled}
        onClick={onStop}
        title="Отменить запланированное ревью"
      >
        <IcClose size={16} /> Отменить
      </button>
    );
  }

  if (!helpers) return null;

  const quick = canQuickReview(helpers, helperLimits, claudeLimits, now);
  const quickTitle = quick.ok
    ? `${reviewAbout(quick.defaults, analysis)}${live ? ` · пока ${who} работает, встанет в очередь` : ''} · ПКМ — выбрать модели`
    : 'Выбрать модели для ревью';

  const onQuickClick = () => {
    if (Date.now() < suppressClickUntilRef.current) return;
    const at = Date.now();
    setNow(at);
    const check = canQuickReview(helpers, helperLimits, claudeLimits, at);
    if (check.ok) onStart();
    else openPopover();
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    openPopover();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
      e.preventDefault();
      openPopover();
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' || e.button !== 0) return;
    clearLongPress();
    pressStartRef.current = { x: e.clientX, y: e.clientY };
    pressTimerRef.current = setTimeout(() => {
      pressTimerRef.current = null;
      pressStartRef.current = null;
      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
      openPopover();
    }, LONG_PRESS_MS);
  };

  const onPointerMove = (e: PointerEvent) => {
    const start = pressStartRef.current;
    if (!start) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > MOVE_SLOP_PX) clearLongPress();
  };

  const selected = ordered
    .filter((h) => !issueOf(h, now) && picked.has(h.id))
    .map((h) => h.id);

  const togglePick = (id: HelperId, checked: boolean) => {
    setPicked((cur) => {
      const next = new Set(cur);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const submitOneOff = () => {
    if (!selected.length) return;
    closePopover();
    onStart(selected);
  };

  return (
    <>
      <div className="rv-launch" ref={anchorRef}>
        <button
          key="review"
          type="button"
          className="rv-quick"
          disabled={disabled}
          onClick={onQuickClick}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={clearLongPress}
          onPointerCancel={clearLongPress}
          title={quickTitle}
        >
          <IcReview size={16} /> {REVIEW_LABEL}
        </button>
        <button
          type="button"
          className="rv-choose"
          disabled={disabled}
          aria-label="Выбрать модели для ревью"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={openPopover}
          onContextMenu={onContextMenu}
          title="Выбрать модели на один раз"
        >
          <IcChevronDown size={16} />
        </button>
      </div>

      <dialog
        ref={dialogRef}
        className={`rv-pop${phone ? ' phone' : ''}`}
        aria-label="Выбор моделей для ревью"
        onCancel={(e) => {
          e.preventDefault();
          closePopover();
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) closePopover();
        }}
      >
        <div className="rv-pop-head">
          <h3>{REVIEW_LABEL}</h3>
          <button type="button" className="btn icon ghost" aria-label="Закрыть" onClick={closePopover}>
            <IcClose size={18} />
          </button>
        </div>

        <div className="rv-pop-list">
          {ordered.map((h) => {
            const issue = issueOf(h, now);
            const blocked = !!issue;
            const summary = reviewAgentSummary(h, {
              claudeModels,
              codexModels,
              agyModels: agyList?.models.length ? agyList.models : null,
              agyDefault: agyList?.default,
            });
            const sub = [summary.model, summary.effort].filter(Boolean).join(' · ');
            return (
              <label key={h.id} className={`rv-item${blocked ? ' blocked' : ''}`}>
                <input
                  type="checkbox"
                  disabled={blocked}
                  checked={!blocked && picked.has(h.id)}
                  onChange={(e) => togglePick(h.id, e.currentTarget.checked)}
                />
                <span className="rv-item-text">
                  <span className="rv-item-name">
                    <IcHarness agent={h.id} size={16} />
                    <span>{REVIEW_AGENT_LABEL[h.id]}</span>
                  </span>
                  <small className={blocked ? 'rv-warn' : undefined}>{blocked ? issue : sub}</small>
                </span>
              </label>
            );
          })}
        </div>

        <div className="rv-pop-foot">
          <button
            type="button"
            className="btn primary"
            disabled={selected.length === 0 || disabled}
            onClick={submitOneOff}
          >
            Начать ревью
          </button>
        </div>
      </dialog>
    </>
  );
}

/** Compact one-line status below task panel buttons while a live review is queued or running. */
export function reviewStatusText(review: SessionReviewState, who: string): string {
  const names = helperNames(review.agents);
  if (review.state === 'queued') {
    return `После работы ${who} · ${names}`;
  }
  return `Ревью идёт · ${names}`;
}
