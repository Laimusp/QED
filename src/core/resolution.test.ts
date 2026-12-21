import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commit, currentTree, git, gitOk, headHash, worktreeAdd } from '../shared/git.js';
import { trustCommands } from '../shared/trust.js';
import { mergeBatch, mergeTaskBranch } from './merge.js';
import { acceptLoss, acceptSession, checkResolutions, proveResolution, unresolved } from './resolution-proof.js';
import { resolutionCases } from './resolution.js';
import { makeRepo, isolateHome, writeFile } from './testkit.js';

const id = 'T-001', file = 'service.cjs', check = 'node behavior.cjs';
let restore: () => void;
beforeEach(() => { restore = isolateHome(); });
afterEach(() => restore());

function history(base: string, ours: string, theirs: string, resolved: string, test: string) {
  const main = makeRepo();
  fs.appendFileSync(path.join(main, '.qed', 'config.yaml'), 'merge:\n  checks:\n    - node behavior.cjs\n  link: []\n');
  writeFile(main, file, base);
  writeFile(main, 'behavior.cjs', test);
  commit(main, 'начало');
  const wt = path.join(main, '.qed', 'wt', id);
  worktreeAdd(main, wt, 'qed/' + id);
  writeFile(wt, file, ours);
  commit(wt, 'левая сторона');
  writeFile(main, file, theirs);
  commit(main, 'правая сторона');
  const head = headHash(main)!;
  expect(git(['merge', '--no-commit', head], wt).code).toBe(1);
  writeFile(wt, file, resolved);
  gitOk(['add', '--', file], wt);
  gitOk(['commit', '-m', 'объединение'], wt);
  const tip = headHash(wt)!;
  const candidate = (text: string) => {
    writeFile(wt, file, text);
    try { return gitOk(['commit-tree', currentTree(wt), '-p', tip, '-m', 'вариант'], wt); }
    finally { writeFile(wt, file, resolved); }
  };
  return { main, wt, head, tip, candidate };
}

// ~50 git processes a case (a repo, two sides, a merge, three replays): 3–9 s alone, but the full run under a PC short of
// memory spawned each 40× slower (110 s, merge check of T-293, 28.11) — the limit only catches a hang
describe('проверка спорного участка в результате слияния', { timeout: 300_000 }, () => {
  it('T-251: offered level and single combined command are proved together on the checked tree and its negative control', () => {
    const body = (lines: string[]) => ['module.exports = (model, want, offered, send) => {', ...lines.map((s) => '  ' + s), '};', ''].join('\n');
    const result = body(['const level = offered.includes(want) ? want : offered[0];', 'send(model, level);']);
    const test = [
      "const calls = []; require('./service.cjs')('flash', 'xhigh', ['high'], (...args) => calls.push(args));",
      "if (JSON.stringify(calls) !== JSON.stringify([['flash','high']])) throw Error('wrong offered level or command count');",
    ].join('\n');
    const { main, head, tip, candidate } = history(body(['send(model);']), body(['send(model, want);']),
      body(['send(model);', 'send(offered.includes(want) ? want : offered[0]);']), result, test);
    const find = (at: string) => unresolved(main, main, id, head, tip, at, () => false);
    const [c] = find(tip);
    expect(c.file).toBe(file);
    const proof = { control: candidate(result.replace('offered.includes(want) ? want : offered[0]', 'want')), check, failure: 'wrong offered level or command count' };
    expect(() => proveResolution(main, id, c.key, proof)).toThrow(/разрешённая/);
    trustCommands(main, [{ kind: 'merge', command: check }]);
    expect(() => proveResolution(main, id, c.key, { ...proof, failure: 'unrelated assertion' })).toThrow(/контрольное удаление/);
    proveResolution(main, id, c.key, proof);
    expect(find(tip)).toEqual([]);
    const next = path.join(main, '.qed', 'wt', 'T-002');
    worktreeAdd(main, next, 'qed/T-002');
    writeFile(next, 'behavior.cjs', '// a green process with no assertion\n');
    commit(next, 'другая ветка убрала проверку');
    const row = (task: string) => ({ id: task, branch: 'qed/' + task, owned: [], message: task });
    expect(mergeBatch(main, [row(id), row('T-002')])).toMatchObject({ ok: false, reason: 'checks' });
    expect(headHash(main)).toBe(head);
    expect(mergeBatch(main, [{ id, branch: 'qed/' + id, owned: [], message: 'настройки' }])).toMatchObject({ ok: true, ids: [id], checked: [check] });
    expect(fs.readFileSync(path.join(main, file), 'utf8')).toBe(result);
  });

  it('T-252: both fields and five unchanged lines survive; the separate replacement of the error reporter needs its own proof', () => {
    const keep = Array.from({ length: 5 }, (_, n) => 'const kept' + n + ' = ' + n + ';');
    const body = (fields: string[], reporter: string) => [...fields, ...keep, 'module.exports = (log, reason) => {', reporter, '};', ''].join('\n');
    const old = '  log.put(reason);', now = "  log.note(reason, 'error');";
    const result = body(['const sleep = true;', 'const quota = 2;'], now);
    const test = [
      'const seen = [];', "require('./service.cjs')({ note: (s, k) => seen.push(k + s) }, 'country');",
      "if (seen.join() !== 'errorcountry') throw Error('country reason missing from chat');",
    ].join('\n');
    const { main, head, tip, candidate } = history(body([], old), body(['const sleep = true;'], old), body(['const quota = 2;'], old), result, test);
    const find = (at: string) => unresolved(main, main, id, head, tip, at, () => false);
    const cases = find(tip);
    expect(cases).toHaveLength(1);
    expect(cases[0].lines).toEqual([old.trim()]);
    expect(cases[0].result.join('')).toContain(now);
    const control = candidate(result.replace(now + '\n', ''));
    trustCommands(main, [{ kind: 'merge', command: check }]);
    const p = { control, check, failure: 'country reason missing from chat' };
    proveResolution(main, id, cases[0].key, p);
    expect(find(tip)).toEqual([]);
    const lost = find(control);
    expect(lost).toHaveLength(1);
    expect(lost[0].key).not.toBe(cases[0].key);
    expect(() => acceptLoss(main, id, [cases[0].key])).toThrow();
    expect(headHash(main)).toBe(head);
    // A later edit in a different block leaves the receipt key unchanged; the behavior is re-run on that tree.
    expect(find(candidate(result.replace('kept1 = 1', 'kept1 = 11')))).toEqual([]);
    const broken = candidate(result.replace('const kept1 = 1;', "throw Error('broken elsewhere');"));
    expect(find(broken)[0].lines.join(' ')).toContain('не прошла');
    expect(mergeTaskBranch(main, 'qed/' + id, ['.qed/tasks/' + id + '.md'], 'лимиты').ok).toBe(true);
  });

  it('combined named imports and class fields remain in place when main has also introduced a field', () => {
    const render = (named: string, fields: string[]) => [
      'import { ' + named + " } from './types.js';", '', 'class Session {', ...fields.map((f) => '  private ' + f + ': number;'), '}', '',
    ].join('\n');
    const resolved = render('left, Original, right', ['right', 'left']);
    const { main, head, tip, candidate } = history(render('Original', []), render('left, Original', ['left']), render('Original, right', ['right']), resolved, '');
    const combined = candidate(render('left, Original, right, extra', ['extra', 'right', 'left']));
    expect(resolutionCases(main, head, tip, combined, () => false)).toEqual([]);
    expect(resolutionCases(main, head, tip, candidate(render('left, Original, right', ['extra', 'left'])), () => false)).not.toEqual([]);
    expect(resolutionCases(main, head, tip, candidate(resolved.replace('Original, right', 'Original, alternate as right')), () => false)).not.toEqual([]);
  });

  it('a lost repeated call, inverted condition, comment or move to another function is still a loss', () => {
    const base = ['function one(on) {', '  first();', '}', '// middle', 'function other() {', '}', ''].join('\n');
    const a = base.replace('  first();', '  if (on) call();\n  if (on) call();');
    const b = base.replace('  first();', '  mark();');
    const both = a.replace('\n}', '\n  mark();\n}');
    const { main, head, tip, candidate } = history(base, a, b, both, '');
    const good = resolutionCases(main, head, tip, tip, () => false);
    // Independent replacements encompassing the same base line require review; even unchanged words cannot bless variants.
    if (good.length) { unresolved(main, main, id, head, tip, tip, () => false); acceptLoss(main, id, good.map((c) => c.key)); }
    const variants = [
      both.replace('  if (on) call();\n', ''),
      both.replace('if (on)', 'if (!on)'),
      both.replace('if (on) call();', '// if (on) call();'),
      both.replace('  if (on) call();\n', '').replace('function other() {', 'function other() {\n  if (on) call();'),
    ];
    for (const text of variants) {
      expect(unresolved(main, main, id, head, tip, candidate(text), () => false).length).toBeGreaterThan(0);
    }
    const at = candidate(variants[0]);
    const [c] = unresolved(main, main, id, head, tip, at, () => false);
    acceptLoss(main, id, [c.key]);
    expect(unresolved(main, main, id, head, tip, at, () => false)).toEqual([]);
    expect(unresolved(main, main, id, head, tip, candidate(variants[1]), () => false)).not.toEqual([]);
  });

  it('keeping the other edit in a comment or immediately overwriting its value needs a behavior check', () => {
    const histories = [
      ['call(old);\n', '// call(old);\n', 'call(next);\n', '// call(next);\n'],
      ['mode = 0;\n', 'mode = 1;\n', 'mode = 2;\n', 'mode = 1;\nmode = 2;\n'],
    ];
    for (const [base, ours, theirs, result] of histories) {
      const { main, head, tip } = history(base, ours, theirs, result, '');
      expect(resolutionCases(main, head, tip, tip, () => false)).toHaveLength(1);
    }
  });

  it('T-288: session receipt signs all shown sites with author and reason, rejects empty reason and changed keys', () => {
    const base = ['const a = 1;', 'const keep1 = 1;', 'const keep2 = 2;', 'const keep3 = 3;', 'const keep4 = 4;', 'const b = 1;', ''].join('\n');
    const ours = base.replace('const a = 1;', 'const a = 2;').replace('const b = 1;', 'const b = 2;');
    const theirs = base.replace('const a = 1;', 'const a = 3;').replace('const b = 1;', 'const b = 3;');
    const resolved = base.replace('const a = 1;', 'const a = 2 + 3;').replace('const b = 1;', 'const b = 2 + 3;');
    const { main, head, tip, candidate } = history(base, ours, theirs, resolved, '');
    const find = (at: string) => unresolved(main, main, id, head, tip, at, () => false);

    // Nothing shown yet → refused
    expect(() => acceptSession(main, id, 'обе правки целы')).toThrow(/нет показанных замен/);

    const cases = find(tip);
    expect(cases).toHaveLength(2);

    // Empty / whitespace reason → refused
    expect(() => acceptSession(main, id, '   ')).toThrow(/причину/);
    // Unknown / changed key → refused before writing anything
    expect(() => acceptSession(main, id, 'обе правки целы', { keys: ['0'.repeat(64)] })).toThrow(/изменилась/);

    // Sign all shown sites in one call
    const receipts = acceptSession(main, id, 'обе стороны объединены в сумме', { by: 'sess-288' });
    expect(receipts).toHaveLength(2);
    for (const r of receipts) {
      expect(r).toMatchObject({ kind: 'session', by: 'sess-288', reason: 'обе стороны объединены в сумме', file });
      const raw = JSON.parse(fs.readFileSync(path.join(main, '.qed', 'sessions', 'resolutions', id, `${r.key}.json`), 'utf8'));
      expect(raw).toMatchObject({ kind: 'session', key: r.key, by: 'sess-288', reason: 'обе стороны объединены в сумме' });
    }

    // checkResolutions & unresolved accept both sites and clear shown.json
    const checked = checkResolutions(main, main, id, head, tip, tip, () => false);
    expect(checked.left).toEqual([]);
    expect(checked.resolved).toHaveLength(2);
    expect(checked.resolved.every((r) => r.kind === 'session' && r.reason === 'обе стороны объединены в сумме')).toBe(true);
    expect(fs.existsSync(path.join(main, '.qed', 'sessions', 'resolutions', id, 'shown.json'))).toBe(false);

    // Changing one site after signing invalidates its key — unresolved still flags the changed site
    const mutated = candidate(resolved.replace('const b = 2 + 3;', 'const b = 99;'));
    const left = find(mutated);
    expect(left).toHaveLength(1);
    expect(left[0].key).not.toBe(cases[1].key);
    expect(() => acceptSession(main, id, 'старый ключ', { keys: [cases[1].key] })).toThrow(/изменилась/);

    // Batch merge accepts the signed branch
    expect(mergeBatch(main, [{ id, branch: 'qed/' + id, owned: [], message: 'сведение' }], { checks: false })).toMatchObject({ ok: true, ids: [id] });
    expect(fs.readFileSync(path.join(main, file), 'utf8')).toBe(resolved);
  });
});
