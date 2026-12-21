import fs from 'node:fs';
import { agyTranscript } from '../../shared/agypaths.js';
import { CHAT_MESSAGE_MAX, clip, personText } from '../chat/parse.js';
import { TailFile } from '../chat/tail.js';
import { isObj } from './items.js';
import { stripQedContext } from './journal.js';

/**
 * agy 1.5.14 accepts Enter in its UI before it sends the request to the language server (5 s on first use).
 * GetCascadeTrajectory still reports IDLE in that window. The native log records entry into HandleUserInput
 * and the result of sending it. A log private to this visit avoids attributing another terminal's input to it.
 */
export class TerminalInputLog {
  private pending = 0;
  private readonly tail: TailFile;
  private reading: Promise<boolean> | null = null;

  constructor(readonly file: string) {
    fs.closeSync(fs.openSync(file, 'w', 0o600));
    this.tail = new TailFile(file, (line) => {
      if (/^[IWEF]\d{4} [\d:.]+\s+\d+ input_loop\.go:\d+\] HandleUserInput called with text:/.test(line)) this.pending++;
      if (/^[IWEF]\d{4} [\d:.]+\s+\d+ latency_breakdown\.go:\d+\] SEND_USER_CASCADE_MESSAGE_LATENCY /.test(line)) {
        this.pending = Math.max(0, this.pending - 1);
      }
    });
  }

  /** Refresh after the language server's idle reply, before releasing the native writer. */
  async submitting(): Promise<boolean> {
    if (this.reading) return this.reading;
    this.reading = this.tail.pull().then((r) => {
      if (r === 'reset') {
        this.pending = 0;
        this.tail.rewind();
      }
      return r === 'missing' || r === 'reset' || this.tail.readFailed || this.pending > 0;
    });
    try {
      return await this.reading;
    } finally {
      this.reading = null;
    }
  }

  async close(): Promise<void> {
    await this.reading;
    await fs.promises.rm(this.file, { force: true }).catch(() => {});
  }
}

export interface TerminalMessage {
  role: 'user' | 'assistant';
  text: string;
  at?: number;
  images?: number;
}

/** Only the words exchanged in the native terminal. ACP supplies the full tool history when it takes over. */
function messageOf(line: string): TerminalMessage | null {
  let step: unknown;
  try {
    step = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObj(step)) return null;
  const content = typeof step.content === 'string' ? step.content : '';
  const at = typeof step.created_at === 'string' ? Date.parse(step.created_at) : NaN;
  const time = Number.isFinite(at) ? { at } : {};
  if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && content.trim()) {
    return { role: 'assistant', text: clip(content, CHAT_MESSAGE_MAX), ...time };
  }
  if (step.source !== 'USER_EXPLICIT' || step.type !== 'USER_INPUT') return null;
  // The outer closing tag precedes the native metadata (or EOF). A literal closing tag in the person's
  // message is still part of their text.
  const request = /^\s*<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|$))/.exec(content);
  const text = personText(stripQedContext(request?.[1] ?? ''));
  const images = Array.isArray(step.media) ? step.media.length : 0;
  return text || images ? { role: 'user', text: clip(text, CHAT_MESSAGE_MAX), ...(images ? { images } : {}), ...time } : null;
}

/** Follow only bytes written during this TUI's ownership. Finish the final read before publishing its close event. */
export function followTerminalMessages(session: string, emit: (message: TerminalMessage) => void): () => Promise<void> {
  const file = agyTranscript(session);
  if (!file) return async () => {};
  const tail = new TailFile(file, (line) => {
    const message = messageOf(line);
    if (message) emit(message);
  });
  try {
    tail.offset = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    // Cannot establish the beginning of this visit. The authoritative ACP load still brings its messages back.
    return async () => {};
  }
  let replaced = false;
  let reading: Promise<void> | undefined;
  const pull = async () => {
    if (replaced) return;
    replaced = (await tail.pull()) === 'reset';
  };
  const timer = setInterval(() => {
    reading ??= pull().finally(() => { reading = undefined; });
  }, 300);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await reading;
    await pull();
  };
}
