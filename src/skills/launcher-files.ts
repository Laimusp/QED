/** The desktop can be shared by multiple QED installations. Keep the two original file
 * fingerprints in the installation directory, bound to this installation and destination. */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LAUNCHER_FILES = 'QED.exe.launchers.json';
type Kind = 'cmd' | 'lnk';
type Snapshot = Buffer | undefined | null; // absent: undefined, unverifiable: null

function read(file: string): Snapshot {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return undefined;
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > 4 * 1024 * 1024) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/** Check the file again after moving it aside. Never replace a file that arrived meanwhile. */
function replace(file: string, before: Buffer | undefined, after?: Buffer): boolean {
  if (after && before?.equals(after)) return !!read(file)?.equals(before);
  if (!before && !after) return true;
  const saved = `${file}.tmp-${randomUUID()}`;
  const staged = saved + '.new';
  let moved = false;
  let applied = false;
  try {
    if (after) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(staged, after, { flag: 'wx' });
    }
    if (before) {
      if (!read(file)?.equals(before)) return false;
      fs.renameSync(file, saved);
      moved = true;
      if (!read(saved)?.equals(before)) return false;
    }
    if (after) fs.copyFileSync(staged, file, fs.constants.COPYFILE_EXCL);
    applied = true;
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    if (moved) {
      if (applied) fs.unlinkSync(saved);
      else if (read(file) === undefined) fs.renameSync(saved, file);
      else throw new Error('Файл изменился во время установки → проверь сохранённую копию ' + saved);
    }
    if (after) fs.rmSync(staged, { force: true });
  }
}

export class LauncherFiles {
  private readonly file: string;
  private readonly original: Snapshot;
  private readonly hashes: Partial<Record<Kind, string>> = {};

  constructor(private readonly root: string) {
    this.file = path.join(root, LAUNCHER_FILES);
    this.original = read(this.file);
    if (!this.original) return;
    try {
      const data = JSON.parse(this.original.toString('utf8'));
      if (data.version !== 1) throw new Error();
      for (const key of ['cmd', 'lnk'] as const) {
        if (data[key] === undefined) continue;
        if (typeof data[key] !== 'string' || !/^[0-9a-f]{64}$/.test(data[key])) throw new Error();
        this.hashes[key] = data[key];
      }
    } catch {
      this.original = null;
    }
  }

  private hash(file: string, data: Buffer): string {
    return createHash('sha256').update(this.root.toLowerCase()).update('\0').update(file.toLowerCase()).update('\0').update(data).digest('hex');
  }

  inspect(kind: Kind, file: string): Snapshot {
    if (this.original === null) return null;
    const data = read(file);
    if (data && this.hashes[kind] !== this.hash(file, data)) return null;
    return data;
  }

  apply(kind: Kind, file: string, before: Buffer | undefined, after?: Buffer): boolean {
    if (!replace(file, before, after)) return false;
    if (after) this.hashes[kind] = this.hash(file, after);
    else delete this.hashes[kind];
    return true;
  }

  save(uninstall: boolean): void {
    if (this.original === null) return;
    const data = !uninstall && Object.keys(this.hashes).length ? Buffer.from(JSON.stringify({ version: 1, ...this.hashes }) + '\n') : undefined;
    if (!replace(this.file, this.original, data)) throw new Error('Изменился список файлов запуска → проверь ' + this.file);
  }
}
