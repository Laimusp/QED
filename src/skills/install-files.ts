/** Paths in the manifest are relative to the Claude home. Only files installed by us belong to us. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SkillName, StyleAction } from './install.js';

export const INSTALL_MANIFEST = '.qed-install.json';
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Change = { key: string; before?: string; after?: Buffer };

function partsOf(key: string): string[] {
  const parts = key.split('/');
  if (parts.some(p => !p || p === '.' || /[. ]$|[\\:\0]/.test(p))) throw new Error('Недопустимый путь установки QED');
  return parts;
}

/** Never follow a symlink or a Windows junction, including in an intermediate component. */
function inspect(home: string, key: string): string | undefined {
  let file = home;
  const parts = partsOf(key);
  for (const [i, name] of parts.entries()) {
    file = path.join(file, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return undefined;
    if (st.isSymbolicLink() || !(i + 1 === parts.length ? st.isFile() : st.isDirectory())) return 'foreign';
  }
  return digest(fs.readFileSync(file));
}

export class InstallFiles {
  private readonly previous = new Map<string, string>();
  private readonly next = new Map<string, string>();
  private readonly changes: Change[] = [];
  private readonly manifestHash?: string;
  readonly kept: string[] = [];

  constructor(private readonly home: string, skills: readonly SkillName[], styles: readonly string[], private readonly uninstall: boolean) {
    const file = path.join(home, INSTALL_MANIFEST);
    this.manifestHash = inspect(home, INSTALL_MANIFEST);
    if (!this.manifestHash) return;
    try {
      if (this.manifestHash === 'foreign') throw new Error();
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw?.version !== 1 || !raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) throw new Error();
      for (const [key, hash] of Object.entries(raw.files)) {
        const [dir, name, ...rest] = partsOf(key);
        const allowed = dir === 'skills' && skills.includes(name as SkillName) && rest.length || styles.includes(key);
        if (!allowed || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error();
        this.previous.set(key, hash);
      }
    } catch {
      throw new Error('Не удалось проверить список файлов QED → проверь ' + file);
    }
  }

  private plan(key: string, source?: string): StyleAction {
    const before = inspect(this.home, key);
    const previous = this.previous.get(key);
    if (before && before !== previous) {
      this.kept.push(key);
      // Keep the baseline, never adopt a user's changes as the new factory copy.
      if (previous && source) this.next.set(key, previous);
      return 'kept';
    }
    if (!source) {
      if (!before) return 'absent';
      this.changes.push({ key, before });
      return 'removed';
    }
    const after = fs.readFileSync(source);
    const hash = digest(after);
    this.next.set(key, hash);
    if (before === hash) return 'unchanged';
    this.changes.push({ key, before, after });
    return before ? 'updated' : 'copied';
  }

  style(key: string, src: string): StyleAction {
    return this.plan(key, this.uninstall ? undefined : src);
  }

  skill(name: SkillName, src: string): StyleAction {
    const prefix = 'skills/' + name + '/';
    const sources = new Map<string, string>();
    const walk = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, prefix + entry.name + '/');
        else if (entry.isFile()) sources.set(prefix + entry.name, file);
        else throw new Error('Ожидался файл навыка QED — ' + file);
      }
    };
    if (!this.uninstall) walk(src, prefix);
    const keys = new Set([...sources.keys(), ...[...this.previous.keys()].filter(k => k.startsWith(prefix))]);
    const actions = [...keys].map(key => this.plan(key, sources.get(key)));
    if (actions.includes('kept')) return 'kept';
    if (this.uninstall) {
      if (actions.includes('removed')) return 'removed';
      return fs.existsSync(path.join(this.home, 'skills', name)) ? 'kept' : 'absent';
    }
    if (actions.every(a => a === 'copied')) return 'copied';
    return actions.every(a => a === 'unchanged') ? 'unchanged' : 'updated';
  }

  /** Commit the manifest last. Save previous files until all writes (including settings) succeed. */
  apply(settings?: { key: string; original?: Buffer; text: string }): void {
    if (settings) this.changes.push({ key: settings.key, before: settings.original && digest(settings.original), after: Buffer.from(settings.text) });
    const data = Buffer.from(JSON.stringify({ version: 1, files: Object.fromEntries([...this.next].sort()) }, null, 2) + '\n');
    const after = this.uninstall ? undefined : data;
    if (this.manifestHash !== (after && digest(after))) this.changes.push({ key: INSTALL_MANIFEST, before: this.manifestHash, after });
    if (!this.changes.length) return;
    const tmp = fs.mkdtempSync(path.join(this.home, '.qed-install-'));
    const undo: Array<() => void> = [];
    const empty = new Set<string>();
    let preserve = false;
    try {
      for (const [i, change] of this.changes.entries()) {
        const { key, before, after } = change;
        const file = path.join(this.home, key);
        const saved = path.join(tmp, String(i));
        const conflict = () => new Error('Файл изменился во время установки QED — ' + file);
        if (inspect(this.home, key) !== before) throw conflict();
        if (before) {
          fs.renameSync(file, saved);
          undo.push(() => {
            if (fs.lstatSync(file, { throwIfNoEntry: false })) throw conflict();
            fs.renameSync(saved, file);
          });
          if (inspect(tmp, String(i)) !== before) throw conflict();
        }
        if (after) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const staged = saved + '.new';
          fs.writeFileSync(staged, after, { mode: 0o600, flag: 'wx' });
          fs.copyFileSync(staged, file, fs.constants.COPYFILE_EXCL);
          undo.push(() => {
            if (inspect(this.home, key) !== digest(after)) throw conflict();
            fs.unlinkSync(file);
          });
        } else if (key.startsWith('skills/')) {
          for (let d = path.dirname(file); d !== path.join(this.home, 'skills'); d = path.dirname(d)) empty.add(d);
        }
      }
    } catch (e) {
      for (const restore of undo.reverse()) {
        try { restore(); } catch { preserve = true; }
      }
      if (preserve) throw new Error('Не все файлы удалось восстановить → проверь резервные копии в ' + tmp, { cause: e });
      throw e;
    } finally {
      if (!preserve) fs.rmSync(tmp, { recursive: true, force: true });
    }
    // Never delete a directory containing anything else, even a single untracked template.
    for (const dir of [...empty].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dir); } catch { /* not empty, or still in use */ }
    }
  }
}
