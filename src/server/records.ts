/**
 * Record summaries for the UI: first lines of «Решение» and the `stale` flag (SPEC §«Подборка прошлых решений», §«HTTP/WS API»).
 */
import type { RecordSummary } from '../shared/api.js';
import { SECTION, analysisFileOf, builtOnIn, findSection, nonEmptyLines, parseSections, revisionsIn, type DecisionRecord } from '../shared/schema.js';
import { GitPool } from './gitasync.js';

export const SUMMARY_LINES = 3;
/** git processes of the stale pass at once */
export const STALE_GIT_LIMIT = 4;
/** A pass starts this long after it is first needed: the files one `qed done` writes arrive within it. */
export const STALE_DELAY_MS = 50;
/** pairs of commits remembered (ancestry of two commits never changes); past this the memory starts over */
const ANCESTRY_MAX = 50_000;
/** `[D-…]` of a commit message: an id has no brackets or spaces, so every `[<id>]` in the text is one such match */
const RECORD_REF_RE = /\[(D-[^[\]\s]+)\]/g;

/** First 3 non-empty lines of «Решение» (draft comments stripped), joined with '\n'. */
export function recordSummary(r: DecisionRecord): string {
  const sec = findSection(parseSections(r.body), SECTION.decision);
  if (!sec) return '';
  return nonEmptyLines(sec.content).slice(0, SUMMARY_LINES).join('\n');
}

export interface StaleOptions {
  /** the records whose flag a pass changed: `flag` told the old one until then */
  onChange?: (ids: string[]) => void;
  log?: (line: string) => void;
  /** git processes at once (default {@link STALE_GIT_LIMIT}) */
  limit?: number;
}

type Files = readonly string[];
const keyOf = (files: Files): string => files.join('\u0000');

/** A path a pathspec takes literally: a file or a folder (everything under it), no wildcards, no magic, no `..`. */
function plainPath(f: string): boolean {
  if (!f || f.startsWith(':') || f.startsWith('/') || /[*?[\]\\]/.test(f)) return false;
  return f
    .replace(/\/+$/, '')
    .split('/')
    .every((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * stale = some file in `files` was touched by a commit that descends from the record's own commit: the newest commit
 * touching the file at HEAD (`git log -n 1 HEAD -- <file>`) is a descendant of the newest commit naming the record
 * (`git log --all --grep=[<id>]`) and not that commit itself. No record commit (a draft) → false. Ancestry, not commit
 * times: two commits within one second (or a rewritten date) still order correctly.
 *
 * The flags are worked out in the background, never in a request (T-054: `buildState` ran this git synchronously, and
 * the pass after a merge stopped the server — every terminal on every device — for up to 12 s). `flags` / `flag`
 * answer at once from the last pass and ask for a new one when HEAD or the files of a record differ from what it saw;
 * a pass tells the records whose flag it changed (`onChange`). One pass:
 * - record commits — one `git log --all` over the commits naming any record (`[D-`), git's first hit per id;
 * - the newest commit per file — `git log -n 1`, once per file for every record; after a HEAD move a file keeps the
 *   previous HEAD's answer when that HEAD lies on the new one's first-parent line and no commit of the move changed
 *   the path against any of its parents: each such commit is TREESAME for the file, so git's walk hides it and follows
 *   its first parent — down to the previous HEAD, where the walk is the one already made;
 * - ancestry — `git merge-base --is-ancestor`, once per pair of commits for the life of the server.
 * At most {@link STALE_GIT_LIMIT} git processes at once; `dispose` kills them (another project opened, shutdown).
 */
export class StaleService {
  private readonly git: GitPool;
  /** what the boards ask about: HEAD and the files of every record */
  private wantHead: string | null = null;
  private readonly want = new Map<string, Files>();
  /** what the last pass answered: its HEAD and per record the files it saw and the flag */
  private doneHead: string | null = null;
  private done = new Map<string, { key: string; stale: boolean }>();
  /** the newest commit per file at the last pass's HEAD (what the next pass may reuse) */
  private touched: { head: string; files: Map<string, string | null> } | null = null;
  private readonly ancestry = new Map<string, boolean>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private disposed = false;
  /** passes run (tests) */
  passes = 0;

  constructor(
    private readonly root: string,
    private readonly opts: StaleOptions = {},
  ) {
    this.git = new GitPool(opts.limit ?? STALE_GIT_LIMIT);
  }

  /** git processes started (tests) */
  get gitCalls(): number {
    return this.git.started;
  }

  /**
   * The flags of `records` as of the last pass — at once, no git. `records` is every record of the project (the ones
   * it lacks are forgotten); a HEAD or files the last pass did not see start a new one.
   */
  flags(records: readonly DecisionRecord[], head: string | null): Map<string, boolean> {
    this.want.clear();
    for (const r of records) this.want.set(r.id, r.files);
    this.wantHead = head;
    this.scheduleIfNeeded();
    return new Map(records.map((r) => [r.id, this.known(r.id)]));
  }

  /** One record's flag (a record changed on disk, an accept) — as `flags`, the other records stay. */
  flag(r: DecisionRecord, head: string | null): boolean {
    this.want.set(r.id, r.files);
    this.wantHead = head;
    this.scheduleIfNeeded();
    return this.known(r.id);
  }

  /** Resolves once no pass is due or running (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 1000 && (this.timer || this.running); i++) {
      if (this.running) await this.running;
      else await new Promise((resolve) => setTimeout(resolve, STALE_DELAY_MS));
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.git.dispose();
  }

  private known(id: string): boolean {
    return this.wantHead ? (this.done.get(id)?.stale ?? false) : false;
  }

  private needsPass(): boolean {
    if (this.disposed || !this.wantHead) return false;
    if (this.wantHead !== this.doneHead) return true;
    for (const [id, files] of this.want) if (this.done.get(id)?.key !== keyOf(files)) return true;
    return false;
  }

  private scheduleIfNeeded(): void {
    if (this.timer || this.running || !this.needsPass()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.running = this.pass()
        .catch((e: unknown) => this.opts.log?.(`пометки «устарела» не пересчитаны: ${(e as Error)?.message ?? String(e)}`))
        .finally(() => {
          this.running = null;
          this.scheduleIfNeeded();
        });
    }, STALE_DELAY_MS);
    this.timer.unref?.();
  }

  private async pass(): Promise<void> {
    const head = this.wantHead;
    if (!head || this.disposed) return;
    this.passes++;
    const records = [...this.want];
    if (!records.length) {
      // a project without records: nothing to ask git
      this.done = new Map();
      this.doneHead = head;
      return;
    }
    const commits = await this.recordCommits(new Set(records.map(([id]) => id)));
    const prev = this.touched;
    const reuse = prev ? (prev.head === head ? () => true : await this.untouchedSince(prev.head, head)) : null;
    const newest = new Map<string, Promise<string | null>>();
    const lastTouch = (file: string): Promise<string | null> => {
      let p = newest.get(file);
      if (!p) {
        p = prev && reuse && prev.files.has(file) && reuse(file) ? Promise.resolve(prev.files.get(file) ?? null) : this.newestTouching(head, file);
        newest.set(file, p);
      }
      return p;
    };
    const pending = new Map<string, Promise<boolean>>();
    const results = await Promise.all(
      records.map(async ([id, files]) => ({ id, key: keyOf(files), stale: await this.isStale(commits.get(id) ?? null, files, lastTouch, pending) })),
    );
    if (this.disposed) return;
    const files = new Map<string, string | null>();
    if (prev && reuse) for (const [f, c] of prev.files) if (reuse(f)) files.set(f, c);
    for (const [f, p] of newest) files.set(f, await p);
    this.touched = { head, files };
    const changed = results.filter((r) => (this.done.get(r.id)?.stale ?? false) !== r.stale).map((r) => r.id);
    this.done = new Map(results.map((r) => [r.id, { key: r.key, stale: r.stale }]));
    this.doneHead = head;
    if (changed.length) this.opts.onChange?.(changed);
  }

  private async isStale(rc: string | null, files: Files, lastTouch: (file: string) => Promise<string | null>, pending: Map<string, Promise<boolean>>): Promise<boolean> {
    if (!rc || files.length === 0) return false;
    for (const f of files) {
      const lc = await lastTouch(f);
      if (!lc || lc === rc) continue;
      const key = `${rc} ${lc}`;
      let p = pending.get(key);
      if (!p) {
        p = this.isAncestor(rc, lc);
        pending.set(key, p);
      }
      if (await p) return true;
    }
    return false;
  }

  /**
   * id → the newest commit naming `[<id>]`, as `git log --all -n 1 --fixed-strings --grep=[<id>]` per id: the same
   * walk with a wider filter lists the commits in the same order, the first hit per id is that commit.
   */
  private async recordCommits(ids: ReadonlySet<string>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const r = await this.git.run(['log', '--all', '--fixed-strings', '--grep=[D-', '--format=%H%x1f%B%x1e'], this.root);
    if (r.code !== 0) return out;
    for (const chunk of r.stdout.split('\x1e')) {
      const sep = chunk.indexOf('\x1f');
      if (sep < 0) continue;
      const hash = chunk.slice(0, sep).trim();
      for (const m of chunk.slice(sep + 1).matchAll(RECORD_REF_RE)) if (ids.has(m[1]) && !out.has(m[1])) out.set(m[1], hash);
    }
    return out;
  }

  private async newestTouching(head: string, file: string): Promise<string | null> {
    const r = await this.git.run(['log', '-n', '1', '--format=%H', head, '--', file], this.root);
    const h = r.stdout.trim();
    return r.code === 0 && h ? h : null;
  }

  private async isAncestor(a: string, b: string): Promise<boolean> {
    const key = `${a} ${b}`;
    const hit = this.ancestry.get(key);
    if (hit !== undefined) return hit;
    const r = await this.git.run(['merge-base', '--is-ancestor', a, b], this.root);
    // 0 — yes, 1 — no; anything else (git failed) is not remembered
    if (r.code === 0 || r.code === 1) {
      if (this.ancestry.size >= ANCESTRY_MAX) this.ancestry.clear();
      this.ancestry.set(key, r.code === 0);
    }
    return r.code === 0;
  }

  /**
   * The files whose newest commit at `from` holds at `to`: `from` lies on the first-parent line of `to`, and no commit
   * of the move (`from..to`) changed a path the file names — itself, or anything inside it as a folder — against any
   * of its parents (`-m`: a merge against each parent; renames as a removal and an addition). null — nothing can be
   * reused: another line (a reset, a rewrite, a fast-forward onto a branch that merged its base in), a failed git.
   */
  private async untouchedSince(from: string, to: string): Promise<((file: string) => boolean) | null> {
    const r = await this.git.run(['-c', 'log.showRoot=true', 'log', '-z', '-m', '--name-only', '--no-renames', '--format=%x01%H%x01%P', `${from}..${to}`], this.root);
    if (r.code !== 0) return null;
    const parents = new Map<string, string[]>();
    const touched = new Set<string>();
    for (const raw of r.stdout.split('\0')) {
      const tok = raw.replace(/^\n+/, '');
      if (!tok) continue;
      if (tok.startsWith('\x01')) {
        const [, hash = '', ps = ''] = tok.split('\x01');
        if (hash) parents.set(hash.trim(), ps.trim() ? ps.trim().split(/\s+/) : []);
        continue;
      }
      const parts = tok.split('/');
      for (let i = 1; i <= parts.length; i++) touched.add(parts.slice(0, i).join('/'));
    }
    let c = to;
    for (let steps = 0; c !== from; steps++) {
      const first = parents.get(c)?.[0];
      if (!first || steps > parents.size) return null;
      c = first;
    }
    return (file) => plainPath(file) && !touched.has(file.replace(/\/+$/, ''));
  }
}

/**
 * What `toSummary` reads out of a record's body, per id while the body is the same: every full state took the sections of
 * every record apart again (~4 ms of ~16 of a state of 185 records, T-208).
 */
const fromBody = new Map<string, { body: string; summary: string; revises: string[]; built_on: string[] }>();
const FROM_BODY_MAX = 5_000;

function bodyParts(r: DecisionRecord): { summary: string; revises: string[]; built_on: string[] } {
  const kept = fromBody.get(r.id);
  if (kept && kept.body === r.body) return kept;
  const got = { body: r.body, summary: recordSummary(r), revises: revisionsIn(r.body).map((x) => x.id), built_on: builtOnIn(r.body) };
  if (fromBody.size >= FROM_BODY_MAX) fromBody.clear();
  fromBody.set(r.id, got);
  return got;
}

export function toSummary(r: DecisionRecord, stale: boolean): RecordSummary {
  const parts = bodyParts(r);
  return {
    id: r.id,
    task: r.task,
    date: r.date,
    title: r.title,
    class: r.class,
    status: r.status,
    reusable: r.reusable,
    human_reviewed: r.human_reviewed,
    stale,
    files: [...r.files],
    // a record closed since T-059 carries keywords instead of tags: the board shows and searches them the same way
    tags: r.tags.length ? [...r.tags] : [...r.keywords],
    summary: parts.summary,
    analysis: analysisFileOf(r.files),
    supersedes: [...r.supersedes],
    revises: [...parts.revises],
    built_on: [...parts.built_on],
  };
}
