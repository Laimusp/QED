/**
 * The drafts of the chat field (T-148, SPEC §«HTTP/WS API» «Черновики поля чата»; `BoardSettings.draft_sync`): the text
 * a board typed in a session's field and did not send, kept in memory by session so every board shows the same one.
 * Off — nothing is kept and nothing is taken; switched off — every draft is forgotten. An emptied draft ('' — sent or
 * wiped) is kept too: a board that was offline with the old text gets '' on connect and empties its field instead of
 * keeping a message that already went. A server restart forgets them all — each board still has its own text.
 * At most DRAFTS_MAX sessions: a new one pushes out the draft changed longest ago.
 */
import { DRAFTS_MAX, DRAFT_PASTES_CHARS_MAX, DRAFT_TEXT_MAX, type DraftPaste } from '../shared/api.js';

function samePastes(a: readonly DraftPaste[] | undefined, b: readonly DraftPaste[]): boolean {
  const lenA = a?.length ?? 0;
  if (lenA !== b.length) return false;
  if (!lenA) return true;
  for (let i = 0; i < lenA; i++) {
    const x = a![i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.index !== y.index || x.token !== y.token || x.name !== y.name || x.text !== y.text) return false;
  }
  return true;
}

export class DraftStore {
  /** by session, oldest change first (a change moves the session to the end) */
  private readonly texts = new Map<string, string>();
  /** optional pasted TXT attachments synced alongside a session's draft text (T-406) */
  private readonly pastes = new Map<string, DraftPaste[]>();

  constructor(
    private on: boolean,
    private readonly max: number = DRAFTS_MAX,
  ) {}

  get enabled(): boolean {
    return this.on;
  }

  /** Switches the sync; true when it changed. Off forgets every draft. */
  setEnabled(on: boolean): boolean {
    if (on === this.on) return false;
    this.on = on;
    if (!on) {
      this.texts.clear();
      this.pastes.clear();
    }
    return true;
  }

  /** The draft of `session` now; true when it changed (off, too long or the same text+pastes — false). */
  set(session: string, text: string, pastes: readonly DraftPaste[] = []): boolean {
    if (!this.on || text.length > DRAFT_TEXT_MAX) return false;
    const totalChars = text.length + pastes.reduce((n, p) => n + p.text.length, 0);
    if (totalChars > DRAFT_PASTES_CHARS_MAX) return false;
    const had = this.texts.get(session);
    const hadPastes = this.pastes.get(session);
    if (had === text && samePastes(hadPastes, pastes)) return false;
    // '' never seen before is kept and told too: a board may hold text the server forgot (it restarted)
    this.texts.delete(session);
    this.texts.set(session, text);
    if (pastes.length) this.pastes.set(session, pastes.map((p) => ({ ...p })));
    else this.pastes.delete(session);
    while (this.texts.size > this.max) {
      const oldest = this.texts.keys().next().value;
      if (oldest === undefined) break;
      this.texts.delete(oldest);
      this.pastes.delete(oldest);
    }
    return true;
  }

  /** The session is gone: its draft too. */
  forget(session: string): void {
    this.texts.delete(session);
    this.pastes.delete(session);
  }

  /** What a board gets on connect and when the setting is switched (WS `drafts`). */
  snapshot(): { on: boolean; drafts: Record<string, string>; draftPastes?: Record<string, DraftPaste[]> } {
    if (!this.on) return { on: false, drafts: {} };
    const out: { on: boolean; drafts: Record<string, string>; draftPastes?: Record<string, DraftPaste[]> } = {
      on: true,
      drafts: Object.fromEntries(this.texts),
    };
    if (this.pastes.size) {
      const map: Record<string, DraftPaste[]> = {};
      for (const [k, v] of this.pastes) map[k] = v.map((p) => ({ ...p }));
      out.draftPastes = map;
    }
    return out;
  }
}
