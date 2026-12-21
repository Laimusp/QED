/**
 * Auto-filling profile instructions into the input field of an empty chat (T-321, `ModelProfile.prompt_mode`: `'both'`
 * or `'chat'`). Pure state machine kept outside React so tab switches, view toggles (`<Activity>`) and dock collapses
 * preserve whether the text is still auto-inserted or has been edited by the person (or another device via DraftSync,
 * T-148). Never auto-sends, never touches an already-started chat, and never overwrites manual edits.
 */
import { isIdleAsleep, profileUsesChatPrompt, type ChatItem, type ChatJournalState, type ModelProfile, type SessionInfo } from '@shared/api';

export interface EmptyChatCheck {
  session: Pick<SessionInfo, 'task' | 'parent_session' | 'state' | 'end_reason' | 'last_message' | 'last_ask'>;
  journal: ChatJournalState | 'loading';
  more: boolean;
  items: readonly Pick<ChatItem, 'kind'>[];
  localCount: number;
  inLayer?: boolean;
}

/**
 * True only when the session is definitely an empty chat without a task: snapshot loaded, no items or pending local
 * sends, no prior message metadata, and waiting/starting/limit/idle-asleep.
 */
export function isEmptyChatForProfileDraft(o: EmptyChatCheck): boolean {
  const s = o.session;
  if (s.task || s.parent_session || o.inLayer) return false;
  if (o.journal === 'loading' || o.more) return false;
  if (o.items.length > 0 || o.localCount > 0) return false;
  if (s.last_message || s.last_ask) return false;
  if (s.state === 'starting' || s.state === 'waiting' || s.state === 'limit') return true;
  return isIdleAsleep(s);
}

/**
 * True once the session is known to be started (or a task / subagent): profile switches will never touch its composer
 * field from this point on.
 */
export function isStartedChatForProfileDraft(o: EmptyChatCheck): boolean {
  const s = o.session;
  if (s.task || s.parent_session || o.inLayer) return true;
  if (s.last_message || s.last_ask) return true;
  if (o.localCount > 0) return true;
  if (s.state === 'running' || s.state === 'background') return true;
  if (o.journal !== 'loading' && (o.more || o.items.length > 0)) return true;
  return false;
}

/** Exact instructions text to pre-fill into an empty chat for `profile`; null if the profile does not pre-fill chat. */
export function chatPromptOf(profile: Pick<ModelProfile, 'prompt' | 'prompt_mode'> | null | undefined): string | null {
  return profile && profileUsesChatPrompt(profile) ? profile.prompt : null;
}

export interface ProfileDraftInput {
  sessionId: string;
  emptyChat: boolean;
  startedChat: boolean;
  /** Active profile id (Claude: optimistic `chip.profile`; Codex/Antigravity: `session.profile`); null for plain model. */
  profileId: string | null;
  profile: Pick<ModelProfile, 'id' | 'prompt' | 'prompt_mode'> | null | undefined;
  profilesLoaded: boolean;
  /** True when DraftSync has received the server snapshot, or when offline / disconnected. */
  draftsReady: boolean;
  /** True when the server already holds/sent a synced draft for this session (including `''`). */
  hasRemoteDraft: boolean;
  currentText: string;
}

export type ProfileDraftAction = { kind: 'none' } | { kind: 'set'; text: string };

interface SessionState {
  profileId: string | null;
  /** Exact text currently owned by auto-fill; null once the user (or another device) edited or cleared it. */
  autoText: string | null;
  /** Once started, this session's input field is never touched by profile switches. */
  started: boolean;
  /** Manual edit or explicit remote draft seen on the current profile. */
  touched: boolean;
  /** Last text arrived from another device via DraftSync (helps adopt auto-fill if draft arrives before session.profile). */
  lastRemote: string | null;
}

const NONE: ProfileDraftAction = { kind: 'none' };

export class ProfileDrafts {
  private readonly states = new Map<string, SessionState>();

  /** Reconciles the composer text against the session's active profile; returns `{ kind: 'set', text }` when it must change. */
  reconcile(o: ProfileDraftInput): ProfileDraftAction {
    const existing = this.states.get(o.sessionId);
    if (existing?.started) return NONE;
    if (o.startedChat) {
      this.states.set(o.sessionId, { profileId: o.profileId, autoText: null, started: true, touched: true, lastRemote: null });
      return NONE;
    }
    if (!o.emptyChat) return NONE;
    if (o.profileId !== null && !o.profilesLoaded) return NONE;
    if (!existing && !o.draftsReady) return NONE;

    const nextPrompt = chatPromptOf(o.profile);

    // 1. Initial reconciliation on an empty chat
    if (!existing) {
      if (nextPrompt !== null) {
        if (o.currentText === nextPrompt) {
          // Already holds exact instructions (synced from another board or restored across reload)
          this.states.set(o.sessionId, { profileId: o.profileId, autoText: nextPrompt, started: false, touched: false, lastRemote: null });
          return NONE;
        }
        if (o.currentText === '' && !o.hasRemoteDraft) {
          this.states.set(o.sessionId, { profileId: o.profileId, autoText: nextPrompt, started: false, touched: false, lastRemote: null });
          return { kind: 'set', text: nextPrompt };
        }
        // Another device edited or explicitly cleared the draft, or user already typed here
        this.states.set(o.sessionId, { profileId: o.profileId, autoText: null, started: false, touched: true, lastRemote: null });
        return NONE;
      }
      this.states.set(o.sessionId, {
        profileId: o.profileId,
        autoText: null,
        started: false,
        touched: o.currentText !== '' || o.hasRemoteDraft,
        lastRemote: null,
      });
      return NONE;
    }

    // 2. Profile switched (plain ↔ profile, profile A → profile B)
    if (o.profileId !== existing.profileId) {
      const canReplace = existing.autoText !== null && o.currentText === existing.autoText;
      if (nextPrompt !== null) {
        if (o.currentText === '' || canReplace) {
          existing.profileId = o.profileId;
          existing.autoText = nextPrompt;
          existing.touched = false;
          existing.lastRemote = null;
          if (o.currentText === nextPrompt) return NONE;
          return { kind: 'set', text: nextPrompt };
        }
        if (o.currentText === nextPrompt && (!existing.touched || existing.lastRemote === nextPrompt)) {
          existing.profileId = o.profileId;
          existing.autoText = nextPrompt;
          existing.touched = false;
          existing.lastRemote = null;
          return NONE;
        }
        // Field holds manual text — keep it untouched
        existing.profileId = o.profileId;
        existing.autoText = null;
        existing.touched = true;
        existing.lastRemote = null;
        return NONE;
      }
      // Switched to plain model, background-only profile, or empty-prompt profile
      existing.profileId = o.profileId;
      existing.autoText = null;
      existing.lastRemote = null;
      if (canReplace) {
        existing.touched = false;
        return { kind: 'set', text: '' };
      }
      existing.touched = o.currentText !== '';
      return NONE;
    }

    // 3. Same profile edited in Settings while the empty chat stays open and untouched
    if (!existing.touched && nextPrompt !== existing.autoText) {
      if (existing.autoText !== null && o.currentText !== existing.autoText) {
        existing.autoText = null;
        existing.touched = true;
        return NONE;
      }
      const canReplace = existing.autoText !== null && o.currentText === existing.autoText;
      if (nextPrompt !== null && (o.currentText === '' || canReplace)) {
        existing.autoText = nextPrompt;
        if (o.currentText === nextPrompt) return NONE;
        return { kind: 'set', text: nextPrompt };
      }
      if (nextPrompt === null && canReplace) {
        existing.autoText = null;
        return { kind: 'set', text: '' };
      }
    }

    return NONE;
  }

  /** User typed, pasted, dictated, stashed, or cleared the field manually. */
  userEdited(sessionId: string): void {
    const s = this.states.get(sessionId);
    if (!s) {
      this.states.set(sessionId, { profileId: null, autoText: null, started: false, touched: true, lastRemote: null });
      return;
    }
    s.autoText = null;
    s.touched = true;
    s.lastRemote = null;
  }

  /** Another board updated this session's draft via DraftSync. */
  remoteDraft(sessionId: string, text: string, expectedPrompt: string | null): void {
    const s = this.states.get(sessionId);
    if (!s || s.started) return;
    s.lastRemote = text;
    if (expectedPrompt !== null && text === expectedPrompt && !s.touched) {
      s.autoText = text;
      return;
    }
    s.autoText = null;
    s.touched = true;
  }

  /** Marks a session as already started (e.g., opened with an initial prompt or sent its first message). */
  markStarted(sessionId: string): void {
    const s = this.states.get(sessionId);
    if (s) {
      s.started = true;
      s.autoText = null;
      s.touched = true;
      s.lastRemote = null;
    } else {
      this.states.set(sessionId, { profileId: null, autoText: null, started: true, touched: true, lastRemote: null });
    }
  }

  /** Session closed or forgotten. */
  forget(sessionId: string): void {
    this.states.delete(sessionId);
  }
}

/** Board-wide tracker across all open chat tabs. */
export const profileDrafts = new ProfileDrafts();
