/**
 * Versions and releases of QED (T-184): what is newer, what the release asks of Node.js, which GitHub repository the
 * QED folder is a clone of, the points of «что нового» from a release's notes. Pure functions — no git, no network.
 */
import { UPDATE_NOTES_MAX } from '../../shared/api.js';

/** `1.2.3` (a leading `v`, a `-pre` or `+build` tail allowed) → [1, 2, 3]; null — not a version. */
export function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+][0-9A-Za-z.+-]*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a > b as versions; either unreadable → false (nothing is offered on a guess). */
export function isNewer(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * The tag of a release, `v1.2.3` or `1.2.3`, as a version (`1.2.3`); null — anything else, a `-rc1` tail too: only such
 * a tag ever goes into a git command (`refs/tags/<tag>`), and a pre-release is not offered.
 */
export function tagVersion(tag: string): string | null {
  const m = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/.exec(tag.trim());
  return m ? m[1] : null;
}

/**
 * Does Node.js `node` (`24.21.0`) fit `engines.node` of a release? Only the forms package.json of QED uses are read:
 * `>=22`, `>=22.12`, `^22.22.0`, several joined by spaces or `||`. Anything else — true: the release's own check
 * (npm, the build) speaks then, the button does not refuse on a guess.
 */
export function nodeFits(range: string | undefined, node: string): boolean {
  if (!range || !range.trim()) return true;
  const have = parseVersion(node.replace(/^v/, ''));
  if (!have) return true;
  const alternatives = range.split('||').map((a) => a.trim()).filter(Boolean);
  let understood = false;
  for (const alt of alternatives) {
    const parts = alt.replace(/(>=|\^)\s+/g, '$1').split(/\s+/);
    let fits = true;
    for (const part of parts) {
      const m = /^(?:>=|\^)v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(part);
      if (!m) return true;
      understood = true;
      const need: [number, number, number] = [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
      if (compare(have, need) < 0) fits = false;
      if (part.startsWith('^')) {
        // A caret fixes the prefix up to the first non-zero component or the last specified one.
        const fixed = need[0] !== 0 || !m[2] ? 1 : need[1] !== 0 || !m[3] ? 2 : 3;
        if (need.slice(0, fixed).some((n, i) => n !== have[i])) fits = false;
      }
    }
    if (fits) return true;
  }
  return !understood;
}

/** A single lower bound (`>=24` → `24`). For a disjoint range, show the range as written. */
export function nodeNeeded(range: string | undefined): string {
  const m = /^\s*>=\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(range ?? '');
  return m ? m[1] : '';
}

function compare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * `owner/repo` of a GitHub remote URL: `https://github.com/o/r(.git)`, `git@github.com:o/r.git`,
 * `ssh://git@github.com/o/r`; null — another host or not a URL (no check then).
 */
export function githubRepo(url: string): { owner: string; repo: string } | null {
  const u = url.trim();
  const m =
    /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git:\/\/)github\.com(?::\d+)?\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(u) ??
    /^(?:[^@/\s]+@)?github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) return null;
  const [owner, repo] = [m[1], m[2]];
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..' || !repo) return null;
  return { owner, repo };
}

/** A point of «что нового» longer than this is cut: the hint under the button is 340 px wide. */
export const NOTE_MAX_CHARS = 140;

/**
 * The points of «что нового» from a release's notes (Markdown): its list items (`- `, `* `, `1. `), else its lines of
 * text; headings, links' addresses, emphasis and code marks go. At most UPDATE_NOTES_MAX.
 */
export function releaseNotes(body: string | null | undefined): string[] {
  const lines = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim());
  const item = /^(?:[-*+]|\d{1,3}[.)])\s+(.*)$/;
  const items = lines.map((l) => item.exec(l)?.[1] ?? null).filter((l): l is string => l !== null);
  const source = items.length ? items : lines.filter((l) => l && !/^#{1,6}\s/.test(l) && !/^[-=*_]{3,}$/.test(l) && !/^```/.test(l));
  const out: string[] = [];
  for (const raw of source) {
    const text = plain(raw);
    if (!text) continue;
    out.push(text.length > NOTE_MAX_CHARS ? `${text.slice(0, NOTE_MAX_CHARS - 1).trimEnd()}…` : text);
    if (out.length >= UPDATE_NOTES_MAX) break;
  }
  return out;
}

/** Markdown of one line → its text: `[a](url)` → `a`, `**a**` / `__a__` / `*a*` / `` `a` `` → `a`, `~~a~~` → `a`. */
function plain(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
