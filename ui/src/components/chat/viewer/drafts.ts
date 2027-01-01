/**
 * Unsaved edits of a file of the viewer (T-309): kept for the board's life when the viewer closes by any way — ×, Esc, a
 * tap beside, Back on a phone (boot.ts closes every open <dialog> on Back, no `cancel` to refuse) — and given back when
 * the same file is opened again, if it has not changed on the disk since (the same `ETag`). So no close loses edits and
 * no close needs a question.
 */

export interface Draft<T> {
  /** the `ETag` the edits were made over */
  etag: string | null;
  data: T;
}

const drafts = new Map<string, Draft<unknown>>();

/** `key` — the stage's kind and the file's path (`text:C:\a.md`): a text draft never comes back as a sheet's. */
export function keepDraft<T>(key: string, draft: Draft<T> | null): void {
  if (draft) drafts.set(key, draft);
  else drafts.delete(key);
}

/**
 * The edits kept for `key` over this `etag` (taken: no longer kept). A draft over another version of the file is not
 * given (put back as is, it would overwrite the new one) and not dropped either: peekDraft shows it, a save or «Отменить»
 * drops it — the person's edits are never lost without their word.
 */
export function takeDraft<T>(key: string, etag: string | null): T | null {
  const d = drafts.get(key);
  if (!d || d.etag !== etag) return null;
  drafts.delete(key);
  return d.data as T;
}

/** The edits kept for `key` whatever version they were made over, left kept. */
export function peekDraft<T>(key: string): Draft<T> | null {
  return (drafts.get(key) as Draft<T> | undefined) ?? null;
}

/** Whether edits are kept for `key` (the button of the file in the chat could say so). */
export function hasDraft(key: string): boolean {
  return drafts.has(key);
}

/** Whether any file in the viewer currently holds unsaved edits (protects against chunk-triggered reloads). */
export function hasAnyDraft(): boolean {
  return drafts.size > 0;
}
