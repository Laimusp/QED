/**
 * Atomic long-paste placeholder controller for the chat composer (T-406, ui/design/chat-long-paste.md):
 * - Turns long text pastes (> threshold) into TXT attachments with compact inline placeholders (`[Файл 1]`, `[Файл 2]`, …)
 *   right at the caret.
 * - Keeps every placeholder indivisible across desktop keyboard navigation/deletion, mouse clicks, Shift selection,
 *   Ctrl+Z undo re-linking, and mobile soft keyboards (Android GBoard/Samsung IME & iOS Safari via diff-based edit
 *   reconciliation).
 * - Enforces a strict two-way link: deleting the last `[Файл N]` in text unlinks the file card, and clicking «×» on
 *   the file card removes every `[Файл N]` from text.
 */
import { CHAT_PASTES_BYTES_MAX, CHAT_PASTES_MAX, CHAT_PASTE_BYTES_MAX, type DraftPaste } from '@shared/api';

export type SelectionDir = 'forward' | 'backward' | 'none';

export interface TokenSpan {
  readonly start: number;
  readonly end: number;
  readonly paste: DraftPaste;
}

const MB = 1024 * 1024;
let pasteSeq = 0;

export function nextPasteId(): string {
  return `paste:${++pasteSeq}`;
}

export function pasteToken(index: number): string {
  return `[Файл ${index}]`;
}

export function pasteFileName(index: number): string {
  return `файл-${index}.txt`;
}

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8Bytes(text: string): number {
  return encoder ? encoder.encode(text).byteLength : text.length * 2;
}

/** Finds every occurrence of attached paste tokens in `text`, sorted by start offset. */
export function findTokenSpans(text: string, pastes: readonly DraftPaste[]): TokenSpan[] {
  if (!text || !pastes.length) return [];
  const spans: TokenSpan[] = [];
  for (const paste of pastes) {
    const tok = paste.token;
    if (!tok) continue;
    let from = 0;
    for (;;) {
      const at = text.indexOf(tok, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + tok.length, paste });
      from = at + tok.length;
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  // Filter any overlapping spans (defensive; distinct `[Файл N]` tokens never overlap).
  const out: TokenSpan[] = [];
  let lastEnd = 0;
  for (const s of spans) {
    if (s.start < lastEnd) continue;
    out.push(s);
    lastEnd = s.end;
  }
  return out;
}

/** Picks the next 1-based number whose `[Файл N]` does not collide with existing pastes or literal text. */
export function nextPasteIndex(text: string, pastes: readonly DraftPaste[]): number {
  let n = pastes.reduce((m, p) => Math.max(m, p.index), 0) + 1;
  while (text.includes(pasteToken(n)) || pastes.some((p) => p.index === n)) n++;
  return n;
}

/** Keeps only pastes whose placeholder still appears in `text`. */
export function pruneOrphanPastes(
  text: string,
  pastes: readonly DraftPaste[],
): { kept: DraftPaste[]; removed: DraftPaste[] } {
  if (!pastes.length) return { kept: [], removed: [] };
  const kept: DraftPaste[] = [];
  const removed: DraftPaste[] = [];
  for (const p of pastes) {
    if (text.includes(p.token)) kept.push(p);
    else removed.push(p);
  }
  return { kept, removed };
}

/** Expands a `[start, end]` range outward so it never splits any token span. */
function expandRangeOutward(spans: readonly TokenSpan[], start: number, end: number): { start: number; end: number } {
  let s = Math.min(start, end);
  let e = Math.max(start, end);
  for (const span of spans) {
    if (span.start < s && s < span.end) s = span.start;
    if (span.start < e && e < span.end) e = span.end;
  }
  return { start: s, end: e };
}

export type AddPasteResult =
  | { ok: true; text: string; pastes: DraftPaste[]; caret: number; added: DraftPaste; removed: DraftPaste[] }
  | { ok: false; why: string };

/**
 * Inserts a long pasted text as a new TXT attachment and indivisible `[Файл N]` token at `[selStart, selEnd]`.
 * Any existing token overlapped by the current selection is cleanly replaced and unlinked.
 */
export function addLongPaste(
  text: string,
  selStart: number,
  selEnd: number,
  pastes: readonly DraftPaste[],
  pastedText: string,
  makeId: () => string = nextPasteId,
): AddPasteResult {
  const bytes = utf8Bytes(pastedText);
  if (bytes > CHAT_PASTE_BYTES_MAX) {
    return { ok: false, why: `Текстовый файл больше ${Math.round(CHAT_PASTE_BYTES_MAX / MB)} МБ — вставлено обычным текстом` };
  }
  const spans = findTokenSpans(text, pastes);
  const clampedStart = Math.max(0, Math.min(selStart, text.length));
  const clampedEnd = Math.max(clampedStart, Math.min(selEnd, text.length));
  const { start, end } = expandRangeOutward(spans, clampedStart, clampedEnd);
  const withoutSel = text.slice(0, start) + text.slice(end);
  const { kept, removed } = pruneOrphanPastes(withoutSel, pastes);

  if (kept.length >= CHAT_PASTES_MAX) {
    return { ok: false, why: `В одном сообщении — до ${CHAT_PASTES_MAX} текстовых файлов` };
  }
  const existingBytes = kept.reduce((n, p) => n + utf8Bytes(p.text), 0);
  if (existingBytes + bytes > CHAT_PASTES_BYTES_MAX) {
    return { ok: false, why: `Текстовые файлы одного сообщения — до ${Math.round(CHAT_PASTES_BYTES_MAX / MB)} МБ вместе` };
  }

  const index = nextPasteIndex(withoutSel, kept);
  const token = pasteToken(index);
  const added: DraftPaste = {
    id: makeId(),
    index,
    token,
    name: pasteFileName(index),
    text: pastedText,
  };
  const nextText = text.slice(0, start) + token + text.slice(end);
  return {
    ok: true,
    text: nextText,
    pastes: [...kept, added],
    caret: start + token.length,
    added,
    removed,
  };
}

/** Removes a paste attachment by `id` (clicking «×» on its card) and removes every occurrence of its placeholder from `text`. */
export function removePasteById(
  text: string,
  pastes: readonly DraftPaste[],
  id: string,
  caretStart?: number,
  caretEnd?: number,
): { text: string; pastes: DraftPaste[]; removed: DraftPaste | null; caret?: { start: number; end: number } } {
  const target = pastes.find((p) => p.id === id) ?? null;
  if (!target) return { text, pastes: [...pastes], removed: null };
  const nextPastes = pastes.filter((p) => p.id !== id);
  const tok = target.token;
  if (!tok || !text.includes(tok)) {
    return { text, pastes: nextPastes, removed: target };
  }
  let out = '';
  let from = 0;
  let cs = caretStart;
  let ce = caretEnd;
  let removedBeforeStart = 0;
  let removedBeforeEnd = 0;
  for (;;) {
    const at = text.indexOf(tok, from);
    if (at < 0) break;
    out += text.slice(from, at);
    const tokEnd = at + tok.length;
    if (cs !== undefined) {
      if (tokEnd <= cs) removedBeforeStart += tok.length;
      else if (at < cs) removedBeforeStart += cs - at;
    }
    if (ce !== undefined) {
      if (tokEnd <= ce) removedBeforeEnd += tok.length;
      else if (at < ce) removedBeforeEnd += ce - at;
    }
    from = tokEnd;
  }
  out += text.slice(from);
  const caret =
    cs !== undefined && ce !== undefined
      ? {
          start: Math.max(0, Math.min(cs - removedBeforeStart, out.length)),
          end: Math.max(0, Math.min(ce - removedBeforeEnd, out.length)),
        }
      : undefined;
  return { text: out, pastes: nextPastes, removed: target, ...(caret ? { caret } : {}) };
}

/**
 * Snaps a caret or selection so it never sits strictly inside a `[Файл N]` placeholder:
 * - Collapsed caret inside a token snaps out in the movement direction (or nearest edge on click/vertical arrow).
 * - Non-collapsed range overlapping a token expands outward to cover the whole token.
 */
export function snapSelection(
  text: string,
  pastes: readonly DraftPaste[],
  start: number,
  end: number,
  direction: SelectionDir = 'none',
  prevStart?: number,
  prevEnd?: number,
): { start: number; end: number; direction: SelectionDir; changed: boolean } {
  if (!pastes.length) return { start, end, direction, changed: false };
  const spans = findTokenSpans(text, pastes);
  if (!spans.length) return { start, end, direction, changed: false };
  if (start === end) {
    for (const span of spans) {
      if (span.start < start && start < span.end) {
        let next: number;
        if (prevStart !== undefined && prevStart === prevEnd) {
          if (prevStart >= span.end) next = span.start;
          else if (prevStart <= span.start) next = span.end;
          else next = start - span.start < span.end - start ? span.start : span.end;
        } else {
          next = start - span.start < span.end - start ? span.start : span.end;
        }
        return { start: next, end: next, direction: 'none', changed: next !== start };
      }
    }
    return { start, end, direction, changed: false };
  }
  const expanded = expandRangeOutward(spans, start, end);
  return {
    start: expanded.start,
    end: expanded.end,
    direction,
    changed: expanded.start !== start || expanded.end !== end,
  };
}

export type TokenKeyAction =
  | { kind: 'move'; start: number; end: number; direction: SelectionDir }
  | { kind: 'edit'; text: string; pastes: DraftPaste[]; caret: number; removed: DraftPaste[] };

/**
 * Handles ArrowLeft, ArrowRight, Backspace and Delete atomically over `[Файл N]` tokens on desktop keyboards.
 * Returns null when the key does not touch a token and the browser's default action should proceed.
 */
export function handleTokenKeyDown(
  text: string,
  pastes: readonly DraftPaste[],
  selStart: number,
  selEnd: number,
  direction: SelectionDir,
  key: string,
  mods: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
): TokenKeyAction | null {
  if (!pastes.length) return null;
  const spans = findTokenSpans(text, pastes);
  if (!spans.length) return null;
  const collapsed = selStart === selEnd;

  // Arrow navigation (no Ctrl/Alt/Meta so OS word/line shortcuts fall through to selection snapping).
  if ((key === 'ArrowLeft' || key === 'ArrowRight') && !mods.ctrl && !mods.alt && !mods.meta) {
    if (!mods.shift) {
      if (collapsed) {
        if (key === 'ArrowLeft') {
          const hit = spans.find((s) => selStart > s.start && selStart <= s.end);
          if (hit) return { kind: 'move', start: hit.start, end: hit.start, direction: 'none' };
        } else {
          const hit = spans.find((s) => selStart >= s.start && selStart < s.end);
          if (hit) return { kind: 'move', start: hit.end, end: hit.end, direction: 'none' };
        }
      }
      return null;
    }
    // Shift + Arrow: extend/contract active focus edge atomically across tokens.
    const anchor = direction === 'backward' ? selEnd : selStart;
    const focus = direction === 'backward' ? selStart : selEnd;
    let nextFocus: number | null = null;
    if (key === 'ArrowLeft') {
      const hit = spans.find((s) => focus > s.start && focus <= s.end);
      if (hit) nextFocus = hit.start;
    } else {
      const hit = spans.find((s) => focus >= s.start && focus < s.end);
      if (hit) nextFocus = hit.end;
    }
    if (nextFocus !== null) {
      const start = Math.min(anchor, nextFocus);
      const end = Math.max(anchor, nextFocus);
      const dir: SelectionDir = nextFocus < anchor ? 'backward' : nextFocus > anchor ? 'forward' : 'none';
      return { kind: 'move', start, end, direction: dir };
    }
    return null;
  }

  // Atomic Backspace / Delete
  if ((key === 'Backspace' || key === 'Delete') && !mods.alt && !mods.meta) {
    if (!collapsed) {
      const touched = spans.some((s) => selStart < s.end && selEnd > s.start);
      if (!touched) return null;
      const { start, end } = expandRangeOutward(spans, selStart, selEnd);
      const nextText = text.slice(0, start) + text.slice(end);
      const { kept, removed } = pruneOrphanPastes(nextText, pastes);
      return { kind: 'edit', text: nextText, pastes: kept, caret: start, removed };
    }
    if (key === 'Backspace') {
      const hit = spans.find((s) => selStart > s.start && selStart <= s.end);
      if (!hit) return null;
      const nextText = text.slice(0, hit.start) + text.slice(hit.end);
      const { kept, removed } = pruneOrphanPastes(nextText, pastes);
      return { kind: 'edit', text: nextText, pastes: kept, caret: hit.start, removed };
    }
    const hit = spans.find((s) => selStart >= s.start && selStart < s.end);
    if (!hit) return null;
    const nextText = text.slice(0, hit.start) + text.slice(hit.end);
    const { kept, removed } = pruneOrphanPastes(nextText, pastes);
    return { kind: 'edit', text: nextText, pastes: kept, caret: hit.start, removed };
  }

  return null;
}

/** Computes a single contiguous edit `[editStart, prevEditEnd) → inserted` transforming `prev` into `next`. */
function diffEdit(
  prev: string,
  next: string,
  nextCaret?: number,
): { editStart: number; prevEditEnd: number; inserted: string } {
  const maxPrefix = Math.min(prev.length, next.length);
  // Bias prefix stop to `nextCaret` when available so repeated-character deletes land on the exact deleted token.
  const prefixLimit = nextCaret !== undefined ? Math.min(maxPrefix, Math.max(0, nextCaret)) : maxPrefix;
  let start = 0;
  while (start < prefixLimit && prev[start] === next[start]) start++;
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (prevEnd > start && nextEnd > start && prev[prevEnd - 1] === next[nextEnd - 1]) {
    prevEnd--;
    nextEnd--;
  }
  // If `nextCaret` stopped the prefix early and the remaining edit still has matching leading chars, advance cleanly.
  if (nextCaret === undefined) {
    // Already maximal prefix/suffix.
  } else if (prevEnd === start && nextEnd === start) {
    // Identical strings.
  }
  return { editStart: start, prevEditEnd: prevEnd, inserted: next.slice(start, nextEnd) };
}

export interface ReconcileEditOptions {
  longPasteEnabled?: boolean;
  threshold?: number;
  inputType?: string;
  makeId?: () => string;
}

export interface ReconcileEditResult {
  text: string;
  pastes: DraftPaste[];
  removed: DraftPaste[];
  restored: DraftPaste[];
  caret?: number;
  autoConverted?: DraftPaste;
  why?: string;
}

/**
 * Reconciles any `<textarea onChange>` mutation (desktop typing, Cut, Undo/Redo, Android GBoard Backspace/IME/clipboard
 * chip, iOS Safari) with indivisible `[Файл N]` tokens:
 * - Partial deletion or replacement touching a token deletes the entire token cleanly and unlinks its file.
 * - Pure IME insertion strictly inside a token is pushed outside the token so it stays intact.
 * - Unexpectedly large non-undo insertions (> threshold, e.g. Android GBoard clipboard pill) convert into a TXT file.
 * - Ctrl+Z restoring a previously removed `[Файл N]` automatically re-links the attachment from `undoPool`.
 */
export function reconcileTextEdit(
  prevText: string,
  nextText: string,
  prevPastes: readonly DraftPaste[],
  undoPool: readonly DraftPaste[] = [],
  nextCaret?: number,
  opts: ReconcileEditOptions = {},
): ReconcileEditResult {
  const { editStart, prevEditEnd, inserted } = diffEdit(prevText, nextText, nextCaret);
  let text = nextText;
  let caret: number | undefined;
  let workingPastes: DraftPaste[] = [...prevPastes];

  if (prevPastes.length && prevText !== nextText) {
    const spans = findTokenSpans(prevText, prevPastes);
    if (editStart === prevEditEnd && inserted.length > 0) {
      // Pure insertion: if it landed strictly inside a token, push it outside the token.
      const inside = spans.find((s) => s.start < editStart && editStart < s.end);
      if (inside) {
        const after = editStart - inside.start >= (inside.end - inside.start) / 2;
        const pos = after ? inside.end : inside.start;
        text = prevText.slice(0, pos) + inserted + prevText.slice(pos);
        caret = pos + inserted.length;
      }
    } else if (prevEditEnd > editStart) {
      // Deletion or replacement: expand outward to include any touched token whole.
      const touched = spans.filter((s) => editStart < s.end && prevEditEnd > s.start);
      if (touched.length > 0) {
        const delStart = Math.min(editStart, touched[0]!.start);
        const delEnd = Math.max(prevEditEnd, touched[touched.length - 1]!.end);
        if (delStart !== editStart || delEnd !== prevEditEnd) {
          text = prevText.slice(0, delStart) + inserted + prevText.slice(delEnd);
          caret = delStart + inserted.length;
        }
      }
    }
  }

  // Fallback for mobile keyboards (e.g. Android GBoard clipboard strip) that insert long text without firing `paste`.
  const isUndoRedo = opts.inputType === 'historyUndo' || opts.inputType === 'historyRedo';
  let autoConverted: DraftPaste | undefined;
  let why: string | undefined;
  if (
    opts.longPasteEnabled &&
    !isUndoRedo &&
    inserted.length > (opts.threshold ?? 1024)
  ) {
    // Replace the inserted block in `text` with a `[Файл N]` placeholder.
    const insertAt = caret !== undefined ? caret - inserted.length : editStart;
    if (insertAt >= 0 && text.slice(insertAt, insertAt + inserted.length) === inserted) {
      const baseText = text.slice(0, insertAt) + text.slice(insertAt + inserted.length);
      const basePruned = pruneOrphanPastes(baseText, workingPastes);
      const addedRes = addLongPaste(baseText, insertAt, insertAt, basePruned.kept, inserted, opts.makeId);
      if (addedRes.ok) {
        text = addedRes.text;
        workingPastes = addedRes.pastes;
        caret = addedRes.caret;
        autoConverted = addedRes.added;
      } else {
        why = addedRes.why;
      }
    }
  }

  // Reconcile kept vs removed pastes against the resulting text.
  const { kept, removed } = pruneOrphanPastes(text, workingPastes);
  const restored: DraftPaste[] = [];
  if (undoPool.length) {
    for (let i = undoPool.length - 1; i >= 0; i--) {
      const cand = undoPool[i]!;
      if (kept.some((p) => p.token === cand.token)) continue;
      if (text.includes(cand.token) && kept.length < CHAT_PASTES_MAX) {
        kept.push(cand);
        restored.push(cand);
      }
    }
  }

  return {
    text,
    pastes: kept,
    removed,
    restored,
    ...(caret !== undefined ? { caret } : {}),
    ...(autoConverted ? { autoConverted } : {}),
    ...(why ? { why } : {}),
  };
}

/**
 * Merges a put-back / returned / rewound message and its paste attachments before the current composer draft without
 * token collisions: any incoming `[Файл N]` already used in the current draft is transparently renumbered.
 */
export function mergePutBackWithPastes(
  incomingText: string,
  incomingPastes: readonly DraftPaste[],
  currentText: string,
  currentPastes: readonly DraftPaste[],
  makeId: () => string = nextPasteId,
): { text: string; pastes: DraftPaste[] } {
  const hasCur = currentText.trim() !== '';
  const hasIn = incomingText.trim() !== '';
  if (!hasIn && !incomingPastes.length) return { text: currentText, pastes: [...currentPastes] };
  if (!hasCur && !currentPastes.length) {
    const { kept } = pruneOrphanPastes(incomingText, incomingPastes);
    return { text: incomingText, pastes: kept };
  }
  if (hasCur && hasIn && incomingText.trim() === currentText.trim() && !incomingPastes.length) {
    return { text: currentText, pastes: [...currentPastes] };
  }

  // Remap colliding tokens in `incomingText` / `incomingPastes`.
  const mergedPastes: DraftPaste[] = [...currentPastes];
  const tokenMap = new Map<string, string>();
  const combinedPreview = `${incomingText}\n\n${currentText}`;
  for (const p of incomingPastes) {
    if (!incomingText.includes(p.token)) continue;
    const collides = mergedPastes.some((c) => c.token === p.token) || currentText.includes(p.token);
    if (!collides) {
      mergedPastes.push(p);
      continue;
    }
    const idx = nextPasteIndex(combinedPreview, mergedPastes);
    const nextTok = pasteToken(idx);
    tokenMap.set(p.token, nextTok);
    mergedPastes.push({
      id: makeId(),
      index: idx,
      token: nextTok,
      name: pasteFileName(idx),
      text: p.text,
    });
  }
  let remappedIncoming = incomingText;
  if (tokenMap.size) {
    const sorted = [...tokenMap.keys()].sort((a, b) => b.length - a.length);
    const re = new RegExp(sorted.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    remappedIncoming = incomingText.replace(re, (m) => tokenMap.get(m) ?? m);
  }
  const mergedText = hasCur && hasIn ? `${remappedIncoming}\n\n${currentText}` : hasIn ? remappedIncoming : currentText;
  const { kept } = pruneOrphanPastes(mergedText, mergedPastes);
  return { text: mergedText, pastes: kept };
}

/** Reconciles an incoming remote `draft_sync` update with local pastes (backward compatible with text-only peers). */
export function reconcileRemoteDraft(
  text: string,
  remotePastes: readonly DraftPaste[] | undefined,
  localPastes: readonly DraftPaste[],
): DraftPaste[] {
  if (remotePastes !== undefined) {
    return pruneOrphanPastes(text, remotePastes).kept;
  }
  return pruneOrphanPastes(text, localPastes).kept;
}
