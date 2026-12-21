/**
 * The server's journal in a file (`qed serve --log <file>`, default path `~/.qed/server.log` — `serverLogPath`): without
 * a console (QED.exe, the shortcut through conhost) stderr goes nowhere, so every line the server prints goes here too.
 * A line is written at once (a crash loses nothing said before it); the file is shared — QED.exe appends its own lines.
 * At the server's start a file over LOG_ROTATE_BYTES becomes `<name>.old<ext>` (the previous old one is dropped).
 */
import fs from 'node:fs';
import path from 'node:path';

export const LOG_ROTATE_BYTES = 2 * 1024 * 1024;

export interface LogFile {
  readonly file: string;
  write(line: string): void;
  close(): void;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** `2026-10-23 19:05:01` — local time, as QED.exe writes it. */
export function logStamp(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** `server.log` → `server.old.log`. */
export function oldLogPath(file: string): string {
  const ext = path.extname(file);
  return `${file.slice(0, file.length - ext.length)}.old${ext}`;
}

/**
 * Opens the journal for appending; `rotate` — the server starts (a second launch that only opens the window appends
 * without rotating: renaming would move the running server's file away). Throws when the file cannot be opened.
 */
export function openLogFile(file: string, opts: { rotate?: boolean; maxBytes?: number } = {}): LogFile {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (opts.rotate) {
    try {
      if ((fs.statSync(abs, { throwIfNoEntry: false })?.size ?? 0) > (opts.maxBytes ?? LOG_ROTATE_BYTES)) fs.renameSync(abs, oldLogPath(abs));
    } catch {
      /* kept: one big file is better than no journal */
    }
  }
  let fd: number | null = fs.openSync(abs, 'a');
  return {
    file: abs,
    write(line: string) {
      if (fd === null) return;
      try {
        fs.writeSync(fd, `${logStamp()} ${line}\n`);
      } catch {
        /* a full disk must not stop the server */
      }
    },
    close() {
      if (fd === null) return;
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
      fd = null;
    },
  };
}
