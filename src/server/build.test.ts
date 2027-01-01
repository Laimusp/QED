import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BuildWatch } from './build.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A build folder as `dist/` has it: the server's code, the shared code, the CLI, a test, a map, and the packages' record. */
function build(): { root: string; packages: string; put(rel: string, text: string): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-build-'));
  dirs.push(root);
  const put = (rel: string, text: string) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  put('dist/server/app.js', 'export const a = 1;');
  put('dist/server/chat/hub.js', 'export const h = 1;');
  put('dist/server/app.test.js', 'test');
  put('dist/server/app.js.map', '{"sources":["../../tmp-1/src/server/app.ts"]}');
  put('dist/shared/api.js', 'export const r = 1;');
  put('dist/core/merge.js', 'export const m = 1;');
  put('dist/cli.js', 'cli');
  put('node_modules/.package-lock.json', '{"packages":{}}');
  return { root, packages: path.join(root, 'node_modules', '.package-lock.json'), put };
}

function watch(b: ReturnType<typeof build>) {
  const logs: string[] = [];
  let changed = 0;
  let now = Date.parse('2026-11-05T12:00:00Z');
  const w = new BuildWatch({ codeRoot: path.join(b.root, 'dist'), packages: b.packages, everyMs: 3_600_000, log: (l) => void logs.push(l), changed: () => void changed++, now: () => now });
  return { w, logs, changed: () => changed, tick: (ms: number) => (now += ms) };
}

/** A new mtime for sure: some file systems keep a write within the same tick. */
function later(file: string): void {
  const t = new Date(Date.now() + 5_000);
  fs.utimesSync(file, t, t);
}

describe('the server older than its build (T-193)', () => {
  it('the same build rebuilt (a release that changed only the CLI): the server is not stale', () => {
    const b = build();
    const h = watch(b);
    h.w.start();
    try {
      b.put('dist/server/app.js', 'export const a = 1;');
      later(path.join(b.root, 'dist/server/app.js'));
      b.put('dist/core/merge.js', 'export const m = 2;');
      b.put('dist/server/app.js.map', '{"sources":["../../tmp-2/src/server/app.ts"]}');
      b.put('dist/server/app.test.js', 'another test');
      h.w.check();
      expect(h.w.state()).toEqual({ stale: false, since: null });
      expect(h.changed()).toBe(0);
    } finally {
      h.w.stop();
    }
  });

  it('the server\'s code changed on disk: stale since the look, said once; the same build back — not stale', () => {
    const b = build();
    const h = watch(b);
    h.w.start();
    try {
      b.put('dist/server/chat/hub.js', 'export const h = 2;');
      h.tick(60_000);
      h.w.check();
      h.w.check();
      expect(h.w.state()).toEqual({ stale: true, since: '2026-11-05T12:01:00.000Z' });
      expect(h.changed()).toBe(1);
      expect(h.logs).toEqual(['сборка QED на диске новее этого сервера → перезапусти сервер: значок QED у часов → «Перезапустить сервер»']);
      b.put('dist/server/chat/hub.js', 'export const h = 1;');
      later(path.join(b.root, 'dist/server/chat/hub.js'));
      h.w.check();
      expect(h.w.state()).toEqual({ stale: false, since: null });
      expect(h.w.staleHash()).toBeNull();
      expect(h.changed()).toBe(2);
    } finally {
      h.w.stop();
    }
  });

  it('tracks distinct stale build hashes and notifies when another newer build replaces a stale one (T-437)', () => {
    const b = build();
    const h = watch(b);
    h.w.start();
    try {
      expect(h.w.staleHash()).toBeNull();
      b.put('dist/server/app.js', 'export const a = 2;');
      h.w.check();
      const first = h.w.staleHash();
      expect(first).toBeTruthy();
      expect(h.changed()).toBe(1);
      b.put('dist/server/app.js', 'export const a = 3;');
      later(path.join(b.root, 'dist/server/app.js'));
      h.w.check();
      const second = h.w.staleHash();
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      expect(h.changed()).toBe(2);
    } finally {
      h.w.stop();
    }
  });

  it('shared code, the CLI or the installed packages changed: stale too', () => {
    for (const rel of ['dist/shared/api.js', 'dist/cli.js', 'node_modules/.package-lock.json']) {
      const b = build();
      const h = watch(b);
      h.w.start();
      b.put(rel, 'другое');
      h.w.check();
      h.w.stop();
      expect(h.w.state().stale, rel).toBe(true);
    }
  });

  it('the build missing for a moment (between the renames of a swap): the verdict stays, the next look decides', () => {
    const b = build();
    const h = watch(b);
    h.w.start();
    try {
      const dist = path.join(b.root, 'dist');
      fs.renameSync(dist, `${dist}.old`);
      h.w.check();
      expect(h.w.state().stale).toBe(false);
      fs.renameSync(`${dist}.old`, dist);
      b.put('dist/server/app.js', 'export const a = 3;');
      h.w.check();
      expect(h.w.state().stale).toBe(true);
    } finally {
      h.w.stop();
    }
  });

  it('a build it cannot read at the start: no verdict ever, one line of the journal', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qed-build-'));
    dirs.push(root);
    const logs: string[] = [];
    const w = new BuildWatch({ codeRoot: path.join(root, 'nothing'), packages: path.join(root, 'none.json'), log: (l) => void logs.push(l), changed: () => {} });
    w.start();
    w.check();
    w.stop();
    expect(w.state()).toEqual({ stale: false, since: null });
    expect(logs).toEqual(['сборка сервера не прочитана: сервер не скажет, что его сборка устарела']);
  });
});
