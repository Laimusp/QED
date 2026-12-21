/**
 * Server-sent events read as the bytes come (the streams of the OpenAI formats): `event:` and `data:` lines, a blank
 * line ends an event, `:` lines are comments. Lines end in `\n`, `\r\n` or `\r` — a `\r` at the very end of a chunk
 * waits for the next one, it may be the first half of `\r\n`.
 */
export interface SseEvent {
  /** the `event:` field; null — none (the Chat Completions stream names none) */
  event: string | null;
  /** the `data:` lines joined by `\n` */
  data: string;
}

export class SseReader {
  private buf = '';
  private event: string | null = null;
  private data: string[] = [];

  constructor(private readonly onEvent: (e: SseEvent) => void) {}

  push(chunk: string): void {
    const s = this.buf + chunk;
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      if (c === 13 && i + 1 === s.length) break;
      this.line(s.slice(start, i));
      if (c === 13 && s.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
    }
    this.buf = s.slice(start);
  }

  /** The stream ended: a last event without its blank line still counts. */
  end(): void {
    if (this.buf) this.line(this.buf.replace(/\r$/, ''));
    this.buf = '';
    this.dispatch();
  }

  private line(l: string): void {
    if (l === '') {
      this.dispatch();
      return;
    }
    if (l.startsWith(':')) return;
    const at = l.indexOf(':');
    const field = at < 0 ? l : l.slice(0, at);
    let value = at < 0 ? '' : l.slice(at + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }

  private dispatch(): void {
    if (this.data.length) this.onEvent({ event: this.event, data: this.data.join('\n') });
    this.event = null;
    this.data = [];
  }
}
