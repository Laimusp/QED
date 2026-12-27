/**
 * Stashed drafts of the chat field (T-285, ui/design/chat-stash.md): Ctrl+S parks what is currently in the composer
 * (text, cursor position, pasted pictures) and clears the field so the person can send a quick side message; once that
 * message goes, the parked draft returns to the field by itself — as in Claude Code. Pressing Ctrl+S on an empty field
 * (or clicking the stashed strip) brings it back without sending.
 *
 * Kept per session outside the React tree so switching tabs, views, or collapsing the dock keeps the stashed draft.
 * Stored as a LIFO stack (up to STASH_MAX) so stashing a second draft never silently overwrites the first.
 */
import { DRAFT_PASTES_CHARS_MAX, type DraftPaste } from '@shared/api';
import { plural, shorten } from '@shared/labels';

/** Maximum stashed entries per session: prevents unbounded memory / blob URL retention. */
export const STASH_MAX = 10;

/** Caret / selection range inside the textarea when the draft was stashed. */
export interface StashedCaret {
  start: number;
  end: number;
}

/** Minimal attachment shape kept in a stashed entry (structurally matches `Shot` in components/Shots.tsx). */
export interface StashedShot {
  readonly id: string;
  readonly file: File;
  readonly url: string;
  readonly kind?: 'image' | 'file';
}

export interface StashedEntry<P = StashedShot> {
  readonly text: string;
  readonly shots: readonly P[];
  readonly pastes?: readonly DraftPaste[];
  readonly caret?: StashedCaret;
}

export interface StashSnapshot<P = StashedShot> {
  readonly entry: StashedEntry<P>;
  readonly count: number;
}

export interface StashKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Ctrl+S in the chat field: uses physical `code` (`KeyS`) so it works identically on Russian («Ctrl+Ы») and English
 * layouts (as lib/dockplace.ts does for Ctrl+Q / Ctrl+W / Ctrl+J); falls back to `key` when `code` is absent.
 * Ignores IME composition and extra modifiers (Shift/Alt/Meta).
 */
export function isStashKey(e: StashKeyEvent): boolean {
  if (e.isComposing || e.keyCode === 229) return false;
  if (!e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false;
  if (e.code) return e.code === 'KeyS';
  return e.key.toLowerCase() === 's';
}

export interface ReloadStashEntry {
  text: string;
  pastes?: DraftPaste[];
  caret?: StashedCaret;
}

export type StashReloadSnapshot = [string, ReloadStashEntry[]][];

const hasContent = <P>(entry: Pick<StashedEntry<P>, 'text' | 'shots' | 'pastes'>): boolean =>
  entry.text.trim() !== '' || entry.shots.length > 0 || (entry.pastes?.length ?? 0) > 0;

function validCaret(v: unknown): StashedCaret | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const c = v as { start?: unknown; end?: unknown };
  if (typeof c.start !== 'number' || typeof c.end !== 'number') return undefined;
  if (!Number.isInteger(c.start) || !Number.isInteger(c.end) || c.start < 0 || c.end < c.start) return undefined;
  return { start: c.start, end: c.end };
}

export class StashStore<P = StashedShot> {
  private readonly stacks = new Map<string, StashedEntry<P>[]>();
  private readonly snapshots = new Map<string, StashSnapshot<P> | null>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(private readonly onDispose?: (entry: StashedEntry<P>) => void) {}

  /** Top stashed entry and stack depth for `session`, referentially stable between changes (`useSyncExternalStore`). */
  peek(session: string): StashSnapshot<P> | null {
    const cached = this.snapshots.get(session);
    if (cached !== undefined) return cached;
    const stack = this.stacks.get(session);
    const snap = stack && stack.length ? { entry: stack[stack.length - 1], count: stack.length } : null;
    this.snapshots.set(session, snap);
    return snap;
  }

  /** Subscribes to stash changes of one session; returns the unsubscribe callback. */
  subscribe(session: string, fn: () => void): () => void {
    let set = this.listeners.get(session);
    if (!set) this.listeners.set(session, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.listeners.get(session) === set) this.listeners.delete(session);
    };
  }

  /** Parks a non-empty draft on top of `session`'s stash. Returns false if nothing to stash. */
  push(session: string, entry: StashedEntry<P>): boolean {
    if (!hasContent(entry)) return false;
    let stack = this.stacks.get(session);
    if (!stack) this.stacks.set(session, (stack = []));
    stack.push({
      text: entry.text,
      shots: [...entry.shots],
      ...(entry.pastes?.length ? { pastes: entry.pastes.map((p) => ({ ...p })) } : {}),
      ...(entry.caret ? { caret: entry.caret } : {}),
    });
    while (stack.length > STASH_MAX) {
      const oldest = stack.shift();
      if (oldest) this.onDispose?.(oldest);
    }
    this.changed(session);
    return true;
  }

  /** Removes and returns the topmost stashed entry for `session`, or undefined if empty. */
  pop(session: string): StashedEntry<P> | undefined {
    const stack = this.stacks.get(session);
    if (!stack?.length) return undefined;
    const top = stack.pop();
    if (!stack.length) this.stacks.delete(session);
    this.changed(session);
    return top;
  }

  /**
   * Restores the topmost stashed entry and, if `current` has content, parks `current` in its place so clicking the
   * stashed strip never drops what is currently typed in the field.
   */
  swap(session: string, current: StashedEntry<P>): StashedEntry<P> | undefined {
    const stack = this.stacks.get(session);
    if (!stack?.length) return undefined;
    const top = stack.pop()!;
    if (hasContent(current)) {
      stack.push({
        text: current.text,
        shots: [...current.shots],
        ...(current.pastes?.length ? { pastes: current.pastes.map((p) => ({ ...p })) } : {}),
        ...(current.caret ? { caret: current.caret } : {}),
      });
      while (stack.length > STASH_MAX) {
        const oldest = stack.shift();
        if (oldest) this.onDispose?.(oldest);
      }
    } else if (!stack.length) {
      this.stacks.delete(session);
    }
    this.changed(session);
    return top;
  }

  /** Discards the topmost stashed entry for `session`, disposing its attachments. */
  drop(session: string): void {
    const gone = this.pop(session);
    if (gone) this.onDispose?.(gone);
  }

  /** Drops every stashed entry for a closed/removed session and disposes its attachments. */
  forget(session: string): void {
    const stack = this.stacks.get(session);
    if (!stack) return;
    this.stacks.delete(session);
    for (const item of stack) this.onDispose?.(item);
    this.changed(session);
  }

  /** Session ids that currently hold at least one stashed draft. */
  sessions(): string[] {
    return [...this.stacks.keys()];
  }

  /** True if any session (optionally limited to `live`) holds stashed pictures or oversized pastes that cannot survive reload. */
  hasShots(live?: ReadonlySet<string>): boolean {
    for (const [id, stack] of this.stacks) {
      if (live && !live.has(id)) continue;
      if (
        stack.some(
          (item) =>
            item.shots.length > 0 ||
            (item.pastes?.reduce((n, p) => n + p.text.length, 0) ?? 0) > DRAFT_PASTES_CHARS_MAX,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /** Text-and-pastes snapshot for automatic board reloads (boardreload.ts, T-245, T-406). */
  forReload(): StashReloadSnapshot {
    const out: StashReloadSnapshot = [];
    for (const [id, stack] of this.stacks) {
      const items: ReloadStashEntry[] = [];
      for (const item of stack) {
        if (!item.text.trim()) continue;
        const pastes = item.pastes?.length ? item.pastes.map((p) => ({ ...p })) : undefined;
        items.push({
          text: item.text,
          ...(pastes ? { pastes } : {}),
          ...(item.caret ? { caret: item.caret } : {}),
        });
      }
      if (items.length) out.push([id, items]);
    }
    return out;
  }

  /** Restores stashed texts (and pastes) saved before an automatic board reload without overwriting newer entries. */
  restore(snapshot: unknown): void {
    if (!Array.isArray(snapshot)) return;
    for (const row of snapshot) {
      if (!Array.isArray(row) || row.length !== 2) continue;
      const [id, rawItems] = row;
      if (typeof id !== 'string' || !id || !Array.isArray(rawItems) || this.stacks.has(id)) continue;
      const items: StashedEntry<P>[] = [];
      for (const raw of rawItems) {
        if (!raw || typeof raw !== 'object') continue;
        const text = (raw as { text?: unknown }).text;
        if (typeof text !== 'string' || !text.trim()) continue;
        const caret = validCaret((raw as { caret?: unknown }).caret);
        const rawPastes = (raw as { pastes?: unknown }).pastes;
        const pastes = Array.isArray(rawPastes)
          ? rawPastes.filter(
              (p): p is DraftPaste =>
                !!p &&
                typeof p === 'object' &&
                typeof (p as DraftPaste).id === 'string' &&
                typeof (p as DraftPaste).index === 'number' &&
                typeof (p as DraftPaste).token === 'string' &&
                typeof (p as DraftPaste).name === 'string' &&
                typeof (p as DraftPaste).text === 'string' &&
                text.includes((p as DraftPaste).token),
            )
          : [];
        items.push({ text, shots: [], ...(pastes.length ? { pastes } : {}), ...(caret ? { caret } : {}) });
      }
      if (!items.length) continue;
      this.stacks.set(id, items.slice(-STASH_MAX));
      this.changed(id);
    }
  }

  private changed(session: string): void {
    this.snapshots.delete(session);
    for (const fn of this.listeners.get(session) ?? []) fn();
  }
}

/** Label, single-line preview and tooltip for the stashed strip over the chat field. */
export function stashPreview<P>(snap: StashSnapshot<P>, hasFieldContent = false): { label: string; preview: string; title: string } {
  const { entry, count } = snap;
  const label = count > 1 ? `Отложено · ${count}` : 'Отложено';
  const one = entry.text.replace(/\s+/g, ' ').trim();
  const total = entry.shots.length;
  let attach = '';
  if (total > 0) {
    const fileCount = entry.shots.filter((s) => (s as { kind?: string }).kind === 'file').length;
    const imgCount = total - fileCount;
    if (fileCount === 0) attach = `${imgCount} ${plural(imgCount, ['картинка', 'картинки', 'картинок'])}`;
    else if (imgCount === 0) attach = `${fileCount} ${plural(fileCount, ['файл', 'файла', 'файлов'])}`;
    else attach = `${total} ${plural(total, ['вложение', 'вложения', 'вложений'])}`;
  }
  const pasteCount = entry.pastes?.length ?? 0;
  const pasteMeta = pasteCount ? `${pasteCount} ${plural(pasteCount, ['текстовый файл', 'текстовых файла', 'текстовых файлов'])}` : '';
  const meta = [attach, pasteMeta].filter(Boolean).join(' · ');
  const preview = one && meta ? `${one} · ${meta}` : one || meta;
  const action = hasFieldContent ? 'Поменять с текстом в поле' : 'Вернуть в поле (Ctrl+S)';
  const clip = one ? shorten(one, 300) : meta;
  const title = clip ? `${action}\n${clip}` : action;
  return { label, preview, title };
}

function revokeShotUrls(entry: StashedEntry<StashedShot>): void {
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  for (const s of entry.shots) if (s.url) URL.revokeObjectURL(s.url);
}

/** The board's stashed drafts across all sessions. */
export const stashes = new StashStore<StashedShot>(revokeShotUrls);
