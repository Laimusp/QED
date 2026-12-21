import { describe, expect, it } from 'vitest';
import { PROFILE_PROMPT_MAX } from '@shared/api';
import { carriesFiles, decodePromptFile, PROMPT_FILE_BYTES_MAX, readPromptFile } from './promptfile';

/**
 * The characters a copy through the clipboard may lose: tag characters (U+E0000…), zero-width joiners and spaces,
 * direction marks, a soft hyphen, variation selectors, combining marks, a no-break space, emoji of several code points,
 * a supplementary-plane letter, control characters, tabs and line ends of both kinds.
 */
const SPECIAL =
  'Ты \u{E0041}\u{E0042}\u{E007F} — без​границ‌‍ ‮обратно‬ ⁦изол⁩ мяг­кий ' +
  '️\u{E0100} е́  nbsp 👨‍👩‍👧 🇷🇺 𝔘𝔫𝔦 \u0007\u001B[0m\tтаб\r\nCRLF\nLF\rCR ﻿внутри';

const utf8 = (s: string) => new TextEncoder().encode(s);
function utf16(s: string, le: boolean): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(2 + s.length * 2);
  out.set(le ? [0xff, 0xfe] : [0xfe, 0xff]);
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    out[2 + i * 2] = le ? u & 0xff : u >> 8;
    out[3 + i * 2] = le ? u >> 8 : u & 0xff;
  }
  return out;
}

describe('a dropped file of instructions (T-145)', () => {
  it('UTF-8 without a mark: every character exactly as in the file, line ends too', () => {
    expect(decodePromptFile('p.md', utf8(SPECIAL))).toEqual({ ok: true, text: SPECIAL });
  });

  it('a byte-order mark names the encoding and is not part of the text: UTF-8, UTF-16 LE and BE', () => {
    expect(decodePromptFile('p.md', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(SPECIAL)]))).toEqual({ ok: true, text: SPECIAL });
    expect(decodePromptFile('p.txt', utf16(SPECIAL, true))).toEqual({ ok: true, text: SPECIAL });
    expect(decodePromptFile('p.txt', utf16(SPECIAL, false))).toEqual({ ok: true, text: SPECIAL });
  });

  it('another encoding is refused, not guessed: Windows-1251 Cyrillic is not UTF-8', () => {
    // «Привет» in Windows-1251
    const r = decodePromptFile('старый.txt', new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]));
    expect(r).toEqual({ ok: false, why: expect.stringContaining('не в кодировке UTF-8') });
    expect(!r.ok && r.why).toContain('«старый.txt»');
  });

  it('a broken UTF-16 file (a lone surrogate) is refused rather than given «�»', () => {
    expect(decodePromptFile('p.txt', new Uint8Array([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]))).toEqual({ ok: false, why: expect.stringContaining('битые знаки') });
  });

  it('not text: NUL bytes (an image, a document), a UTF-32 file; empty files; too long', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    expect(decodePromptFile('a.png', png)).toEqual({ ok: false, why: expect.stringContaining('не текст') });
    expect(decodePromptFile('u32.txt', new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]))).toEqual({ ok: false, why: expect.stringContaining('не текст') });
    expect(decodePromptFile('e.md', new Uint8Array())).toEqual({ ok: false, why: expect.stringContaining('пустой') });
    expect(decodePromptFile('bom.md', new Uint8Array([0xef, 0xbb, 0xbf]))).toEqual({ ok: false, why: expect.stringContaining('пустой') });
    expect(decodePromptFile('big.md', utf8('я'.repeat(PROFILE_PROMPT_MAX + 1)))).toEqual({ ok: false, why: expect.stringContaining('длиннее 100') });
    expect(decodePromptFile('ok.md', utf8('я'.repeat(PROFILE_PROMPT_MAX)))).toMatchObject({ ok: true });
  });

  it('a drop: exactly one file; a too big one is not read; one that cannot be read says so', async () => {
    const file = new File([utf8(SPECIAL)], 'p.md');
    expect(await readPromptFile([file])).toEqual({ ok: true, text: SPECIAL });
    expect(await readPromptFile([file, file])).toEqual({ ok: false, why: expect.stringContaining('один файл') });
    const big = { name: 'big.md', size: PROMPT_FILE_BYTES_MAX + 1, arrayBuffer: () => Promise.reject(new Error('read')) } as unknown as File;
    expect(await readPromptFile([big])).toEqual({ ok: false, why: expect.stringContaining('длиннее') });
    const held = { name: 'папка', size: 0, arrayBuffer: () => Promise.reject(new Error('NotReadableError')) } as unknown as File;
    expect(await readPromptFile([held])).toEqual({ ok: false, why: expect.stringContaining('не прочитать') });
  });

  it('a picked file (T-147) reads as a dropped one: every character; the refusals the same, advising to pick', async () => {
    expect(await readPromptFile([new File([utf8(SPECIAL)], 'p.md')], 'pick')).toEqual({ ok: true, text: SPECIAL });
    expect(await readPromptFile([new File([utf16(SPECIAL, true)], 'p.txt')], 'pick')).toEqual({ ok: true, text: SPECIAL });
    const pick = (name: string, bytes: Uint8Array) => decodePromptFile(name, bytes, 'pick');
    const drop = (name: string, bytes: Uint8Array) => decodePromptFile(name, bytes);
    const cases: [string, Uint8Array][] = [
      ['старый.txt', new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2])],
      ['p.txt', new Uint8Array([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00])],
      ['a.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00])],
      ['e.md', new Uint8Array()],
      ['big.md', utf8('я'.repeat(PROFILE_PROMPT_MAX + 1))],
    ];
    for (const [name, bytes] of cases) {
      const p = pick(name, bytes);
      const d = drop(name, bytes);
      if (p.ok || d.ok) throw new Error(`${name} taken`);
      // the reason word for word; only the verb of the advice names the way
      expect(p.why).toBe(d.why.replace('перетащи', 'выбери'));
      expect(p.why).not.toContain('перетащи');
    }
    const held = { name: 'p.md', size: 3, arrayBuffer: () => Promise.reject(new Error('NotReadableError')) } as unknown as File;
    expect(await readPromptFile([held], 'pick')).toEqual({ ok: false, why: expect.stringContaining('выбери его снова') });
    expect(await readPromptFile([], 'pick')).toEqual({ ok: false, why: expect.stringContaining('Выбери один файл') });
  });

  it('only a drag of files is taken, not a text selection', () => {
    expect(carriesFiles(['Files'])).toBe(true);
    expect(carriesFiles(['text/plain', 'text/html'])).toBe(false);
  });
});
