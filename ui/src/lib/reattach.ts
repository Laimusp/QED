/**
 * When open terminals re-attach to their sessions: once per WebSocket connection, on the first `state` after it
 * opened (the server sends one on connect). The server also sends `state` for a new task, a worktree, a removed
 * record — a re-attach there would reset every terminal for nothing (its screen, history and modes).
 */
export class ReattachGate {
  private pending = false;

  /** The WebSocket (re)connected: the next `state` re-attaches. */
  opened(): void {
    this.pending = true;
  }

  /** true once after {@link opened}. */
  take(): boolean {
    const p = this.pending;
    this.pending = false;
    return p;
  }
}
