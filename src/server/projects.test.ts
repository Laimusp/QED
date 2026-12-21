import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PINNED_MAX, PROJECT_NAME_MAX } from '../shared/api.js';
import { applyProjectsUpdate, cleanName, NAMES_MAX, parseProjectsUpdate, prefsFromRaw, ProjectPrefsStore, projectsNextTo, readProjects } from './projects.js';

const A = path.resolve(os.tmpdir(), 'qed-a');
const B = path.resolve(os.tmpdir(), 'qed-b');
const C = path.resolve(os.tmpdir(), 'qed-c');
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-projects-'));
  dirs.push(d);
  return path.join(d, 'projects.json');
}

describe('T-076: ~/.qed/projects.json — pinned projects and own names', () => {
  it('the file next to the recent list: recent.json → projects.json, a test’s <x>-recent.json → <x>-projects.json', () => {
    expect(projectsNextTo(path.join('h', 'recent.json'))).toBe(path.join('h', 'projects.json'));
    expect(projectsNextTo(path.join('h', 'qed-дом-1-recent.json'))).toBe(path.join('h', 'qed-дом-1-projects.json'));
    expect(projectsNextTo(path.join('h', 'list.json'))).toBe(path.join('h', 'list-projects.json'));
  });

  it('a broken or hand-edited file reads as what parses: relative paths, repeats, odd values and empty names skipped', () => {
    expect(prefsFromRaw(null)).toEqual({ pinned: [], names: {} });
    expect(prefsFromRaw([A])).toEqual({ pinned: [], names: {} });
    expect(prefsFromRaw({ pinned: [A, 'rel\\x', 5, A, B], names: { [A]: '  Моя\nдоска ', rel: 'x', [B]: '   ', [C]: 7 } })).toEqual({ pinned: [A, B], names: { [A]: 'Моя доска' } });
    const many = Array.from({ length: PINNED_MAX + 5 }, (_, i) => path.resolve(os.tmpdir(), `p${i}`));
    expect(prefsFromRaw({ pinned: many }).pinned).toHaveLength(PINNED_MAX);
    const file = tmpFile();
    fs.writeFileSync(file, '{ not json');
    expect(readProjects(file)).toEqual({ pinned: [], names: {} });
    expect(readProjects(path.join(path.dirname(file), 'none.json'))).toEqual({ pinned: [], names: {} });
  });

  it('a name is one line of at most PROJECT_NAME_MAX characters — whole characters, not UTF-16 halves', () => {
    expect(cleanName(' a\t\tb\r\nc ')).toBe('a b c');
    const long = '🙂'.repeat(PROJECT_NAME_MAX + 3);
    expect(Array.from(cleanName(long))).toHaveLength(PROJECT_NAME_MAX);
    expect(cleanName(long).endsWith('\ud83d')).toBe(false);
  });

  it('PATCH body: refusals in plain words; paths resolved', () => {
    expect(parseProjectsUpdate([])).toMatch(/ожидался объект/);
    expect(parseProjectsUpdate({ pinned: A })).toMatch(/список папок/);
    expect(parseProjectsUpdate({ pinned: ['qed'] })).toMatch(/не полный путь/);
    expect(parseProjectsUpdate({ pinned: Array.from({ length: PINNED_MAX + 1 }, () => A) })).toMatch(new RegExp(`не больше ${PINNED_MAX}`));
    expect(parseProjectsUpdate({ name: 'x' })).toMatch(/объект \{ root, name \}/);
    expect(parseProjectsUpdate({ name: { root: 'qed', name: 'x' } })).toMatch(/полный путь/);
    expect(parseProjectsUpdate({ name: { root: A, name: 5 } })).toMatch(/строка или null/);
    expect(parseProjectsUpdate({ pinned: [`${A}${path.sep}`], name: { root: B, name: null } })).toEqual({ pinned: [A], name: { root: B, name: null } });
    expect(parseProjectsUpdate({})).toEqual({});
  });

  it('an update: the pinned list replaced (repeats dropped), a name set, cleared by null, by "" or by the folder’s own name', () => {
    let p = applyProjectsUpdate({ pinned: [A], names: {} }, { pinned: [B, A, B] });
    expect(p).toEqual({ pinned: [B, A], names: {} });
    p = applyProjectsUpdate(p, { name: { root: A, name: ' Доска ' } });
    expect(p.names).toEqual({ [A]: 'Доска' });
    p = applyProjectsUpdate(p, { name: { root: B, name: 'Второй' } });
    // a renamed project goes last: the newest names survive NAMES_MAX
    p = applyProjectsUpdate(p, { name: { root: A, name: 'Доска 2' } });
    expect(Object.keys(p.names)).toEqual([B, A]);
    expect(applyProjectsUpdate(p, { name: { root: A, name: null } }).names).toEqual({ [B]: 'Второй' });
    expect(applyProjectsUpdate(p, { name: { root: A, name: '  ' } }).names).toEqual({ [B]: 'Второй' });
    expect(applyProjectsUpdate(p, { name: { root: A, name: path.basename(A) } }).names).toEqual({ [B]: 'Второй' });
    expect(applyProjectsUpdate(p, {}).pinned).toBe(p.pinned);
    let big = { pinned: [], names: {} as Record<string, string> };
    for (let i = 0; i <= NAMES_MAX; i++) big = applyProjectsUpdate(big, { name: { root: path.resolve(os.tmpdir(), `n${i}`), name: `имя ${i}` } });
    expect(Object.keys(big.names)).toHaveLength(NAMES_MAX);
    expect(big.names[path.resolve(os.tmpdir(), 'n0')]).toBeUndefined();
  });

  it('the store: written atomically, read again only after the file changed on disk; the name — own, else the folder’s', () => {
    const file = tmpFile();
    const store = new ProjectPrefsStore(file);
    expect(store.get()).toEqual({ pinned: [], names: {} });
    expect(store.name(A)).toBe('qed-a');
    const p = store.update({ pinned: [A], name: { root: A, name: 'Доска' } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(p);
    expect(store.get()).toBe(store.get());
    expect(store.name(A)).toBe('Доска');
    // a second server (or a hand edit) wrote the file: read again
    fs.writeFileSync(file, JSON.stringify({ pinned: [B, A], names: { [B]: 'Другой' } }));
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    expect(store.get()).toEqual({ pinned: [B, A], names: { [B]: 'Другой' } });
    expect(store.name(A)).toBe('qed-a');
    fs.rmSync(file);
    expect(store.get()).toEqual({ pinned: [], names: {} });
  });
});
