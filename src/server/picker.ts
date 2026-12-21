/**
 * Native folder dialog on the server machine (POST /api/repos/pick). Windows: a PowerShell `-STA` child shows
 * `System.Windows.Forms.FolderBrowserDialog` owned by a hidden TopMost form (so it comes up above every window),
 * prints the chosen path to stdout; cancel = empty stdout. Other platforms: `available: false` → 501.
 * Tests inject a fake `FolderPicker`.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { killChild } from './proc.js';
import { psArgs } from './psfile.js';

export const PICK_TIMEOUT_MS = 5 * 60_000;

export interface PickOptions {
  /** folder the dialog opens in */
  initial: string;
  /** text shown above the tree */
  description: string;
  timeoutMs?: number;
}

export interface PickResult {
  /** absolute path; null = cancelled (or `error`) */
  path: string | null;
  /** timeout, PowerShell missing, non-zero exit */
  error?: string;
}

export interface FolderPicker {
  /** false → the route answers 501 */
  readonly available: boolean;
  /** never rejects */
  pick(opts: PickOptions): Promise<PickResult>;
}

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** PowerShell source of the dialog with its folder and text written in (the encoded command when no file can be written). */
export function pickerScript(initial: string, description: string): string {
  return pickerSource(psQuote(initial), psQuote(description));
}

/**
 * The dialog's script for its file (T-208: `psfile.ts` — an encoded command held the event loop 0.2–2 s inside spawn()):
 * the same every time, the folder and the text come in the environment (no quoting of a path on a command line).
 */
export const PICKER_FILE_SCRIPT = pickerSource('$env:QED_PICK_INITIAL', '$env:QED_PICK_DESCRIPTION');

/** `initial` and `description` — PowerShell expressions. */
function pickerSource(initial: string, description: string): string {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    // hidden owner: TopMost propagates to the owned dialog, which otherwise opens behind the terminal/browser
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
    '$owner.Size = New-Object System.Drawing.Size(1, 1)',
    '$owner.Opacity = 0',
    '$null = $owner.Handle',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    `$d.Description = ${description}`,
    '$d.ShowNewFolderButton = $true',
    `$d.SelectedPath = ${initial}`,
    '$r = $d.ShowDialog($owner)',
    'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
    '$owner.Dispose()',
  ].join('\n');
}

/** -STA: WinForms wants a single-threaded apartment. */
export const PICKER_FLAGS: readonly string[] = ['-NoProfile', '-NoLogo', '-STA', '-ExecutionPolicy', 'Bypass'];

export function powershellArgs(script: string): string[] {
  return [...PICKER_FLAGS, '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

/** The arguments of the dialog's PowerShell: its file, else the encoded command; `dir` — where the file goes (tests). */
export function pickerArgs(initial: string, description: string, dir?: string): Promise<string[]> {
  return psArgs('picker', PICKER_FILE_SCRIPT, [], () => pickerScript(initial, description), dir, PICKER_FLAGS);
}

export function powershellPicker(): FolderPicker {
  return {
    available: process.platform === 'win32',
    async pick({ initial, description, timeoutMs = PICK_TIMEOUT_MS }) {
      const args = await pickerArgs(initial, description);
      return new Promise<PickResult>((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
          const env = { ...process.env, QED_PICK_INITIAL: initial, QED_PICK_DESCRIPTION: description };
          child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
        } catch (e) {
          resolve({ path: null, error: `powershell.exe не запустился: ${(e as Error).message}` });
          return;
        }
        let out = '';
        let err = '';
        let timedOut = false;
        let done = false;
        const finish = (r: PickResult) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(r);
        };
        const timer = setTimeout(() => {
          timedOut = true;
          killChild(child);
        }, timeoutMs);
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (d: string) => (out += d));
        child.stderr?.on('data', (d: string) => (err += d));
        child.on('error', (e) => finish({ path: null, error: `powershell.exe не запустился: ${e.message}` }));
        child.on('close', (code) => {
          // a killed PowerShell leaves a CLIXML preamble on stderr; keep only readable text
          const stderr = err.replace(/#<\s*CLIXML[\s\S]*$/u, '').trim().slice(0, 200);
          if (timedOut) finish({ path: null, error: `диалог не закрыт за ${timeoutMs >= 60_000 ? `${Math.round(timeoutMs / 60_000)} мин` : `${Math.round(timeoutMs / 1000)} с`} — отменён` });
          else if (code !== 0) finish({ path: null, error: `диалог выбора папки упал (код выхода ${code})${stderr ? `: ${stderr}` : ''}` });
          else {
            const p = out.trim();
            finish({ path: p ? path.resolve(p) : null });
          }
        });
      });
    },
  };
}
