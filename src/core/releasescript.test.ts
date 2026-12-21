import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { commit, git, headHash } from '../shared/git.js';
// QED's own release script (scripts/release.mjs): its parts, imported — the script runs `main` only when started itself
// @ts-expect-error — a plain .mjs script without types
import { Failure, dropSources, sourceCopy, swap } from '../../scripts/release.mjs';
import { isolateHome, makeRepo, tmpDir, writeFile } from './testkit.js';

let restore: () => void;
beforeAll(() => {
  restore = isolateHome();
});
afterAll(() => restore());

type Rename = (a: string, b: string) => void;

/** `live` with an old build, `fresh` with a new one, side by side as the release has them */
function builds(): { dir: string; live: string; fresh: string; backup: string } {
  const dir = tmpDir('qed-swap-');
  writeFile(dir, 'dist/cli.js', 'old\n');
  writeFile(dir, 'dist.tmp-build-T1/cli.js', 'new\n');
  return { dir, live: path.join(dir, 'dist'), fresh: path.join(dir, 'dist.tmp-build-T1'), backup: path.join(dir, 'dist.tmp-old-T1') };
}

const cli = (live: string) => (fs.existsSync(path.join(live, 'cli.js')) ? fs.readFileSync(path.join(live, 'cli.js'), 'utf8').trim() : null);
const busy = (code = 'EPERM') => Object.assign(new Error(`${code}: held`), { code });

describe('T-162: the release swaps dist with no wait while it is missing', () => {
  it('the new build in place, the old one in the backup, nothing left of the staging', () => {
    const b = builds();
    swap(b.live, b.fresh, b.backup, { pauseMs: 1 });
    expect(cli(b.live)).toBe('new');
    expect(cli(b.backup)).toBe('old');
    expect(fs.readdirSync(b.dir).sort()).toEqual(['dist', 'dist.tmp-old-T1']);
  });

  it('the old build held at first: waits while it still stands, then the two renames back to back', () => {
    const b = builds();
    const seen: Array<string | null> = [];
    let refusals = 2;
    const mv: Rename = (from, to) => {
      seen.push(cli(b.live));
      if (from === b.live && refusals-- > 0) throw busy();
      fs.renameSync(from, to);
    };
    swap(b.live, b.fresh, b.backup, { pauseMs: 1, renameSync: mv });
    expect(cli(b.live)).toBe('new');
    // every refused try found the old build in place; the only moment without it is right before the second rename
    expect(seen).toEqual(['old', 'old', 'old', null]);
  });

  it('the second rename refused: the old build goes back at once, the pair is tried again', () => {
    const b = builds();
    const missingDuringPause: boolean[] = [];
    let refusals = 1;
    const mv: Rename = (from, to) => {
      if (from !== b.live) {
        if (refusals-- > 0) throw busy('EBUSY');
      } else missingDuringPause.push(!fs.existsSync(b.live));
      fs.renameSync(from, to);
    };
    swap(b.live, b.fresh, b.backup, { pauseMs: 1, renameSync: mv });
    expect(cli(b.live)).toBe('new');
    expect(missingDuringPause).toEqual([false, false]);
  });

  it('never goes: the old build stays in place, a Failure names it, the staging is gone', () => {
    const b = builds();
    const mv: Rename = (from, to) => {
      if (from !== b.live) throw busy();
      fs.renameSync(from, to);
    };
    expect(() => swap(b.live, b.fresh, b.backup, { tries: 3, pauseMs: 1, renameSync: mv })).toThrow(Failure);
    expect(cli(b.live)).toBe('old');
    expect(fs.existsSync(`${b.fresh}-ready`)).toBe(false);
  });

  it('no dist yet (the first release): the build just goes there', () => {
    const b = builds();
    fs.rmSync(b.live, { recursive: true });
    swap(b.live, b.fresh, b.backup, { pauseMs: 1 });
    expect(cli(b.live)).toBe('new');
    expect(fs.existsSync(b.backup)).toBe(false);
  });
});

describe('T-162: the release builds the commit, not the main folder', () => {
  it('the copy holds the commit: an uncommitted edit of the main folder is not there; node_modules is a link; dropping it keeps the packages', () => {
    const main = makeRepo();
    writeFile(main, 'src/a.ts', 'committed\n');
    commit(main, 'a');
    fs.appendFileSync(path.join(main, '.gitignore'), 'node_modules/\n');
    commit(main, 'ignore');
    writeFile(main, 'node_modules/pkg/package.json', '{"name":"pkg","version":"1.0.0"}');
    writeFile(main, 'src/a.ts', 'a chat edits it, not committed\n');
    const src = sourceCopy(headHash(main)!, main, `T162test${process.pid}`);
    try {
      expect(fs.readFileSync(path.join(src, 'src', 'a.ts'), 'utf8')).toBe('committed\n');
      expect(fs.lstatSync(path.join(src, 'node_modules')).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(path.join(src, 'node_modules', 'pkg', 'package.json'))).toBe(true);
    } finally {
      expect(dropSources(src, main)).toBe(true);
    }
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.existsSync(path.join(main, 'node_modules', 'pkg', 'package.json'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain'], main).stdout).not.toContain(path.basename(src));
  });
});
