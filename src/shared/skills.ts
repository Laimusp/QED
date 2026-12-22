/**
 * Shared built-in skills & style management (T-351):
 * - filters `/qed-visual` references out of the «СДВГ» output style when `qed-visual` is disabled;
 * - owns `.qed-install.json` manifest-tracked syncing of `~/.claude/skills/<name>` and `~/.claude/output-styles/`
 *   so both `qed install` (`src/skills/install.ts`) and live settings toggles (`src/server/app.ts`) share one
 *   ownership-safe, lock-protected, atomic implementation without cross-module imports.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_SKILLS, isOptionalSkill, type BuiltinSkillName, type OptionalSkillName } from './api.js';
import { PACKAGE_ROOT } from './self.js';

export const INSTALL_MANIFEST = '.qed-install.json';

/** Both optional styles follow the same ownership checks as the skills. */
export const STYLE_FILES = [
  { file: 'qed-sdvg.md', label: 'СДВГ' },
  { file: 'sut.md', label: 'Суть' },
] as const;
export const STYLES_DIR = 'output-styles';

/** `kept` — a file of the person's own stays as it is (a starter style, `STYLE_FILES`). */
export type StyleAction = 'copied' | 'updated' | 'unchanged' | 'kept' | 'removed' | 'absent';
export type SkillAction = StyleAction;

export interface SkillChange {
  name: BuiltinSkillName;
  path: string;
  action: SkillAction;
}
export interface StyleChange {
  file: string;
  /** the style's name for a person: «СДВГ», «Суть» */
  label: string;
  path: string;
  action: StyleAction;
}

/** env QED_CLAUDE_HOME → env CLAUDE_CONFIG_DIR → ~/.claude */
export function claudeHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.QED_CLAUDE_HOME || env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
}

/**
 * Strips references to disabled optional skills (specifically `/qed-visual`) from an output style's text (T-351).
 * Byte-for-byte identity when `qed-visual` is enabled so shipped files and user styles stay untouched.
 */
export function filterStyleForSkills(text: string, disabledSkills: readonly OptionalSkillName[] = []): string {
  if (!disabledSkills.includes('qed-visual')) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text
    .split(/\r?\n/)
    .filter((line) => !/\/?qed-visual\b/i.test(line))
    .join(eol);
}

/** Applies style filtering for a specific style file (`qed-sdvg.md`). */
export function renderStyleFile(file: string, raw: Buffer, disabledSkills: readonly OptionalSkillName[] = []): Buffer {
  if (file !== 'qed-sdvg.md' || !disabledSkills.includes('qed-visual')) return raw;
  return Buffer.from(filterStyleForSkills(raw.toString('utf8'), disabledSkills), 'utf8');
}

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Change = { key: string; before?: string; after?: Buffer };

function partsOf(key: string): string[] {
  const parts = key.split('/');
  if (parts.some((p) => !p || p === '.' || /[. ]$|[\\:\0]/.test(p))) throw new Error('Недопустимый путь установки QED');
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

  constructor(private readonly home: string, skills: readonly BuiltinSkillName[], styles: readonly string[], private readonly uninstall: boolean) {
    const file = path.join(home, INSTALL_MANIFEST);
    this.manifestHash = inspect(home, INSTALL_MANIFEST);
    if (!this.manifestHash) return;
    try {
      if (this.manifestHash === 'foreign') throw new Error();
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw?.version !== 1 || !raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) throw new Error();
      for (const [key, hash] of Object.entries(raw.files)) {
        const [dir, name, ...rest] = partsOf(key);
        const allowed = (dir === 'skills' && skills.includes(name as BuiltinSkillName) && rest.length) || styles.includes(key);
        if (!allowed || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error();
        this.previous.set(key, hash);
      }
    } catch {
      throw new Error('Не удалось проверить список файлов QED → проверь ' + file);
    }
  }

  private plan(key: string, after?: Buffer, preManifestShipped?: Buffer): StyleAction {
    const before = inspect(this.home, key);
    const previous = this.previous.get(key);
    const afterHash = after ? digest(after) : undefined;
    const shippedHash = preManifestShipped ? digest(preManifestShipped) : undefined;
    // Upgrade from a pre-manifest installation: only a byte-for-byte copy of our shipped file (never a symlink/junction
    // or a user-edited file) is recognized as QED's own during install or skill toggling (never on --uninstall).
    const preManifestMatch =
      !this.uninstall &&
      !this.manifestHash &&
      !!before &&
      before !== 'foreign' &&
      ((afterHash !== undefined && before === afterHash) || (shippedHash !== undefined && before === shippedHash));

    if (before && before !== previous && !preManifestMatch) {
      this.kept.push(key);
      // Keep the baseline, never adopt a user's changes as the new factory copy.
      if (previous && !this.uninstall) this.next.set(key, previous);
      return 'kept';
    }
    if (!after) {
      if (!before) return 'absent';
      this.changes.push({ key, before });
      return 'removed';
    }
    const hash = afterHash!;
    this.next.set(key, hash);
    if (before === hash) return 'unchanged';
    this.changes.push({ key, before, after });
    return before ? 'updated' : 'copied';
  }

  style(key: string, src: string, transform?: (raw: Buffer) => Buffer, remove = this.uninstall): StyleAction {
    if (remove) return this.plan(key, undefined);
    const raw = fs.readFileSync(src);
    const after = transform ? transform(raw) : raw;
    return this.plan(key, after, raw);
  }

  skill(name: BuiltinSkillName, src: string, remove = this.uninstall): StyleAction {
    const prefix = 'skills/' + name + '/';
    const sources = new Map<string, string>();
    const walk = (dir: string, relPrefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file, relPrefix + entry.name + '/');
        else if (entry.isFile()) sources.set(relPrefix + entry.name, file);
        else throw new Error('Ожидался файл навыка QED — ' + file);
      }
    };
    const shippedForMatch = new Map<string, Buffer>();
    if (!remove) {
      walk(src, prefix);
    } else if (!this.uninstall && !this.manifestHash && fs.statSync(src, { throwIfNoEntry: false })?.isDirectory()) {
      const tmp = new Map<string, string>();
      const walkSafe = (dir: string, relPrefix: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walkSafe(file, relPrefix + entry.name + '/');
          else if (entry.isFile()) tmp.set(relPrefix + entry.name, file);
        }
      };
      walkSafe(src, prefix);
      for (const [k, file] of tmp) shippedForMatch.set(k, fs.readFileSync(file));
    }
    const keys = new Set([
      ...sources.keys(),
      ...[...this.previous.keys()].filter((k) => k.startsWith(prefix)),
      ...shippedForMatch.keys(),
    ]);
    const actions = [...keys].map((key) =>
      this.plan(key, sources.has(key) ? fs.readFileSync(sources.get(key)!) : undefined, shippedForMatch.get(key)),
    );
    if (actions.includes('kept')) return 'kept';
    if (remove) {
      if (actions.includes('removed')) return 'removed';
      return fs.existsSync(path.join(this.home, 'skills', name)) ? 'kept' : 'absent';
    }
    if (actions.every((a) => a === 'copied')) return 'copied';
    return actions.every((a) => a === 'unchanged') ? 'unchanged' : 'updated';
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
        const { key, before, after: nextBytes } = change;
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
        if (nextBytes) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const staged = saved + '.new';
          fs.writeFileSync(staged, nextBytes, { mode: 0o600, flag: 'wx' });
          fs.copyFileSync(staged, file, fs.constants.COPYFILE_EXCL);
          undo.push(() => {
            if (inspect(this.home, key) !== digest(nextBytes)) throw conflict();
            fs.unlinkSync(file);
          });
        } else if (key.startsWith('skills/')) {
          for (let d = path.dirname(file); d !== path.join(this.home, 'skills'); d = path.dirname(d)) empty.add(d);
        }
      }
    } catch (e) {
      for (const restore of undo.reverse()) {
        try {
          restore();
        } catch {
          preserve = true;
        }
      }
      if (preserve) throw new Error('Не все файлы удалось восстановить → проверь резервные копии в ' + tmp, { cause: e });
      throw e;
    } finally {
      if (!preserve) fs.rmSync(tmp, { recursive: true, force: true });
    }
    // Never delete a directory containing anything else, even a single untracked template.
    for (const dir of [...empty].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* not empty, or still in use */
      }
    }
  }
}

export interface SyncClaudeSkillsOptions {
  disabledSkills: readonly OptionalSkillName[];
  claudeHome?: string;
  skillsSource?: string;
  stylesSource?: string;
  env?: NodeJS.ProcessEnv;
  /** When true, skip if QED has never installed skills/styles in claudeHome (avoids creating ~/.claude on Codex/Agy-only PCs). */
  onlyIfInstalled?: boolean;
}

export interface SyncClaudeSkillsResult {
  skipped: boolean;
  skills: SkillChange[];
  styles: StyleChange[];
  keptFiles: string[];
}

function hasClaudeQedInstall(home: string): boolean {
  if (!fs.existsSync(home)) return false;
  if (fs.existsSync(path.join(home, INSTALL_MANIFEST))) return true;
  for (const name of BUILTIN_SKILLS) {
    if (fs.existsSync(path.join(home, 'skills', name))) return true;
  }
  for (const { file } of STYLE_FILES) {
    if (fs.existsSync(path.join(home, STYLES_DIR, file))) return true;
  }
  return false;
}

/**
 * Synchronizes `~/.claude/skills/<name>` and `~/.claude/output-styles/` with the current `disabled_skills` list (T-351).
 * Removes disabled QED-managed skills, restores enabled ones, strips or restores `/qed-visual` in managed `qed-sdvg.md`,
 * and leaves user skills, user edits, hooks, and the Windows launcher completely untouched.
 */
export function syncClaudeSkills(opts: SyncClaudeSkillsOptions): SyncClaudeSkillsResult {
  const home = path.resolve(opts.claudeHome ?? claudeHomeDir(opts.env));
  if (opts.onlyIfInstalled && !hasClaudeQedInstall(home)) {
    return { skipped: true, skills: [], styles: [], keptFiles: [] };
  }
  const skillsSource = opts.skillsSource ?? path.join(PACKAGE_ROOT, 'skills');
  const stylesSource = opts.stylesSource ?? path.join(PACKAGE_ROOT, STYLES_DIR);
  const disabled = [...new Set(opts.disabledSkills.filter(isOptionalSkill))];
  const disabledSet = new Set<string>(disabled);

  fs.mkdirSync(home, { recursive: true });
  const lock = path.join(home, '.qed-install.lock');
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Возможна другая установка QED → проверь процесс, указанный в ' + lock);
    }
    throw e;
  }
  try {
    const files = new InstallFiles(
      home,
      BUILTIN_SKILLS,
      STYLE_FILES.map((s) => STYLES_DIR + '/' + s.file),
      false,
    );
    const skills: SkillChange[] = BUILTIN_SKILLS.map((name) => {
      const src = path.join(skillsSource, name);
      const remove = disabledSet.has(name);
      if (!remove && !fs.statSync(path.join(src, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`навык ${name} не найден в пакете QED — ничего не изменено (${src})`);
      }
      return { name, path: path.join(home, 'skills', name), action: files.skill(name, src, remove) };
    });
    const styles: StyleChange[] = STYLE_FILES.map(({ file, label }) => {
      const src = path.join(stylesSource, file);
      if (!fs.statSync(src, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`стиль ответов «${label}» не найден в пакете QED — ничего не изменено (${src})`);
      }
      return {
        file,
        label,
        path: path.join(home, STYLES_DIR, file),
        action: files.style(STYLES_DIR + '/' + file, src, (raw) => renderStyleFile(file, raw, disabled), false),
      };
    });
    files.apply();
    return { skipped: false, skills, styles, keptFiles: files.kept };
  } finally {
    fs.unlinkSync(lock);
  }
}
