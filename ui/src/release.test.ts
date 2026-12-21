import { afterEach, describe, expect, it } from 'vitest';
import type { ReleaseRun } from '@shared/api';
import { claimsDone } from '@shared/schema';
import { BUILD_STALE_HOW, BUILD_STALE_TEXT, BUILD_STALE_TITLE, MERGE_HINT } from '@shared/labels';
import { RELEASE_CHIP, canMergeAgain, mergeChip, mergeTitle, mergeWaitLine, releaseFailedLine, releaseLabel, releaseShown, releaseTitle } from './lib/release';
import { applyServer, applyState, getState, resetStore } from './store';

const run = (status: ReleaseRun['status'], extra: Partial<ReleaseRun> = {}): ReleaseRun => ({ task: 'T-007', status, started: '2026-10-25T21:00:00+03:00', base: '', head: '', ...extra });

describe('the release on the card (T-067)', () => {
  afterEach(() => resetStore());

  it('the state brings the releases, a message changes or removes one; an older server sends none', () => {
    applyState({ repo: null, tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [], releases: [run('ok')] });
    expect(getState().releases.get('T-007')?.status).toBe('ok');
    applyServer({ type: 'release', task: 'T-008', release: run('failed', { task: 'T-008', step: 'сборка' }) });
    expect(getState().releases.get('T-008')?.step).toBe('сборка');
    applyServer({ type: 'release', task: 'T-007', release: null });
    expect([...getState().releases.keys()]).toEqual(['T-008']);
    applyState({ repo: null, tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] });
    expect(getState().releases.size).toBe(0);
  });

  it('a failure names its step on the card and why in the tooltip; the script notes go with it', () => {
    const failed = run('failed', { step: 'сборка интерфейса', reason: 'ошибка типов (код выхода 2)', notes: ['перезапусти QED — сервер менялся'] });
    expect(releaseFailedLine(failed)).toBe('влито, не выложено: сборка интерфейса');
    expect(releaseTitle(failed)).toBe('шаг «сборка интерфейса»: ошибка типов (код выхода 2)\nперезапусти QED — сервер менялся');
    expect(releaseTitle(run('skipped', { step: 'изменились только docs/a.md' }))).toBe('изменились только docs/a.md');
    expect(releaseTitle(run('ok'))).toBe('после слияния прошла выкладка проекта');
    expect(releaseTitle(run('ok', { notes: ['Перезапусти QED: менялся сервер'] }))).toBe('после слияния прошла выкладка проекта\nПерезапусти QED: менялся сервер');
    expect(releaseTitle(run('running'))).toBe('идёт выкладка проекта после слияния');
    expect(releaseTitle(run('skipped', { asked: true, step: 'закрыто без выкладки — так сказали' }))).toBe('закрыто без выкладки — так сказали');
    expect(releaseFailedLine(run('failed'))).toBe('влито, не выложено: команда выкладки');
    // Claude may retell what the card says: no word the Stop handler takes for a claim of closing
    for (const l of [releaseFailedLine(failed), releaseTitle(failed), releaseTitle(run('ok')), releaseTitle(run('running'))]) expect(claimsDone(l)).toBe(false);
  });

  it('«уже залил»: the chip says «выложено вручную», green as any release out, the tooltip that the command did not run (T-192)', () => {
    const manual = run('ok', { manual: true });
    expect(releaseShown(manual)).toBe(true);
    expect(releaseLabel(manual)).toBe('выложено вручную');
    expect(RELEASE_CHIP[manual.status]).toBe('chip ok');
    expect(releaseTitle(manual)).toBe('проект выложили вручную — так сказали; команда выкладки не запускалась');
    expect(releaseLabel(run('ok'))).toBe('выложено');
    expect(releaseLabel(run('failed'))).toBe('не выложено');
    expect(releaseLabel(run('skipped', { asked: true }))).toBe('без выкладки');
    for (const l of [releaseLabel(manual), releaseTitle(manual)]) expect(claimsDone(l)).toBe(false);
  });

  it('out by a later release of the project: «выложено», the tooltip names that task with its title (T-204)', () => {
    const by = run('ok', { by: 'T-004', by_title: 'Самовыпуск гостевой сессии' });
    expect(releaseLabel(by)).toBe('выложено');
    expect(RELEASE_CHIP[by.status]).toBe('chip ok');
    expect(releaseTitle(by)).toBe('выложено вместе с T-004 «Самовыпуск гостевой сессии»: своя выкладка задачи не прошла');
    expect(claimsDone(releaseTitle(by))).toBe(false);
  });

  it('a merge that needed no release (an analysis, documents) shows no chip; the person\'s «без выкладки» does (T-138)', () => {
    expect(releaseShown(run('skipped', { step: 'изменились только .qed/INDEX.md' }))).toBe(false);
    expect(releaseShown(run('skipped', { step: 'закрыто без выкладки — так сказали', asked: true }))).toBe(true);
    for (const s of ['ok', 'running', 'failed'] as const) expect(releaseShown(run(s))).toBe(true);
    expect(releaseShown(null)).toBe(false);
    expect(releaseShown(undefined)).toBe(false);
  });

  it('a branch waiting for the queue is a quiet fact; what waits for someone is a warning (T-138)', () => {
    expect(mergeChip('waiting')).toBe('chip quiet');
    for (const m of ['pending', 'conflict', 'failed'] as const) expect(mergeChip(m)).toBe('chip warn');
  });

  it('«Влить ветку»: git refused or the checks failed — the queue merges a waiting one, the session resolves a conflict (T-161)', () => {
    expect(canMergeAgain('pending')).toBe(true);
    expect(canMergeAgain('failed')).toBe(true);
    for (const m of ['none', 'waiting', 'conflict'] as const) expect(canMergeAgain(m)).toBe(false);
  });
});

describe('why a branch waits, and the server older than its build (T-193)', () => {
  afterEach(() => resetStore());
  const base = { repo: null, tasks: [], records: [], sessions: [], graph: { nodes: [], edges: [] }, recent: [], linking: [], away: [] };

  it('the state brings the reasons by card and the build; an older server sends neither', () => {
    const words = 'команда новой версии: ждёт чего-то незнакомого';
    applyState({ ...base, merge_waits: [{ task: 'T-186', reason: 'something-new', message: words }], build: { stale: true, since: '2026-11-05T01:00:00Z' } });
    expect(getState().mergeWaits.get('T-186')).toEqual({ task: 'T-186', reason: 'something-new', message: words });
    expect(getState().build).toEqual({ stale: true, since: '2026-11-05T01:00:00Z' });
    applyState(base);
    expect(getState().mergeWaits.size).toBe(0);
    expect(getState().build).toBeNull();
  });

  it('the card says the command\'s words, whatever the reason; the chip\'s tooltip says the same', () => {
    const w = { task: 'T-186', reason: 'something-new', message: 'команды проекта из .qed/config.yaml не разрешены на этом ПК → разреши их на доске' };
    expect(mergeWaitLine(w)).toBe('слияние ждёт: команды проекта из .qed/config.yaml не разрешены на этом ПК → разреши их на доске');
    expect(mergeTitle('waiting', w)).toBe(mergeWaitLine(w));
    // no reason from the server (a busy main checkout, an older server): what the mark means
    expect(mergeTitle('waiting', null)).toBe(MERGE_HINT.waiting);
    expect(mergeTitle('conflict', w)).toBe(MERGE_HINT.conflict);
    for (const l of [mergeWaitLine(w), BUILD_STALE_TITLE, BUILD_STALE_TEXT, BUILD_STALE_HOW]) expect(claimsDone(l)).toBe(false);
  });
});
