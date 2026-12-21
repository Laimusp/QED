/**
 * The model the person picked in the chat's menu (T-152), shown on the field's chip at once — before the server has
 * started Claude Code anew on it (a profile, or a plain model in a chat with no word yet: a new launch, a second or a
 * few). Picks of one session go one at a time: a pick made while another is on its way waits, and only the last one goes —
 * so quick picks in a row end on the last, never on «Claude Code этой сессии уже перезапускается».
 *
 * A plain model has no field in the session (`SessionInfo` names only a profile), and the chat learns the model from
 * the next answer: until an answer names one, the chip keeps the plain model a launch (or `/model`) put the session on.
 */
import { useSyncExternalStore } from 'react';

/** What was picked: a profile (a provider's model too), or a plain model of Claude Code (`profile: null`). */
export interface ModelPick {
  profile: string | null;
  model?: string;
}

/** What the chip names: the session's profile, else its model. */
export interface PickShown {
  profile: string | undefined;
  model: string | undefined;
}

/** Changes the session to the pick; true — taken (a refusal is a notice of its own). */
export type PickRun = (pick: ModelPick) => Promise<boolean>;

export class ModelPicks {
  /** the last pick of each session not taken yet, with what sends it */
  private readonly wants = new Map<string, { pick: ModelPick; run: PickRun }>();
  /** sessions whose pick is on its way */
  private readonly going = new Set<string>();
  /** a plain model the session was put on, and the model of the last answer then: shown while no newer answer names one */
  private readonly plains = new Map<string, { model: string; was: string | undefined }>();
  private readonly subs = new Set<() => void>();
  private ver = 0;

  readonly subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  readonly version = (): number => this.ver;

  /**
   * The person picked: the chip names it at once; it goes when the one on its way is over. `answered` — the model of
   * the chat's last answer now (the plain model is shown until a newer one).
   */
  pick(session: string, pick: ModelPick, run: PickRun, answered: string | undefined): Promise<void> {
    this.wants.set(session, { pick, run });
    this.notify();
    return this.going.has(session) ? Promise.resolve() : this.drain(session, answered);
  }

  /** `/model <model>` went into the session itself: the chip names it until an answer names the model. */
  plain(session: string, model: string, answered: string | undefined): void {
    this.plains.set(session, { model, was: answered });
    this.notify();
  }

  /** What the chip names now; `profile`, `model` — the session's own (its profile, the model of the last answer). */
  shown(session: string, profile: string | undefined, model: string | undefined): PickShown {
    const want = this.wants.get(session)?.pick;
    if (want) return want.profile ? { profile: want.profile, model: undefined } : { profile: undefined, model: want.model ?? model };
    const plain = this.plains.get(session);
    if (plain && !profile && model === plain.was) return { profile: undefined, model: plain.model };
    return { profile, model };
  }

  private async drain(session: string, answered: string | undefined): Promise<void> {
    this.going.add(session);
    try {
      for (;;) {
        const want = this.wants.get(session);
        if (!want) return;
        const ok = await want.run(want.pick).catch(() => false);
        // a newer pick came meanwhile: it goes now, from what this one left
        if (this.wants.get(session) !== want) continue;
        this.wants.delete(session);
        if (ok && !want.pick.profile && want.pick.model) this.plains.set(session, { model: want.pick.model, was: answered });
        else if (ok) this.plains.delete(session);
        this.notify();
        return;
      }
    } finally {
      this.going.delete(session);
    }
  }

  private notify(): void {
    this.ver++;
    for (const fn of this.subs) fn();
  }
}

/** The board's picks, one per page. */
export const modelPicks = new ModelPicks();

/** The chip's names for `session`: re-rendered when a pick is made or taken. */
export function usePickShown(session: string, profile: string | undefined, model: string | undefined): PickShown {
  useSyncExternalStore(modelPicks.subscribe, modelPicks.version, modelPicks.version);
  return modelPicks.shown(session, profile, model);
}
