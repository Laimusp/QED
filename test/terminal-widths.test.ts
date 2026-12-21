// The browser terminal and the server's mirror count cell widths alike (ui/src/terminals.ts, src/server/mirror.ts):
// with another count ConPTY's redraws and the snapshot would lay a line with ✅ or ⚠️ out elsewhere.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('terminal cell widths', () => {
  it('the browser terminal and the mirror both load the Unicode graphemes addon', () => {
    for (const file of ['ui/src/terminals.ts', 'src/server/mirror.ts']) {
      expect(fs.readFileSync(path.join(root, file), 'utf8')).toMatch(/loadAddon\(new UnicodeGraphemesAddon\(\)/);
    }
  });
});
