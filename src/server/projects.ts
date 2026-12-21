/**
 * `~/.qed/projects.json` — the pinned projects and the own names of the project menu (T-076, api.ts `ProjectPrefs`):
 * one set for every board of this server, next to `recent.json`. Written by the server only; a missing, broken or
 * hand-edited file never stops the board — what does not parse reads as nothing pinned and no names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PINNED_MAX, PROJECT_NAME_MAX, type ProjectPrefs, type ProjectsUpdate } from '../shared/api.js';
import { writeFileAtomic } from '../shared/store.js';
import { rootKey } from './state.js';

/** Names of projects long gone stay in the file; past this many the ones named longest ago go. */
export const NAMES_MAX = 200;

const none = (): ProjectPrefs => ({ pinned: [], names: {} });

/** The file next to the recent list: `recent.json` → `projects.json`, a test's `<x>-recent.json` → `<x>-projects.json`. */
export function projectsNextTo(recentFile: string): string {
  const base = path.basename(recentFile, '.json');
  return path.join(path.dirname(recentFile), `${base.endsWith('recent') ? base.slice(0, -'recent'.length) : `${base}-`}projects.json`);
}

/** One line without control characters, at most PROJECT_NAME_MAX characters (not UTF-16 halves); '' — no name. */
export function cleanName(v: string): string {
  const line = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(line).slice(0, PROJECT_NAME_MAX).join('').trim();
}

function absolute(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && path.isAbsolute(t) ? path.resolve(t) : null;
}

/** The file's JSON as prefs: unknown keys, odd values, relative paths and repeats skipped. */
export function prefsFromRaw(raw: unknown): ProjectPrefs {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out = none();
  const pinnedKeys = new Set<string>();
  for (const v of Array.isArray(o.pinned) ? o.pinned : []) {
    if (out.pinned.length >= PINNED_MAX) break;
    const p = absolute(v);
    if (!p || pinnedKeys.has(rootKey(p))) continue;
    pinnedKeys.add(rootKey(p));
    out.pinned.push(p);
  }
  const named = new Set<string>();
  const names = o.names && typeof o.names === 'object' && !Array.isArray(o.names) ? Object.entries(o.names as Record<string, unknown>) : [];
  for (const [k, v] of names.slice(-NAMES_MAX)) {
    const p = absolute(k);
    const n = typeof v === 'string' ? cleanName(v) : '';
    if (!p || !n || named.has(rootKey(p))) continue;
    named.add(rootKey(p));
    out.names[p] = n;
  }
  return out;
}

export function readProjects(file: string): ProjectPrefs {
  try {
    return prefsFromRaw(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')));
  } catch {
    return none();
  }
}

/** PATCH /api/projects body checked: a refusal as a line for the person (→ 400), else what to apply. */
export function parseProjectsUpdate(body: unknown): ProjectsUpdate | string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'ожидался объект { pinned?, name? }';
  const b = body as Record<string, unknown>;
  const out: ProjectsUpdate = {};
  if (b.pinned !== undefined) {
    if (!Array.isArray(b.pinned)) return 'pinned — список папок проектов';
    if (b.pinned.length > PINNED_MAX) return `закрепить можно не больше ${PINNED_MAX} проектов`;
    const list: string[] = [];
    for (const v of b.pinned) {
      const p = absolute(v);
      if (!p) return `не полный путь к папке проекта: ${String(v).slice(0, 200)}`;
      list.push(p);
    }
    out.pinned = list;
  }
  if (b.name !== undefined) {
    const n = b.name;
    if (!n || typeof n !== 'object' || Array.isArray(n)) return 'name — объект { root, name }';
    const { root, name } = n as Record<string, unknown>;
    const p = absolute(root);
    if (!p) return 'name.root — полный путь к папке проекта';
    if (name !== null && typeof name !== 'string') return 'name.name — строка или null';
    out.name = { root: p, name };
  }
  return out;
}

/**
 * `prev` with the update: `pinned` replaces the list (repeats dropped, the first kept); a name '' / null — or the
 * folder's own name — drops the own name. A renamed project goes to the end of `names` (the newest survives NAMES_MAX).
 */
export function applyProjectsUpdate(prev: ProjectPrefs, u: ProjectsUpdate): ProjectPrefs {
  let pinned = prev.pinned;
  if (u.pinned) {
    const seen = new Set<string>();
    pinned = [];
    for (const p of u.pinned) {
      if (seen.has(rootKey(p))) continue;
      seen.add(rootKey(p));
      pinned.push(p);
    }
  }
  let names = prev.names;
  if (u.name) {
    const k = rootKey(u.name.root);
    const kept = Object.entries(prev.names).filter(([r]) => rootKey(r) !== k);
    const n = u.name.name === null ? '' : cleanName(u.name.name);
    if (n && n !== path.basename(u.name.root)) kept.push([u.name.root, n]);
    names = Object.fromEntries(kept.slice(-NAMES_MAX));
  }
  return { pinned, names };
}

/**
 * The file with a copy in memory: the server takes the names on every state it sends and for every session of another
 * project; the file is read again only after it changed on disk (a second server, a hand edit).
 */
export class ProjectPrefsStore {
  private cache: { mtime: number; size: number; prefs: ProjectPrefs } | null = null;

  constructor(readonly file: string) {}

  get(): ProjectPrefs {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      this.cache = null;
      return none();
    }
    if (this.cache && this.cache.mtime === st.mtimeMs && this.cache.size === st.size) return this.cache.prefs;
    const prefs = readProjects(this.file);
    this.cache = { mtime: st.mtimeMs, size: st.size, prefs };
    return prefs;
  }

  /** Writes the update atomically; throws when the file cannot be written (→ 500, nothing changed). */
  update(u: ProjectsUpdate): ProjectPrefs {
    const next = applyProjectsUpdate(this.get(), u);
    writeFileAtomic(this.file, JSON.stringify(next, null, 2) + '\n');
    try {
      const st = fs.statSync(this.file);
      this.cache = { mtime: st.mtimeMs, size: st.size, prefs: next };
    } catch {
      this.cache = null;
    }
    return next;
  }

  /** What the board calls the project: its own name, else its folder's. */
  name(root: string): string {
    const k = rootKey(root);
    for (const [r, n] of Object.entries(this.get().names)) if (rootKey(r) === k) return n;
    return path.basename(root);
  }
}
