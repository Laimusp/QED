/**
 * Rows of Claude Code's agents panel per session (SPEC §«Сессии, обработчики, живое состояние», `SessionInfo.agent_rows`). `qed hook agents` tells them
 * every 5 s while the panel has any; Claude Code never tells an empty panel, it falls silent — AGENTS_SILENCE_MS of
 * silence (or a word of 0 rows) means none. `onChange` hears each change of the number, not each word.
 */
import { AGENTS_SILENCE_MS } from '../shared/api.js';

export class AgentRows {
  private readonly rows = new Map<string, number>();
  private readonly runningMap = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly onChange: (id: string, rows: number) => void,
    private readonly silenceMs = AGENTS_SILENCE_MS,
    private readonly onRunningChange?: (id: string, running: number) => void,
  ) {}

  /** The panel of session `id` has `rows` rows (`running` active subagents, defaulting to `rows`) now. */
  report(id: string, rows: number, running: number = rows): void {
    this.cancel(id);
    if (rows > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(id);
        this.set(id, 0, 0);
      }, this.silenceMs);
      // a silence timer must not keep a stopping server alive
      timer.unref?.();
      this.timers.set(id, timer);
    }
    this.set(id, rows, rows > 0 ? Math.max(0, running) : 0);
  }

  /** Rows of session `id` as last told (0 — none). */
  get(id: string): number {
    return this.rows.get(id) ?? 0;
  }

  /** Running subagents of session `id` as last told (0 — none). */
  running(id: string): number {
    return this.runningMap.get(id) ?? 0;
  }

  /** The session is over or gone: its rows and timer go without a word to `onChange`. */
  forget(id: string): void {
    this.cancel(id);
    this.rows.delete(id);
    this.runningMap.delete(id);
  }

  /** The server stops: no timer fires after it. */
  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.rows.clear();
    this.runningMap.clear();
  }

  private cancel(id: string): void {
    const t = this.timers.get(id);
    if (t) clearTimeout(t);
    this.timers.delete(id);
  }

  private set(id: string, rows: number, running: number): void {
    const before = this.get(id);
    const beforeRunning = this.running(id);
    if (rows > 0) this.rows.set(id, rows);
    else this.rows.delete(id);
    if (running > 0) this.runningMap.set(id, running);
    else this.runningMap.delete(id);
    if (rows !== before) this.onChange(id, rows);
    if (running !== beforeRunning) this.onRunningChange?.(id, running);
  }
}
