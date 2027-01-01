/**
 * The server's own build against the build on disk (T-193). A release swaps `dist/` (scripts/release.mjs): the commands of
 * qed and the hooks take the new build at once, the board's server runs the code it started with until it is restarted.
 * What the new commands bring — a reason of the merge queue, a route, a field — the old server does not know, and on
 * 04–05.11 the merges hung silently for hours. So the server hashes the files it runs — `server/`, `shared/` and `cli` of
 * its own build folder, and the installed packages (`node_modules/.package-lock.json`) — at its start and again every
 * {@link BUILD_CHECK_MS} when their sizes or times changed: another content → the board asks to restart the server
 * (`AppState.build`). The content, not the times: a release that changed only the CLI rebuilds `dist/server` with the
 * same files, and then the server need not restart — as the release itself says.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ServerBuild } from '../shared/api.js';
import { PACKAGE_ROOT } from '../shared/self.js';

/** How often the build on disk is looked at (a stat of ~130 files; their hash only when one changed). */
export const BUILD_CHECK_MS = 60_000;

const here = path.dirname(fileURLToPath(import.meta.url));

/** The folders of the build the server's code comes from (the modules do not import each other: only these two). */
const CODE_DIRS = ['server', 'shared'];
/** Code a process runs: compiled `.js` (or `.ts` under tsx), not tests, declarations or source maps. */
const isCode = (f: string): boolean => /\.(?:m?js|ts)$/.test(f) && !/\.d\.ts$/.test(f) && !/\.test\.[mc]?[jt]s$/.test(f);

export interface BuildWatchOptions {
  /** the build folder this server runs from: `dist` (`src` under tsx); default — the one of this file */
  codeRoot?: string;
  /** the record of the installed packages; default — `node_modules/.package-lock.json` of the QED folder */
  packages?: string;
  everyMs?: number;
  log(line: string): void;
  /** the verdict changed: the boards get a new state */
  changed(): void;
  now?: () => number;
}

interface Scan {
  files: string[];
  /** relative path, size and time of each file: equal — the content is not read again */
  sig: string;
}

export class BuildWatch {
  private readonly codeRoot: string;
  private readonly packages: string;
  private readonly now: () => number;
  /** the hash of the build this server started with; null — not started, or its files could not be read */
  private own: string | null = null;
  /** the hash of the build last observed on disk; equals `own` while not stale */
  private disk: string | null = null;
  private sig = '';
  private stale = false;
  private since: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: BuildWatchOptions) {
    this.codeRoot = o.codeRoot ?? path.resolve(here, '..');
    this.packages = o.packages ?? path.join(PACKAGE_ROOT, 'node_modules', '.package-lock.json');
    this.now = o.now ?? (() => Date.now());
  }

  /** Takes the hash of the build the server runs (right at its start: the modules are loaded by then) and looks again every minute. */
  start(): void {
    if (this.own !== null) return;
    const s = this.scan();
    const hash = s && this.hash(s.files);
    if (!s || !hash) {
      this.o.log('сборка сервера не прочитана: сервер не скажет, что его сборка устарела');
      return;
    }
    this.own = hash;
    this.disk = hash;
    this.sig = s.sig;
    this.timer = setInterval(() => this.check(), this.o.everyMs ?? BUILD_CHECK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * The build on disk now: after a release the server ran — at once, not up to a minute later. A build changing right
   * now (between the two renames of a swap) or unreadable keeps the verdict; the next look decides.
   */
  check(): void {
    if (this.own === null) return;
    const s = this.scan();
    if (!s || s.sig === this.sig) return;
    const hash = this.hash(s.files);
    if (!hash || this.scan()?.sig !== s.sig) return;
    const prevDisk = this.disk;
    this.sig = s.sig;
    this.disk = hash;
    const stale = hash !== this.own;
    if (stale === this.stale) {
      if (stale && hash !== prevDisk) this.o.changed();
      return;
    }
    this.stale = stale;
    this.since = stale ? new Date(this.now()).toISOString() : null;
    this.o.log(
      stale
        ? 'сборка QED на диске новее этого сервера → перезапусти сервер: значок QED у часов → «Перезапустить сервер»'
        : 'сборка QED на диске снова та, с которой запущен сервер',
    );
    this.o.changed();
  }

  state(): ServerBuild {
    return { stale: this.stale, since: this.since };
  }

  /** The content hash of the newer build on disk while stale; null while running the current build. */
  staleHash(): string | null {
    return this.stale ? this.disk : null;
  }

  /** The server's code files and the packages' record, with a signature of their sizes and times; null — unreadable now. */
  private scan(): Scan | null {
    try {
      const files: string[] = [];
      for (const dir of CODE_DIRS) walk(path.join(this.codeRoot, dir), files);
      for (const cli of ['cli.js', 'cli.ts']) {
        const p = path.join(this.codeRoot, cli);
        if (fs.existsSync(p)) files.push(p);
      }
      if (!files.length) return null;
      if (fs.existsSync(this.packages)) files.push(this.packages);
      files.sort();
      const sig = files
        .map((f) => {
          const st = fs.statSync(f);
          return `${this.rel(f)}\u0000${st.size}\u0000${st.mtimeMs}`;
        })
        .join('\n');
      return { files, sig };
    } catch {
      return null;
    }
  }

  private hash(files: string[]): string | null {
    try {
      const h = crypto.createHash('sha256');
      for (const f of files) {
        h.update(this.rel(f));
        h.update('\u0000');
        h.update(fs.readFileSync(f));
        h.update('\u0000');
      }
      return h.digest('hex');
    } catch {
      return null;
    }
  }

  /** The packages' record by its own name: it lies outside the build folder. */
  private rel(f: string): string {
    return f === this.packages ? '<packages>' : path.relative(this.codeRoot, f).split(path.sep).join('/');
  }
}

function walk(dir: string, out: string[]): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && isCode(e.name)) out.push(p);
  }
}
