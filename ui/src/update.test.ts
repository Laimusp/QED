import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UpdateRun, UpdateState } from '@shared/api';
import { UpdateButton } from './components/UpdateButton';
import { going, releaseDate, updateOutcome, updateView } from './lib/update';
import { resetAccess } from './remote/access';
import { resetStore, setState } from './store';

const now = Date.parse('2026-11-04T15:00:00Z');
const offer: UpdateState = {
  version: '0.1.0',
  available: { version: '0.2.0', tag: 'v0.2.0', notes: ['первое'], published: '2026-11-04T10:00:00Z', url: 'https://github.com/acme/qed/releases/tag/v0.2.0' },
  blocked: [],
  closes: 0,
  run: null,
};
const run = (r: Partial<UpdateRun>): UpdateRun => ({ id: '2026-11-04T12:00:00.000Z', from: '0.1.0', to: '0.2.0', status: 'running', step: 1, ...r });

describe('T-184: «Обновить до X» in the header', () => {
  it('nothing without a server that knows it or without a newer release', () => {
    expect(updateView(null)).toEqual({ kind: 'none' });
    expect(updateView({ ...offer, available: null })).toEqual({ kind: 'none' });
  });

  it('the offer: version, the running one, the date of the release, what is new', () => {
    expect(updateView(offer, now)).toEqual({ kind: 'offer', version: '0.2.0', from: '0.1.0', notes: ['первое'], date: '4 ноября', blocked: [], closes: 0 });
  });

  it('the update going fills the button step by step', () => {
    expect(updateView({ ...offer, run: run({ step: 2 }) })).toEqual({ kind: 'going', step: 2, label: 'Собираю · 2 из 3', share: 0.5 });
    expect(going(9)).toMatchObject({ step: 3, label: 'Перезапускаю · 3 из 3' });
    expect(going(0)).toMatchObject({ step: 1, label: 'Скачиваю · 1 из 3' });
  });

  it('a release of another year names it', () => {
    expect(releaseDate('2025-12-31T10:00:00Z', now)).toBe('31 декабря 2025');
    expect(releaseDate('', now)).toBe('');
  });
});

describe('T-184: the end of an update on a board', () => {
  const updated: UpdateState = { ...offer, version: '0.2.0', available: null, run: run({ status: 'updated', step: 3, kept: true, ended: '2026-11-04T12:01:00.000Z' }) };

  it('an old interface reloads once; the new one tells it once', () => {
    expect(updateOutcome(updated, '0.1.0', null, null)).toEqual({ kind: 'reload', id: updated.run!.id });
    expect(updateOutcome(updated, '0.2.0', null, null)).toEqual({ kind: 'toast', id: updated.run!.id, level: 'success', message: 'QED обновлён до 0.2.0: сессии работали без перерыва' });
    expect(updateOutcome(updated, '0.2.0', updated.run!.id, null)).toBeNull();
  });

  it('reloaded already and still another version: no loop, the toast instead', () => {
    expect(updateOutcome(updated, '0.1.0', null, updated.run!.id)).toMatchObject({ kind: 'toast', level: 'success' });
  });

  it('the sessions closed: it says so; failed: why, as an error', () => {
    const closed = { ...updated, run: { ...updated.run!, kept: false } };
    expect(updateOutcome(closed, '0.2.0', null, null)).toMatchObject({ message: 'QED обновлён до 0.2.0: сессии закрылись при обновлении' });
    const failed: UpdateState = { ...offer, run: run({ status: 'failed', step: 2, error: 'Сборка версии 0.2.0 не прошла: tsc → прежняя версия работает' }) };
    expect(updateOutcome(failed, '0.1.0', null, null)).toEqual({
      kind: 'toast',
      id: failed.run!.id,
      level: 'error',
      message: 'QED не обновился до 0.2.0: Сборка версии 0.2.0 не прошла: tsc → прежняя версия работает',
    });
  });

  it('an update going says nothing yet', () => {
    expect(updateOutcome({ ...offer, run: run({ step: 3 }) }, '0.1.0', null, null)).toBeNull();
  });
});

describe('T-341: UpdateButton visibility by device settings permission', () => {
  afterEach(() => {
    resetAccess();
    resetStore();
  });

  it('shows the offer on PC and devices with settings permission, hides offer (but keeps progress) without it', () => {
    setState({ update: offer });
    resetAccess({ phase: 'board', me: { where: 'pc', remote_url: null } });
    expect(renderToStaticMarkup(createElement(UpdateButton))).toContain('Обновить до 0.2.0');

    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: { id: 'd1', name: 'MacBook', added: '', last_seen: null, online: true, push: false, permissions: { board: true, files: false, commands: false, settings: false } },
      },
    });
    expect(renderToStaticMarkup(createElement(UpdateButton))).toBe('');

    // Running update progress remains visible even without settings permission
    setState({ update: { ...offer, run: run({ step: 2 }) } });
    expect(renderToStaticMarkup(createElement(UpdateButton))).toContain('Собираю · 2 из 3');

    // Granting settings permission shows the update button on the device
    setState({ update: offer });
    resetAccess({
      phase: 'board',
      me: {
        where: 'device',
        remote_url: 'https://board.example.org',
        device: { id: 'd1', name: 'MacBook', added: '', last_seen: null, online: true, push: false, permissions: { board: true, files: false, commands: false, settings: true } },
      },
    });
    expect(renderToStaticMarkup(createElement(UpdateButton))).toContain('Обновить до 0.2.0');
  });
});
