import { describe, expect, it } from 'vitest';
import { CHAT_PASTES_MAX, CHAT_PASTE_BYTES_MAX, type DraftPaste } from '@shared/api';
import {
  addLongPaste,
  findTokenSpans,
  handleTokenKeyDown,
  mergePutBackWithPastes,
  nextPasteIndex,
  pasteFileName,
  pasteToken,
  pruneOrphanPastes,
  reconcileRemoteDraft,
  reconcileTextEdit,
  removePasteById,
  snapSelection,
} from './pastes';

const mkId = () => {
  let n = 0;
  return () => `p-${++n}`;
};

const samplePaste = (index = 1, text = 'Длинный текст '.repeat(100), id = `p-${index}`): DraftPaste => ({
  id,
  index,
  token: pasteToken(index),
  name: pasteFileName(index),
  text,
});

describe('long-paste placeholder helpers (T-406)', () => {
  it('adds long paste at caret, skips existing literal tokens, and replaces selection spanning a partial token', () => {
    const id = mkId();
    const r1 = addLongPaste('Привет  мир', 7, 7, [], 'x'.repeat(1200), id);
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error('expected ok');
    expect(r1.text).toBe('Привет [Файл 1] мир');
    expect(r1.caret).toBe(15);
    expect(r1.pastes).toHaveLength(1);
    expect(r1.pastes[0]).toMatchObject({ index: 1, token: '[Файл 1]', name: 'файл-1.txt' });

    // Literal `[Файл 2]` in text → next paste picks `[Файл 3]`
    expect(nextPasteIndex('Смотри [Файл 1] и [Файл 2]', r1.pastes)).toBe(3);

    // Selection partially covering `[Файл 1]` expands outward and unlinks old paste cleanly
    const r2 = addLongPaste(r1.text, 9, 13, r1.pastes, 'y'.repeat(1200), id);
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error('expected ok');
    expect(r2.text).toBe('Привет [Файл 1] мир');
    expect(r2.removed).toEqual(r1.pastes);
    expect(r2.pastes).toHaveLength(1);
    expect(r2.pastes[0]!.text).toBe('y'.repeat(1200));
  });

  it('enforces CHAT_PASTES_MAX and CHAT_PASTE_BYTES_MAX limits', () => {
    const tooBig = addLongPaste('', 0, 0, [], 'a'.repeat(CHAT_PASTE_BYTES_MAX + 1), mkId());
    expect(tooBig.ok).toBe(false);

    let text = '';
    let pastes: DraftPaste[] = [];
    const id = mkId();
    for (let i = 0; i < CHAT_PASTES_MAX; i++) {
      const r = addLongPaste(text, text.length, text.length, pastes, `body-${i}`, id);
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error('expected ok');
      text = `${r.text} `;
      pastes = r.pastes;
    }
    const over = addLongPaste(text, text.length, text.length, pastes, 'overflow', id);
    expect(over.ok).toBe(false);
  });

  it('removes paste by card id, strips every placeholder occurrence, and shifts caret cleanly', () => {
    const p1 = samplePaste(1);
    const p2 = samplePaste(2);
    const text = 'До [Файл 1] середина [Файл 2] после';
    const res = removePasteById(text, [p1, p2], p1.id, 29, 29);
    expect(res.text).toBe('До  середина [Файл 2] после');
    expect(res.pastes).toEqual([p2]);
    expect(res.removed).toEqual(p1);
    expect(res.caret).toEqual({ start: 21, end: 21 });
    expect(removePasteById(text, [p1], 'unknown').removed).toBeNull();
  });

  it('snaps collapsed caret out of a token by direction/nearest edge and expands selections outward', () => {
    const p1 = samplePaste(1);
    const text = 'А [Файл 1] Б'; // [Файл 1] spans [2, 10)
    // Clicking left half snaps to start, right half to end
    expect(snapSelection(text, [p1], 4, 4)).toEqual({ start: 2, end: 2, direction: 'none', changed: true });
    expect(snapSelection(text, [p1], 8, 8)).toEqual({ start: 10, end: 10, direction: 'none', changed: true });
    // Moving left from right edge snaps to start; moving right from left edge snaps to end
    expect(snapSelection(text, [p1], 9, 9, 'none', 10, 10)).toEqual({ start: 2, end: 2, direction: 'none', changed: true });
    expect(snapSelection(text, [p1], 3, 3, 'none', 2, 2)).toEqual({ start: 10, end: 10, direction: 'none', changed: true });
    // Selection covering part of token expands to cover it whole
    expect(snapSelection(text, [p1], 0, 5, 'forward')).toEqual({ start: 0, end: 10, direction: 'forward', changed: true });
    expect(snapSelection(text, [p1], 5, 12, 'backward')).toEqual({ start: 2, end: 12, direction: 'backward', changed: true });
  });

  it('handles ArrowLeft/Right, Shift+Arrows, Backspace and Delete atomically over tokens', () => {
    const p1 = samplePaste(1);
    const text = 'А [Файл 1] Б'; // [2, 10)
    const noMod = { shift: false, ctrl: false, alt: false, meta: false };
    const shift = { shift: true, ctrl: false, alt: false, meta: false };

    // Arrow jumps whole token
    expect(handleTokenKeyDown(text, [p1], 10, 10, 'none', 'ArrowLeft', noMod)).toEqual({ kind: 'move', start: 2, end: 2, direction: 'none' });
    expect(handleTokenKeyDown(text, [p1], 2, 2, 'none', 'ArrowRight', noMod)).toEqual({ kind: 'move', start: 10, end: 10, direction: 'none' });
    // Shift+Arrow selects whole token forward & backward
    expect(handleTokenKeyDown(text, [p1], 2, 2, 'none', 'ArrowRight', shift)).toEqual({ kind: 'move', start: 2, end: 10, direction: 'forward' });
    expect(handleTokenKeyDown(text, [p1], 10, 10, 'none', 'ArrowLeft', shift)).toEqual({ kind: 'move', start: 2, end: 10, direction: 'backward' });

    // Backspace immediately after token deletes it whole and unlinks
    const bs = handleTokenKeyDown(text, [p1], 10, 10, 'none', 'Backspace', noMod);
    expect(bs).toEqual({ kind: 'edit', text: 'А  Б', pastes: [], caret: 2, removed: [p1] });
    // Delete immediately before token deletes it whole and unlinks
    const del = handleTokenKeyDown(text, [p1], 2, 2, 'none', 'Delete', noMod);
    expect(del).toEqual({ kind: 'edit', text: 'А  Б', pastes: [], caret: 2, removed: [p1] });
    // Backspace over selection overlapping token expands outward
    const selDel = handleTokenKeyDown(text, [p1], 0, 5, 'forward', 'Backspace', noMod);
    expect(selDel).toEqual({ kind: 'edit', text: ' Б', pastes: [], caret: 0, removed: [p1] });
    // Away from token returns null
    expect(handleTokenKeyDown(text, [p1], 12, 12, 'none', 'Backspace', noMod)).toBeNull();
  });

  it('reconciles Android GBoard / iOS Safari partial deletes, IME inside-token typing, clipboard pill, and Ctrl+Z undo', () => {
    const p1 = samplePaste(1);
    const p2 = samplePaste(2);

    // 1. Android GBoard keyCode 229 Backspace deleting only `]` → entire `[Файл 1]` removed & unlinked
    const gboardBs = reconcileTextEdit('А [Файл 1] Б', 'А [Файл 1 Б', [p1], [], 9);
    expect(gboardBs.text).toBe('А  Б');
    expect(gboardBs.pastes).toEqual([]);
    expect(gboardBs.removed).toEqual([p1]);
    expect(gboardBs.caret).toBe(2);

    // 2. Deleting trailing literal `]` right after token keeps `[Файл 1]` intact
    const trailingLiteral = reconcileTextEdit('[Файл 1]]', '[Файл 1]', [p1], [], 8);
    expect(trailingLiteral.text).toBe('[Файл 1]');
    expect(trailingLiteral.pastes).toEqual([p1]);
    expect(trailingLiteral.removed).toEqual([]);

    // 3. Adjacent tokens: partial delete of first token leaves second token intact
    const adj = reconcileTextEdit('[Файл 1][Файл 2]', '[Файл 1[Файл 2]', [p1, p2], [], 7);
    expect(adj.text).toBe('[Файл 2]');
    expect(adj.pastes).toEqual([p2]);
    expect(adj.removed).toEqual([p1]);

    // 4. IME insertion landing inside token is pushed outside so token stays intact
    const imeInside = reconcileTextEdit('А [Файл 1] Б', 'А [Фаxйл 1] Б', [p1], [], 6);
    expect(imeInside.text).toBe('А x[Файл 1] Б');
    expect(imeInside.pastes).toEqual([p1]);
    expect(imeInside.caret).toBe(3);

    // 5. Android GBoard clipboard chip inserting > threshold text without `paste` event converts into `[Файл 1]`
    const big = 'д'.repeat(1200);
    const chip = reconcileTextEdit('Смотри ', `Смотри ${big}`, [], [], 7 + big.length, {
      longPasteEnabled: true,
      threshold: 1024,
      inputType: 'insertText',
      makeId: mkId(),
    });
    expect(chip.text).toBe('Смотри [Файл 1]');
    expect(chip.pastes).toHaveLength(1);
    expect(chip.pastes[0]!.text).toBe(big);
    expect(chip.autoConverted?.token).toBe('[Файл 1]');

    // 6. Browser historyUndo does NOT auto-convert and DOES re-link `[Файл 1]` from undoPool
    const undoBig = reconcileTextEdit('', big, [], [], big.length, {
      longPasteEnabled: true,
      threshold: 1024,
      inputType: 'historyUndo',
      makeId: mkId(),
    });
    expect(undoBig.text).toBe(big);
    expect(undoBig.pastes).toEqual([]);

    const undoToken = reconcileTextEdit('А  Б', 'А [Файл 1] Б', [], [p1], 10, { inputType: 'historyUndo' });
    expect(undoToken.text).toBe('А [Файл 1] Б');
    expect(undoToken.pastes).toEqual([p1]);
    expect(undoToken.restored).toEqual([p1]);
  });

  it('merges put-back / rewound drafts with pastes without token collisions and reconciles remote drafts', () => {
    const curP = samplePaste(1, 'текущее', 'cur-1');
    const inP = samplePaste(1, 'возвращённое', 'in-1');
    const merged = mergePutBackWithPastes('Старое [Файл 1]', [inP], 'Новое [Файл 1]', [curP], mkId());
    expect(merged.text).toBe('Старое [Файл 2]\n\nНовое [Файл 1]');
    expect(merged.pastes).toHaveLength(2);
    expect(merged.pastes.find((p) => p.token === '[Файл 1]')?.text).toBe('текущее');
    expect(merged.pastes.find((p) => p.token === '[Файл 2]')?.text).toBe('возвращённое');

    expect(findTokenSpans(merged.text, merged.pastes)).toHaveLength(2);
    expect(pruneOrphanPastes('только текст', merged.pastes).kept).toEqual([]);

    // Remote draft reconciliation with and without remote pastes
    expect(reconcileRemoteDraft('Смотри [Файл 1]', [inP], [])).toEqual([inP]);
    expect(reconcileRemoteDraft('Смотри [Файл 1]', undefined, [curP])).toEqual([curP]);
    expect(reconcileRemoteDraft('Убрали', undefined, [curP])).toEqual([]);
  });
});
