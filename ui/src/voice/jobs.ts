/**
 * The recognitions of the voice input by field (T-166, ui/design/voice.md §«Распознавание в фоне»): a recording stopped
 * by ■ or ↑ — or by its field going away — is a job here, outside the field's component. Switching the session's tab or
 * the chat's view no longer drops it: the words go to the field on screen with the same key (`attach`), or, with none,
 * to where that field keeps its text (`keep`: the chat's draft). A field without `keep` (a new task, the provider's
 * form) takes its recognition with it (`forget`): its text goes with it anyway.
 *
 * A hidden page (another browser tab, another app on a phone) does not stop the request — but a phone freezes the page
 * and drops its connections. So once the page is in sight again, a request that went while it was hidden is asked anew
 * with the same id (the server joins the recognition going or answers from its memory, OpenRouter hears it once), and a
 * connection broken while the page was hidden is tried again, up to REASK_MAX times, instead of «сервер недоступен».
 *
 * No DOM and no fetch here: the board wires them in (chat/Voice.tsx), the tests pass their own.
 */

/** Where the words go: into the field (■), or into the field and sent at once (↑). */
export type VoiceThen = 'field' | 'send';

export interface VoiceProblem {
  text: string;
  /** the recording is kept: «Повторить» sends it again */
  retry: boolean;
  /** what to do is in the settings: «Открыть настройки» */
  settings: boolean;
}

/** What a field shows of its key: the recognition going (where its words go), why the last one gave no words. */
export interface VoiceSlot {
  busy: VoiceThen | null;
  problem: VoiceProblem | null;
}

/** The field on screen takes the words. */
export type OnWords = (words: string, then: VoiceThen) => void;

export interface VoiceJobsDeps {
  /** the request: a refusal throws an error with the HTTP `status`; a broken connection — status 0 or none */
  transcribe(audio: Blob, signal: AbortSignal, id: string): Promise<{ text: string }>;
  /** the recording → WAV (never throws: what it cannot decode goes as it is) */
  toWav(audio: Blob): Promise<Blob>;
  /** the page is hidden now */
  hidden(): boolean;
  /** `fn` on each change of the page's visibility */
  onVisibility(fn: () => void): void;
  wait(ms: number): Promise<void>;
  newId(): string;
}

/** A connection broken while the page was hidden is tried again this many times… */
export const REASK_MAX = 3;
/** …after this pause times the try (the phone's network wakes up with the page). */
export const REASK_PAUSE_MS = 1000;

export const NOT_HEARD = 'Слов не расслышал → скажи ещё раз, ближе к микрофону';

interface Job {
  /** the recording's name for the server: asked again with it, the server does not recognize it twice */
  id: string;
  then: VoiceThen;
  keep: ((words: string) => void) | undefined;
  /** the request going: aborted by «отмена», or to ask anew once the page is back */
  attempt: AbortController | null;
  /** the page was hidden while this request went: asked anew once it is back */
  hidden: boolean;
  /** the page was hidden since the recording ended: a broken connection is tried again (the phone's network wakes up) */
  away: boolean;
  /** waits for the page to come back before a try */
  shown: (() => void) | null;
}

interface Slot {
  view: VoiceSlot;
  job: Job | null;
  /** the last recording that did not go: «Повторить» sends it, with its id */
  kept: { audio: Blob; then: VoiceThen; id: string } | null;
  /** the fields on screen with this key, the newest last: it takes the words */
  fields: OnWords[];
  listeners: Set<() => void>;
}

const IDLE: VoiceSlot = { busy: null, problem: null };

const sentence = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

export type VoiceJobs = ReturnType<typeof createVoiceJobs>;

export function createVoiceJobs(d: VoiceJobsDeps) {
  const slots = new Map<string, Slot>();
  let watching = false;

  const slotOf = (key: string): Slot => {
    let s = slots.get(key);
    if (!s) slots.set(key, (s = { view: IDLE, job: null, kept: null, fields: [], listeners: new Set() }));
    return s;
  };
  /** nothing to show and nobody looking: the slot goes */
  const tidy = (key: string, s: Slot) => {
    if (!s.job && !s.kept && !s.view.problem && !s.fields.length && !s.listeners.size && slots.get(key) === s) slots.delete(key);
  };
  const show = (key: string, s: Slot, problem: VoiceProblem | null) => {
    const busy = s.job?.then ?? null;
    if (busy !== s.view.busy || problem !== s.view.problem) {
      s.view = busy || problem ? { busy, problem } : IDLE;
      for (const l of [...s.listeners]) l();
    }
    tidy(key, s);
  };
  const halt = (j: Job) => {
    j.attempt?.abort();
    j.attempt = null;
    const shown = j.shown;
    j.shown = null;
    shown?.();
  };

  const onVisibility = () => {
    const hidden = d.hidden();
    for (const s of slots.values()) {
      const j = s.job;
      if (!j) continue;
      if (hidden) {
        j.hidden = true;
        j.away = true;
        continue;
      }
      if (j.shown) {
        const go = j.shown;
        j.shown = null;
        go();
      } else if (j.attempt && j.hidden) j.attempt.abort();
    }
  };

  const words = (key: string, s: Slot, j: Job, text: string) => {
    s.job = null;
    if (!text) {
      show(key, s, { text: NOT_HEARD, retry: false, settings: false });
      return;
    }
    show(key, s, null);
    const field = s.fields[s.fields.length - 1];
    if (field) field(text, j.then);
    else j.keep?.(text);
  };

  const run = async (key: string, s: Slot, j: Job, audio: Promise<Blob> | Blob) => {
    let body: Blob;
    try {
      const raw = await audio;
      if (s.job !== j) return;
      body = raw.type === 'audio/wav' ? raw : await d.toWav(raw);
    } catch (e) {
      if (s.job !== j) return;
      s.job = null;
      show(key, s, { text: (e as Error).message, retry: false, settings: false });
      return;
    }
    if (s.job !== j) return;
    s.kept = { audio: body, then: j.then, id: j.id };
    let tries = 0;
    for (;;) {
      const attempt = new AbortController();
      j.attempt = attempt;
      j.hidden = d.hidden();
      try {
        const { text } = await d.transcribe(body, attempt.signal, j.id);
        if (s.job !== j) return;
        s.kept = null;
        words(key, s, j, text.trim());
        return;
      } catch (e) {
        if (s.job !== j) return;
        j.attempt = null;
        // the page came back while the request went: asked anew, the server answers the same id once
        if (attempt.signal.aborted) continue;
        const raw = (e as { status?: unknown }).status;
        const status = typeof raw === 'number' ? raw : 0;
        if (status === 0 && (j.away || d.hidden()) && tries < REASK_MAX) {
          tries++;
          if (d.hidden()) await new Promise<void>((r) => (j.shown = r));
          if (s.job !== j) return;
          await d.wait(REASK_PAUSE_MS * tries);
          if (s.job !== j) return;
          continue;
        }
        s.job = null;
        // 409 — no key or it is refused: the settings; 413/415 — this recording will not go however often it is sent
        show(key, s, { text: sentence((e as Error).message), retry: status !== 409 && status !== 413 && status !== 415, settings: status === 409 });
        return;
      }
    }
  };

  const go = (key: string, s: Slot, audio: Promise<Blob> | Blob, then: VoiceThen, id: string, keep: ((words: string) => void) | undefined) => {
    if (s.job) halt(s.job);
    const j: Job = { id, then, keep, attempt: null, hidden: d.hidden(), away: d.hidden(), shown: null };
    s.job = j;
    if (!watching) {
      watching = true;
      d.onVisibility(onVisibility);
    }
    show(key, s, null);
    void run(key, s, j, audio);
  };

  return {
    blocksReload(): boolean {
      return [...slots.values()].some((slot) => slot.job !== null || !!(slot.kept && slot.view.problem?.retry));
    },
    /** What the field with this key shows; the same object until it changes. */
    slot(key: string): VoiceSlot {
      return slots.get(key)?.view ?? IDLE;
    },
    subscribe(key: string, fn: () => void): () => void {
      const s = slotOf(key);
      s.listeners.add(fn);
      return () => {
        s.listeners.delete(fn);
        tidy(key, s);
      };
    },
    /** The field is on screen: the words of its key come to it, not to `keep`. */
    attach(key: string, field: OnWords): () => void {
      const s = slotOf(key);
      s.fields.push(field);
      return () => {
        const i = s.fields.lastIndexOf(field);
        if (i >= 0) s.fields.splice(i, 1);
        tidy(key, s);
      };
    },
    /** A recording ended (■, ↑, or its field went away): recognize it; `keep` — where its words go with no field. */
    begin(key: string, audio: Promise<Blob> | Blob, then: VoiceThen, keep?: (words: string) => void): void {
      const s = slotOf(key);
      s.kept = null;
      go(key, s, audio, then, d.newId(), keep);
    },
    /** «Повторить»: the kept recording again, under its id (the server may have its words already). */
    retry(key: string, keep?: (words: string) => void): void {
      const s = slots.get(key);
      const k = s?.kept;
      if (!s || !k || s.job) return;
      go(key, s, k.audio, k.then, k.id, keep);
    },
    /** × or Esc: the recognition is dropped, and its recording with it. */
    cancel(key: string): void {
      const s = slots.get(key);
      if (!s?.job) return;
      halt(s.job);
      s.job = null;
      s.kept = null;
      show(key, s, s.view.problem);
    },
    /** Why the microphone gave no recording (the field's own trouble). */
    fail(key: string, problem: VoiceProblem): void {
      const s = slotOf(key);
      show(key, s, problem);
    },
    /** A new recording starts, or the line is put away: no reason shown, no recording kept. */
    clear(key: string): void {
      const s = slots.get(key);
      if (!s) return;
      s.kept = null;
      show(key, s, null);
    },
    /** The field went and takes its recognition with it. */
    forget(key: string): void {
      const s = slots.get(key);
      if (!s) return;
      if (s.job) halt(s.job);
      s.job = null;
      s.kept = null;
      show(key, s, null);
    },
  };
}
