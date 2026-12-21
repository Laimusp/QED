/** The wizard reads before prompting. Never replace a file edited while the questions were open. */
import fs from 'node:fs';
import path from 'node:path';
import { ValidationFailure } from '../../cli.js';
import { writeFileAtomic } from '../../shared/store.js';

type Raw = Record<string, unknown>;
export interface SetupFile {
  path: string;
  before: string | null;
  raw: Raw;
}

function read(file: string): string | null {
  try {
    // Keep the original BOM for rollback and reject invalid bytes before writing a partial configuration.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Не удалось прочитать ${file} → проверь доступ к файлу`);
  }
}

export function readSetupFile(file: string): SetupFile {
  const before = read(file);
  if (before === null) return { path: file, before, raw: {} };
  try {
    const raw = JSON.parse(before.replace(/^\uFEFF/, ''));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { path: file, before, raw };
  } catch {
    // Syntax errors can include the part of the file that contains a secret.
  }
  throw new ValidationFailure([`Не удалось разобрать ${file} → исправь JSON и повтори настройку`]);
}

export function change(file: SetupFile, value: Raw) {
  const changed = JSON.stringify(file.raw) !== JSON.stringify(value);
  return { ...file, changed, after: JSON.stringify(value, null, 2) + '\n' };
}

function checkCurrent(file: SetupFile): void {
  if (read(file.path) !== file.before) throw new ValidationFailure(['Настройки изменились в другом окне → запусти qed setup ещё раз']);
}

/** Commit the device listener last. If it cannot be saved, undo our own settings change only. */
export function saveSetup(settings: ReturnType<typeof change>, remote: ReturnType<typeof change>): void {
  if (!settings.changed && !remote.changed) return;
  try {
    saveLocked(settings, remote);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (!code) throw e;
    throw new Error(`Не удалось сохранить настройки → проверь место на диске и права на папку ${path.dirname(settings.path)} (${code})`);
  }
}

function saveLocked(settings: ReturnType<typeof change>, remote: ReturnType<typeof change>): void {
  const dir = path.dirname(settings.path);
  const lock = path.join(dir, 'setup.lock');
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new ValidationFailure([`Другое окно сохраняет настройки → повтори позже. После сбоя проверь процесс из ${lock} и удали файл, если процесс уже не работает`]);
  }
  try {
    checkCurrent(remote);
    checkCurrent(settings);
    if (settings.changed) writeFileAtomic(settings.path, settings.after, { mode: 0o600 });
    if (!remote.changed) return;
    try {
      checkCurrent(remote);
      writeFileAtomic(remote.path, remote.after, { mode: 0o600 });
    } catch (e) {
      if (settings.changed && read(settings.path) === settings.after) {
        try {
          if (settings.before === null) fs.unlinkSync(settings.path);
          else writeFileAtomic(settings.path, settings.before, { mode: 0o600 });
        } catch {
          throw new Error(`Доступ с устройств не сохранён. Не удалось вернуть прежние настройки → проверь ${settings.path}`);
        }
      }
      throw e;
    }
  } finally {
    fs.unlinkSync(lock);
  }
}
