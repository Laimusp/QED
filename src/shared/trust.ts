/**
 * Commands of a project's `.qed/config.yaml` that QED runs by itself — `merge.checks` (on the merge result: «Готово»,
 * the board's merge queue) and `release.command` (after the merge) — run only once the person allowed them on this PC
 * (T-185, N2). The config is a file of the repo: a cloned project brought commands of its author, and «Готово» ran them
 * with no question. What is allowed is kept outside the repo, in `~/.qed/trusted.json`: per project (its main checkout)
 * the sha256 of each allowed command with its kind — a new or changed command is a new hash and waits for the person.
 *
 * Allowed: «Разрешить» on the board (the server, `POST /api/trust`), and `qed release set` — the release a person asked
 * Claude for on this PC. A command still waiting stops what would run it: the merge waits in the board's queue, the
 * release ends «не выложено» at the step {@link TRUST_STEP} and the board runs it again once the command is allowed.
 *
 * A missing or broken file means nothing is allowed; the file is written atomically, other projects' entries kept.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectCommand, TrustKind } from './api.js';
import type { QedConfig } from './schema.js';
import { qedHome } from './settings.js';
import { writeFileAtomic } from './store.js';

export type { ProjectCommand, TrustKind };

/** The step of a release that did not run: its command is not allowed yet (the card: «не выложено — шаг «…»»). */
export const TRUST_STEP = 'разрешение команды';

export function trustFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(qedHome(env), 'trusted.json');
}

/** The key of a project: its main checkout, absolute; on Windows in one case (`C:\X` and `c:\x` are one folder). */
export function projectKey(root: string): string {
  const abs = path.resolve(root);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function commandHash(c: ProjectCommand): string {
  return createHash('sha256').update(`${c.kind}\0${c.command}`).digest('hex');
}

/** The commands of the config QED would run: each check of `merge`, the release command when the mode is `command`. */
export function projectCommands(cfg: Pick<QedConfig, 'merge' | 'release'>): ProjectCommand[] {
  const out: ProjectCommand[] = cfg.merge.checks.map((command) => ({ kind: 'merge' as const, command }));
  if (cfg.release.mode === 'command' && cfg.release.command) out.push({ kind: 'release', command: cfg.release.command });
  return out;
}

type Store = { projects: Record<string, Record<string, string>> };

function readStore(file: string): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { projects?: unknown }).projects : null;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { projects: {} };
    const projects: Store['projects'] = {};
    for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const hashes: Record<string, string> = {};
      for (const [h, at] of Object.entries(v as Record<string, unknown>)) if (/^[0-9a-f]{64}$/.test(h) && typeof at === 'string') hashes[h] = at;
      projects[k] = hashes;
    }
    return { projects };
  } catch {
    return { projects: {} };
  }
}

/** The commands of `cmds` the person has not allowed in the project `root` (its main checkout), in their order. */
export function untrustedCommands(root: string, cmds: readonly ProjectCommand[], file: string = trustFile()): ProjectCommand[] {
  if (!cmds.length) return [];
  const allowed = readStore(file).projects[projectKey(root)] ?? {};
  return cmds.filter((c) => !allowed[commandHash(c)]);
}

/** Allows `cmds` in the project `root` (its main checkout); the number newly allowed. */
export function trustCommands(root: string, cmds: readonly ProjectCommand[], file: string = trustFile()): number {
  if (!cmds.length) return 0;
  const store = readStore(file);
  const key = projectKey(root);
  const mine = { ...(store.projects[key] ?? {}) };
  const now = new Date().toISOString();
  let added = 0;
  for (const c of cmds) {
    const h = commandHash(c);
    if (mine[h]) continue;
    mine[h] = now;
    added++;
  }
  if (!added) return 0;
  store.projects[key] = mine;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(store, null, 2)}\n`);
  return added;
}

/** «проверка слияния «npm test»», «выкладка «node x.mjs»» — a command in words. */
export function commandWords(c: ProjectCommand): string {
  return `${c.kind === 'merge' ? 'проверка слияния' : 'выкладка'} «${c.command}»`;
}

/** Why a merge or a release waits: one line for people, «что не так → что сделать». */
export function untrustedLine(cmds: readonly ProjectCommand[]): string {
  const list = cmds.slice(0, 3).map(commandWords).join(', ');
  const more = cmds.length > 3 ? ` и ещё ${cmds.length - 3}` : '';
  return `команды проекта из .qed/config.yaml не разрешены на этом ПК: ${list}${more} → разреши их на доске`;
}
