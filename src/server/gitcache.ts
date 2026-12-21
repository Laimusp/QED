/**
 * HEAD hash + branch of a checkout without a git process: `buildState` (every WS connect, every broadcast) used to run
 * `git rev-parse` twice whenever 2 s had passed, and the event loop — every terminal on every device — waited for
 * those processes, for seconds while the machine was busy (T-054). The answer is read from the files git keeps it in:
 * `HEAD` of the checkout's git dir (a worktree has its own), then the branch's loose ref or `packed-refs` in the
 * common dir — git writes all of them through a lock file and a rename, so a read sees the old or the new content.
 * A layout these files do not answer (reftable, a symbolic ref outside `refs/heads/`, a chain of them, a broken file)
 * falls back to git in the background: the last answer is returned meanwhile, `onChange` tells a new one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { gitAsync } from './gitasync.js';

/** The fallback asks git again at most this often; a missing `.git` is looked for again this often too. */
export const HEAD_CACHE_TTL_MS = 2_000;

export interface HeadInfo {
  /** null = no commits yet (or not a git repo) */
  head: string | null;
  /** null = not a git repo / unborn branch; 'HEAD' = detached (as `git rev-parse --abbrev-ref HEAD`) */
  branch: string | null;
}

const NONE: HeadInfo = { head: null, branch: null };
const HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** a ref chain longer than this is not followed by hand: git answers it */
const MAX_SYMREF_DEPTH = 5;
/** `packed-refs` written this recently is read again on the next call */
const PACKED_RACY_MS = 100;

/** `.git` directory of a checkout (follows the `gitdir:` file of worktrees/submodules) and its common dir (refs). */
export function gitDirs(root: string): { gitDir: string; commonDir: string } | null {
  const dotGit = path.join(root, '.git');
  let gitDir: string;
  try {
    const st = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(root, m[1]);
    }
    let commonDir = gitDir;
    const cf = path.join(gitDir, 'commondir');
    if (fs.existsSync(cf)) commonDir = path.resolve(gitDir, fs.readFileSync(cf, 'utf8').trim());
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export class GitHeadCache {
  /** git processes started — only the fallback starts any (tests) */
  gitCalls = 0;
  private dirs: { gitDir: string; commonDir: string } | null | undefined;
  private dirsAt = 0;
  private packed: { key: string; refs: Map<string, string> } = { key: '', refs: new Map() };
  /** the fallback's last answer, when it asked, whether it is asking now */
  private viaGit: { info: HeadInfo; at: number; busy: boolean } = { info: NONE, at: 0, busy: false };

  constructor(
    private readonly root: string,
    private readonly opts: { onChange?: (info: HeadInfo) => void } = {},
  ) {}

  get(): HeadInfo {
    const d = this.gitDirsNow();
    if (!d) return NONE;
    const f = this.fromFiles(d);
    if (!f) return this.fromGit();
    // a file that cannot be read for a moment: the fallback answers with this until git does
    this.viaGit.info = f;
    return f;
  }

  /** The git dirs, looked for again every {@link HEAD_CACHE_TTL_MS} while there are none (`git init` later). */
  private gitDirsNow(): { gitDir: string; commonDir: string } | null {
    const now = Date.now();
    if (this.dirs === undefined || (this.dirs === null && now - this.dirsAt >= HEAD_CACHE_TTL_MS)) {
      this.dirs = gitDirs(this.root);
      this.dirsAt = now;
    }
    return this.dirs;
  }

  /** null — the files do not answer: git has to. */
  private fromFiles(d: { gitDir: string; commonDir: string }): HeadInfo | null {
    // reftable keeps no ref files (its HEAD only says `ref: refs/heads/.invalid`)
    if (fs.existsSync(path.join(d.commonDir, 'reftable'))) return null;
    const head = readText(path.join(d.gitDir, 'HEAD'))?.trim();
    if (!head) return null;
    if (HASH_RE.test(head)) return { head, branch: 'HEAD' };
    let ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
    for (let depth = 0; depth < MAX_SYMREF_DEPTH; depth++) {
      if (!ref || !ref.startsWith('refs/heads/')) return null;
      const branch = ref.slice('refs/heads/'.length);
      // refs/heads/* live in the common dir (a worktree's own dir holds only its HEAD and per-worktree refs)
      const loose = readText(path.join(d.commonDir, ...ref.split('/')))?.trim();
      if (!loose) {
        const packed = this.packedRefs(d.commonDir).get(ref);
        // neither loose nor packed: the branch has no commits yet (as git: no hash, no branch name)
        return packed ? { head: packed, branch } : NONE;
      }
      if (HASH_RE.test(loose)) return { head: loose, branch };
      ref = /^ref:\s*(\S+)$/.exec(loose)?.[1];
    }
    return null;
  }

  /**
   * `packed-refs` of the common dir as ref → hash, read again only when its size or write time changed — or it was
   * written within {@link PACKED_RACY_MS}: a rewrite in the same tick of the write time keeps both.
   */
  private packedRefs(commonDir: string): Map<string, string> {
    const file = path.join(commonDir, 'packed-refs');
    let key = '';
    try {
      const st = fs.statSync(file, { throwIfNoEntry: false });
      key = st ? `${st.size}|${st.mtimeMs}|${st.ino}${Date.now() - st.mtimeMs > PACKED_RACY_MS ? '' : `|${Date.now()}`}` : '';
    } catch {
      key = '';
    }
    if (key === this.packed.key) return this.packed.refs;
    const refs = new Map<string, string>();
    for (const line of (key ? (readText(file) ?? '') : '').split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const sp = line.indexOf(' ');
      if (sp > 0 && HASH_RE.test(line.slice(0, sp))) refs.set(line.slice(sp + 1).trim(), line.slice(0, sp));
    }
    this.packed = { key, refs };
    return refs;
  }

  /** The fallback: the last answer of git at once, a new question in the background at most every TTL. */
  private fromGit(): HeadInfo {
    const v = this.viaGit;
    if (!v.busy && Date.now() - v.at >= HEAD_CACHE_TTL_MS) {
      v.busy = true;
      this.gitCalls += 2;
      void Promise.all([gitAsync(['rev-parse', 'HEAD'], this.root), gitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], this.root)]).then(([h, b]) => {
        const info: HeadInfo = { head: h.code === 0 && h.stdout.trim() ? h.stdout.trim() : null, branch: b.code === 0 && b.stdout.trim() ? b.stdout.trim() : null };
        const changed = info.head !== v.info.head || info.branch !== v.info.branch;
        v.info = info;
        v.at = Date.now();
        v.busy = false;
        if (changed) this.opts.onChange?.(info);
      });
    }
    return v.info;
  }
}
